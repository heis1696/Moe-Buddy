import { nextTick, ref, watch, type Ref } from 'vue';
import {
  feedActionOnJump,
  feedActionOnNewEvents,
  feedFollowAfterUserScroll,
  initialDiagnosticsFeedFollow,
  isFeedAtBottom,
  type DiagnosticsFeedFollow,
  type DiagnosticsFeedGeometry,
  type DiagnosticsFeedScrollBehavior,
} from '../../core/diagnosticsFeed';
import type { DiagnosticView, PanelName } from '../../core/types';

/**
 * 诊断日志台吸附：状态转移与动作选择收口在 core/diagnosticsFeed 纯函数，
 * 这里只转发滚动几何与 reduced-motion 偏好。程序平滑滚动进行中的事件
 * 不参与“上翻暂停”判定，避免动画回放被误判；滚轮或指针按下即收回豁免。
 * 日志台 DOM 在诊断页组件内，经 `resolveFeedEl` 只读取用，不在组合式函数里持有节点。
 */
export function useDiagnosticsFeed(options: {
  diagnostics: Ref<DiagnosticView[]>;
  activePanel: Ref<PanelName | null>;
  resolveFeedEl: () => HTMLElement | null;
}): {
  diagnosticsFeedFollow: Ref<DiagnosticsFeedFollow>;
  onDiagnosticsFeedScroll: () => void;
  onDiagnosticsFeedUserIntent: () => void;
  jumpToLatestDiagnostics: () => void;
} {
  const { diagnostics, activePanel, resolveFeedEl } = options;
  const diagnosticsFeedFollow = ref<DiagnosticsFeedFollow>(initialDiagnosticsFeedFollow());
  let diagnosticsFeedProgrammaticScroll = false;

  function prefersReducedMotion(): boolean {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function diagnosticsFeedGeometry(el: HTMLElement): DiagnosticsFeedGeometry {
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  }

  function scrollDiagnosticsFeedToLatest(behavior: DiagnosticsFeedScrollBehavior): void {
    void nextTick(() => {
      const el = resolveFeedEl();
      if (el === null) return;
      diagnosticsFeedProgrammaticScroll = behavior === 'smooth';
      el.scrollTo({ top: el.scrollHeight, behavior });
    });
  }

  function onDiagnosticsFeedScroll(): void {
    const el = resolveFeedEl();
    if (el === null) return;
    if (diagnosticsFeedProgrammaticScroll) {
      if (isFeedAtBottom(diagnosticsFeedGeometry(el))) diagnosticsFeedProgrammaticScroll = false;
      return;
    }
    diagnosticsFeedFollow.value = feedFollowAfterUserScroll(diagnosticsFeedGeometry(el));
  }

  function onDiagnosticsFeedUserIntent(): void {
    diagnosticsFeedProgrammaticScroll = false;
  }

  function jumpToLatestDiagnostics(): void {
    // 先恢复吸附让入口立即消失；平滑滚动由豁免窗口保护，结束后贴底判定一致。
    diagnosticsFeedFollow.value = 'follow';
    scrollDiagnosticsFeedToLatest(feedActionOnJump(prefersReducedMotion()).behavior);
  }

  // 面板重开视为重新进入日志台：复位为吸附态并瞬时定位到最新事件。
  watch(activePanel, (panel) => {
    if (panel !== 'diagnostics') return;
    diagnosticsFeedFollow.value = initialDiagnosticsFeedFollow();
    scrollDiagnosticsFeedToLatest('auto');
  });

  // 快照刷新带来新事件时按吸附状态跟随；paused 时不拖动视口，交给“回到最新”。
  watch(
    () => diagnostics.value.length,
    () => {
      const action = feedActionOnNewEvents(diagnosticsFeedFollow.value, prefersReducedMotion());
      if (action.scroll) scrollDiagnosticsFeedToLatest(action.behavior);
    },
  );

  return {
    diagnosticsFeedFollow,
    onDiagnosticsFeedScroll,
    onDiagnosticsFeedUserIntent,
    jumpToLatestDiagnostics,
  };
}
