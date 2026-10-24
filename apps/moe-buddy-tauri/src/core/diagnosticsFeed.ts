/**
 * 诊断日志台的吸附判定与动作选择：全部是纯函数，滚动 DOM 只做转发。
 * 快照数据仅使用既有 diagnostics（sequence/run/event/status），
 * 这里不新增采集、导出或持久化语义。
 */

/** 距底多少像素内视为贴底；容差吸收行高取整与滚动位置舍入。 */
export const FEED_BOTTOM_TOLERANCE_PX = 24;

export interface DiagnosticsFeedGeometry {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/** 贴底判定：内容不足一屏时滚动空间为零，同样视为在底部。 */
export function isFeedAtBottom(
  geometry: DiagnosticsFeedGeometry,
  tolerancePx: number = FEED_BOTTOM_TOLERANCE_PX,
): boolean {
  const maxScrollTop = Math.max(0, geometry.scrollHeight - geometry.clientHeight);
  return geometry.scrollTop >= maxScrollTop - tolerancePx;
}

/**
 * 吸附状态：follow 表示贴底自动跟随最新事件；
 * paused 表示用户已上翻，暂停吸附并展示“回到最新”入口。
 */
export type DiagnosticsFeedFollow = 'follow' | 'paused';

/** 初始即吸附：进入诊断页（或面板重开）自动停在最新事件。 */
export function initialDiagnosticsFeedFollow(): DiagnosticsFeedFollow {
  return 'follow';
}

/**
 * 用户滚动后的状态转移：贴底（含手动滚回底部）恢复吸附，离底即暂停。
 * 只由滚动几何决定；程序滚动进行中的事件由调用方先行过滤。
 */
export function feedFollowAfterUserScroll(
  geometry: DiagnosticsFeedGeometry,
  tolerancePx: number = FEED_BOTTOM_TOLERANCE_PX,
): DiagnosticsFeedFollow {
  return isFeedAtBottom(geometry, tolerancePx) ? 'follow' : 'paused';
}

export type DiagnosticsFeedScrollBehavior = 'auto' | 'smooth';

export interface DiagnosticsFeedStickAction {
  /** 是否需要滚动；paused 时新事件不得拖动视口，交给“回到最新”入口。 */
  readonly scroll: boolean;
  readonly behavior: DiagnosticsFeedScrollBehavior;
}

function scrollBehaviorFor(prefersReducedMotion: boolean): DiagnosticsFeedScrollBehavior {
  return prefersReducedMotion ? 'auto' : 'smooth';
}

/** 快照刷新带来新事件时的动作：吸附中平滑滚底；reduced-motion 用瞬时滚动。 */
export function feedActionOnNewEvents(
  follow: DiagnosticsFeedFollow,
  prefersReducedMotion: boolean,
): DiagnosticsFeedStickAction {
  if (follow !== 'follow') return { scroll: false, behavior: 'auto' };
  return { scroll: true, behavior: scrollBehaviorFor(prefersReducedMotion) };
}

/** 点击“回到最新”：恢复吸附并滚回底部；reduced-motion 下瞬时跳底。 */
export function feedActionOnJump(prefersReducedMotion: boolean): DiagnosticsFeedStickAction {
  return { scroll: true, behavior: scrollBehaviorFor(prefersReducedMotion) };
}

export type DiagnosticStatusTone = 'ok' | 'warn' | 'danger' | 'neutral';

const OK_STATUS = ['completed', 'complete', 'written', 'ok', 'success', 'ready', 'done'];
const WARN_STATUS = ['unknown', 'pending', 'gap', 'not_executed', 'timeout'];
const DANGER_STATUS = ['failed', 'error', 'rejected', 'denied'];

/**
 * 状态着色只是展示语义：按宿主透传的状态字符串关键词归类，
 * 未知词一律 neutral。文字始终保留，不靠颜色单独传达结果。
 */
export function diagnosticStatusTone(status: string): DiagnosticStatusTone {
  const normalized = status.trim().toLowerCase();
  if (DANGER_STATUS.some((keyword) => normalized.includes(keyword))) return 'danger';
  if (WARN_STATUS.some((keyword) => normalized.includes(keyword))) return 'warn';
  if (OK_STATUS.some((keyword) => normalized.includes(keyword))) return 'ok';
  return 'neutral';
}
