/**
 * 创作工作台 IPC 契约（冻结）：命令固定为 `prototype_workbench`，参数 `{ command }`，
 * 命令用 `type` 判别；回复与 `prototype://workbench` 事件只含
 * `{ revision, dirty, exitBlocked }`，不含聊天、伙伴、记忆、模型密钥或图正文。
 * 只有 main 能 open；只有 workbench 窗口能 begin_edit/discard/continue_editing；
 * state 只向 main/workbench 返回工作台自身状态。
 */

export const WORKBENCH_IPC_COMMAND = 'prototype_workbench';
export const WORKBENCH_STATE_EVENT = 'prototype://workbench';

export type WorkbenchCommandType = 'open' | 'state' | 'begin_edit' | 'discard' | 'continue_editing';

/** 冻结命令形状：多余字段由宿主拒绝；前端只构造这些精确形状。 */
export type WorkbenchCommandBody =
  | { type: 'open' }
  | { type: 'state' }
  | { type: 'begin_edit'; expectedRevision: number }
  | { type: 'discard'; expectedRevision: number }
  | { type: 'continue_editing'; expectedRevision: number };

export function workbenchOpenCommand(): WorkbenchCommandBody {
  return { type: 'open' };
}

export function workbenchStateCommand(): WorkbenchCommandBody {
  return { type: 'state' };
}

export function workbenchBeginEditCommand(expectedRevision: number): WorkbenchCommandBody {
  return { type: 'begin_edit', expectedRevision };
}

export function workbenchDiscardCommand(expectedRevision: number): WorkbenchCommandBody {
  return { type: 'discard', expectedRevision };
}

export function workbenchContinueEditingCommand(expectedRevision: number): WorkbenchCommandBody {
  return { type: 'continue_editing', expectedRevision };
}

/** 宿主对工作台自身状态的唯一投影；revision 为正 JS 安全整数且单调。 */
export interface WorkbenchHostState {
  revision: number;
  dirty: boolean;
  exitBlocked: boolean;
}

/**
 * 只接受精确的三字段形状；字段缺失、多余或 revision 非正安全整数都视为
 * 无法识别的工作台状态，由调用方保持未确认的保守状态。
 */
export function parseWorkbenchHostState(payload: unknown): WorkbenchHostState | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const keys = Object.keys(payload).sort();
  if (keys.length !== 3 || keys[0] !== 'dirty' || keys[1] !== 'exitBlocked' || keys[2] !== 'revision') {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const revision = record.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (typeof record.dirty !== 'boolean' || typeof record.exitBlocked !== 'boolean') return null;
  return { revision, dirty: record.dirty, exitBlocked: record.exitBlocked };
}

/** 修订单调：比已确认状态更旧的回包/事件按过期丢弃。 */
export function isStaleWorkbenchState(state: WorkbenchHostState, knownRevision: number): boolean {
  return state.revision < knownRevision;
}

/**
 * 窗口来源许可：open 只允许 main 发起且不由前端指定窗口；编辑类命令只允许
 * workbench 窗口；state 只回答 main/workbench。未知 label（宿主未注入）拒绝。
 */
export function workbenchCommandAllowed(
  label: string | null | undefined,
  type: WorkbenchCommandType,
): boolean {
  if (type === 'open') return label === 'main';
  if (type === 'state') return label === 'main' || label === 'workbench';
  return label === 'workbench';
}
