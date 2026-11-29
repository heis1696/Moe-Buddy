import { isRecord } from './snapshot';

/**
 * V2-2 浮窗受限快照：宿主在返回数据前按窗口过滤，前端只解析这些冻结形状。
 * 未知字段整份拒绝，不做双版本兼容。
 */

/** 气泡聊天投影：权威草稿、最近 3 条消息、消息总数与当前聊天状态。 */
export interface BubbleChatView {
  draft: string;
  status: string;
  failure: string | null;
  recentMessages: { role: string; text: string }[];
  totalMessages: number;
}

/** 气泡窗受限快照：只含当前会话聊天所需最小状态与派发回执所需预期。 */
export interface BubbleSnapshot {
  revision: number;
  presentationRevision: number;
  mode: string;
  revoked: boolean;
  notice: string | null;
  activeBuddyId: string | null;
  buddiesRevision: number;
  activeSessionId: string | null;
  sessionsRevision: number;
  activePreset: string;
  externalTransmissionAllowed: boolean;
  closeConfirmation: boolean;
  chat: BubbleChatView;
}

/** 菜单窗受限快照：状态头、预设摘要与素材播放所需伙伴预期。 */
export interface MenuSnapshot {
  revision: number;
  presentationRevision: number;
  revoked: boolean;
  notice: string | null;
  buddyLabel: string | null;
  activeBuddyId: string | null;
  buddiesRevision: number;
  activePreset: string;
  externalTransmissionAllowed: boolean;
  closeConfirmation: boolean;
}

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isOptionalText(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function parseRecentMessages(value: unknown): BubbleChatView['recentMessages'] | null {
  if (!Array.isArray(value) || value.length > 3) return null;
  const messages: BubbleChatView['recentMessages'] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      Object.keys(item).sort().join(',') !== 'role,text' ||
      typeof item.role !== 'string' ||
      typeof item.text !== 'string'
    ) {
      return null;
    }
    messages.push({ role: item.role, text: item.text });
  }
  return messages;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

const BUBBLE_KEYS = [
  'revision',
  'presentationRevision',
  'mode',
  'revoked',
  'notice',
  'activeBuddyId',
  'buddiesRevision',
  'activeSessionId',
  'sessionsRevision',
  'activePreset',
  'externalTransmissionAllowed',
  'closeConfirmation',
  'chat',
] as const;

const BUBBLE_CHAT_KEYS = ['draft', 'status', 'failure', 'recentMessages', 'totalMessages'] as const;

const MENU_KEYS = [
  'revision',
  'presentationRevision',
  'revoked',
  'notice',
  'buddyLabel',
  'activeBuddyId',
  'buddiesRevision',
  'activePreset',
  'externalTransmissionAllowed',
  'closeConfirmation',
] as const;

export function parseBubbleSnapshot(value: unknown): BubbleSnapshot | null {
  if (!isRecord(value) || !hasExactKeys(value, BUBBLE_KEYS)) return null;
  if (
    !isSafeCount(value.revision) ||
    !isSafeCount(value.presentationRevision) ||
    typeof value.mode !== 'string'
  ) return null;
  if (typeof value.revoked !== 'boolean' || !isOptionalText(value.notice)) return null;
  if (
    (value.activeBuddyId !== null && typeof value.activeBuddyId !== 'string') ||
    !isSafeCount(value.buddiesRevision) ||
    (value.activeSessionId !== null && typeof value.activeSessionId !== 'string') ||
    !isSafeCount(value.sessionsRevision)
  ) {
    return null;
  }
  if (
    typeof value.activePreset !== 'string' ||
    typeof value.externalTransmissionAllowed !== 'boolean' ||
    typeof value.closeConfirmation !== 'boolean'
  ) {
    return null;
  }
  const chat = value.chat;
  if (!isRecord(chat) || !hasExactKeys(chat, BUBBLE_CHAT_KEYS)) return null;
  if (typeof chat.draft !== 'string' || typeof chat.status !== 'string') return null;
  if (!isOptionalText(chat.failure) || !isSafeCount(chat.totalMessages)) return null;
  const recentMessages = parseRecentMessages(chat.recentMessages);
  // 宿主固定发送 min(3, total) 条：数量与消息总数不一致的信封整份拒绝。
  if (recentMessages === null || recentMessages.length !== Math.min(3, chat.totalMessages)) {
    return null;
  }
  return {
    revision: value.revision,
    presentationRevision: value.presentationRevision,
    mode: value.mode,
    revoked: value.revoked,
    notice: value.notice,
    activeBuddyId: value.activeBuddyId,
    buddiesRevision: value.buddiesRevision,
    activeSessionId: value.activeSessionId,
    sessionsRevision: value.sessionsRevision,
    activePreset: value.activePreset,
    externalTransmissionAllowed: value.externalTransmissionAllowed,
    closeConfirmation: value.closeConfirmation,
    chat: {
      draft: chat.draft,
      status: chat.status,
      failure: chat.failure,
      recentMessages,
      totalMessages: chat.totalMessages,
    },
  };
}

export function parseMenuSnapshot(value: unknown): MenuSnapshot | null {
  if (!isRecord(value) || !hasExactKeys(value, MENU_KEYS)) return null;
  if (
    !isSafeCount(value.revision) ||
    !isSafeCount(value.presentationRevision) ||
    typeof value.revoked !== 'boolean'
  ) return null;
  if (!isOptionalText(value.notice) || !isOptionalText(value.buddyLabel)) return null;
  if (
    (value.activeBuddyId !== null && typeof value.activeBuddyId !== 'string') ||
    !isSafeCount(value.buddiesRevision) ||
    typeof value.activePreset !== 'string' ||
    typeof value.externalTransmissionAllowed !== 'boolean' ||
    typeof value.closeConfirmation !== 'boolean'
  ) {
    return null;
  }
  return {
    revision: value.revision,
    presentationRevision: value.presentationRevision,
    revoked: value.revoked,
    notice: value.notice,
    buddyLabel: value.buddyLabel,
    activeBuddyId: value.activeBuddyId,
    buddiesRevision: value.buddiesRevision,
    activePreset: value.activePreset,
    externalTransmissionAllowed: value.externalTransmissionAllowed,
    closeConfirmation: value.closeConfirmation,
  };
}

export interface BubbleOpenPayload {
  mode: 'chat' | 'choice';
}

export interface MenuOpenPayload {
  dir: 'left' | 'right';
}

/** 浮窗打开事件由宿主定向发出；负载形状未知时按未打开处理。 */
export function parseBubbleOpenPayload(value: unknown): BubbleOpenPayload | null {
  if (!isRecord(value)) return null;
  if (value.mode !== 'chat' && value.mode !== 'choice') return null;
  return { mode: value.mode };
}

export function parseMenuOpenPayload(value: unknown): MenuOpenPayload | null {
  if (!isRecord(value)) return null;
  if (value.dir !== 'left' && value.dir !== 'right') return null;
  return { dir: value.dir };
}

export interface FloatEnvelope<T> {
  snapshot: T | null;
}

/** 浮窗快照事件信封：成功事件只携带 snapshot；形状未知时丢弃。 */
export function parseFloatEnvelope<T>(
  payload: unknown,
  parseSnapshot: (value: unknown) => T | null,
): T | null {
  if (!isRecord(payload)) return null;
  const keys = Object.keys(payload).sort();
  if (keys.length !== 2 || keys[0] !== 'error' || keys[1] !== 'snapshot') return null;
  if (payload.error !== null) return null;
  return parseSnapshot(payload.snapshot);
}
