/**
 * 素材画布项目 IPC 契约（冻结）：命令固定为 `prototype_workbench_project`，
 * 参数 `{ command }`，命令用 `type` 判别并拒绝未知字段。回复精确为
 * `{ state, receipt }`：`state` 为四字段项目状态，普通命令 `receipt` 为 null，
 * 只有保存携带写入回执。`prototype://workbench-project` 事件只含同一份状态，
 * 不携带项目正文、路径、伙伴、聊天或凭据。
 *
 * 权限：整组命令只允许实际 workbench 窗口调用；main/pet/bubble/menu 拒绝。
 */

export const WORKBENCH_PROJECT_IPC_COMMAND = 'prototype_workbench_project';
export const WORKBENCH_PROJECT_STATE_EVENT = 'prototype://workbench-project';

/** 项目状态：revision 为正 JS 安全整数且单调；任一可见变化都必须推进 revision。 */
export interface WorkbenchProjectState {
  revision: number;
  dirty: boolean;
  exitBlocked: boolean;
  busy: boolean;
}

/** 保存回执：written 时 fileName 仅为文件名；cancelled 时为 null。 */
export interface WorkbenchProjectSaveReceipt {
  status: 'written' | 'cancelled';
  expectedRevision: number;
  committedRevision: number;
  fileName: string | null;
}

/** 宿主对项目命令的回复；receipt 只在保存命令可能为非 null。 */
export interface WorkbenchProjectReply {
  state: WorkbenchProjectState;
  receipt: WorkbenchProjectSaveReceipt | null;
}

export type WorkbenchProjectCommandBody =
  | { type: 'state' }
  | { type: 'begin_edit'; expectedRevision: number }
  | { type: 'replace'; expectedRevision: number }
  | { type: 'discard'; expectedRevision: number }
  | { type: 'continue_editing'; expectedRevision: number }
  | { type: 'save'; expectedRevision: number; projectJson: string };

export function workbenchProjectStateCommand(): WorkbenchProjectCommandBody {
  return { type: 'state' };
}

export function workbenchProjectBeginEditCommand(expectedRevision: number): WorkbenchProjectCommandBody {
  return { type: 'begin_edit', expectedRevision };
}

export function workbenchProjectReplaceCommand(expectedRevision: number): WorkbenchProjectCommandBody {
  return { type: 'replace', expectedRevision };
}

export function workbenchProjectDiscardCommand(expectedRevision: number): WorkbenchProjectCommandBody {
  return { type: 'discard', expectedRevision };
}

export function workbenchProjectContinueEditingCommand(expectedRevision: number): WorkbenchProjectCommandBody {
  return { type: 'continue_editing', expectedRevision };
}

export function workbenchProjectSaveCommand(expectedRevision: number, projectJson: string): WorkbenchProjectCommandBody {
  return { type: 'save', expectedRevision, projectJson };
}

/**
 * 只接受精确的四字段状态；字段缺失、多余或 revision 非正安全整数都视为
 * 无法识别，由调用方保持未确认的保守状态。
 */
export function parseWorkbenchProjectState(payload: unknown): WorkbenchProjectState | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const keys = Object.keys(payload).sort();
  if (keys.length !== 4 || keys[0] !== 'busy' || keys[1] !== 'dirty' || keys[2] !== 'exitBlocked' || keys[3] !== 'revision') {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const revision = record.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (
    typeof record.dirty !== 'boolean'
    || typeof record.exitBlocked !== 'boolean'
    || typeof record.busy !== 'boolean'
  ) {
    return null;
  }
  return { revision, dirty: record.dirty, exitBlocked: record.exitBlocked, busy: record.busy };
}

/** 只接受精确的 `{ state, receipt }` 回复形状。 */
export function parseWorkbenchProjectReply(payload: unknown): WorkbenchProjectReply | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const keys = Object.keys(payload).sort();
  if (keys.length !== 2 || keys[0] !== 'receipt' || keys[1] !== 'state') return null;
  const record = payload as Record<string, unknown>;
  const state = parseWorkbenchProjectState(record.state);
  if (state === null) return null;
  if (record.receipt === null) return { state, receipt: null };
  const receipt = parseSaveReceipt(record.receipt);
  return receipt === null ? null : { state, receipt };
}

function parseSaveReceipt(payload: unknown): WorkbenchProjectSaveReceipt | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const keys = Object.keys(payload).sort();
  if (
    keys.length !== 4
    || keys[0] !== 'committedRevision'
    || keys[1] !== 'expectedRevision'
    || keys[2] !== 'fileName'
    || keys[3] !== 'status'
  ) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (record.status !== 'written' && record.status !== 'cancelled') return null;
  const expectedRevision = record.expectedRevision;
  const committedRevision = record.committedRevision;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return null;
  if (typeof committedRevision !== 'number' || !Number.isSafeInteger(committedRevision) || committedRevision < 1) return null;
  if (record.status === 'written') {
    if (typeof record.fileName !== 'string' || record.fileName.length === 0) return null;
  } else if (record.fileName !== null) {
    return null;
  }
  return {
    status: record.status,
    expectedRevision,
    committedRevision,
    fileName: record.fileName,
  };
}

/**
 * 窗口来源许可：整组命令只允许 workbench 窗口发起；未知 label（浏览器或
 * 宿主未注入）拒绝。open 类动作不属于本命令，由 `prototype_workbench` 承担。
 */
export function workbenchProjectCommandAllowed(label: string | null | undefined): boolean {
  return label === 'workbench';
}
