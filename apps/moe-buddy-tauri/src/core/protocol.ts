import { IPC_CONTRACT } from './contract';
import type { MaterialCommand } from './material';
import type {
  BuddyExpectation,
  EndpointKind,
  ManagementExitView,
  PanelName,
  ParameterView,
  SessionExpectation,
} from './types';

/** 与 Rust 宿主冻结的 IPC 名称。前端不得另造命令或事件。 */
export const IPC = {
  snapshot: 'prototype_snapshot',
  dispatch: 'prototype_dispatch',
  window: 'prototype_window',
  setHitMask: 'prototype_set_hit_mask',
  frame: 'prototype_frame',
  snapshotEvent: 'prototype://snapshot',
  bubbleSnapshotEvent: 'prototype://snapshot-bubble',
  menuSnapshotEvent: 'prototype://snapshot-menu',
  frameEvent: 'prototype://frame',
  hitMaskErrorEvent: 'prototype://hit-mask-error',
  managementDraftState: 'prototype_management_draft_state',
  materialState: 'prototype_material_state',
  materialCommand: 'prototype_material_command',
  materialPixels: 'prototype_material_pixels',
  materialEvent: 'prototype://material',
  bubbleOpenEvent: 'prototype://bubble',
  menuOpenEvent: 'prototype://menu',
  mainNavigateEvent: 'prototype://navigate',
  bubbleOpeningEvent: 'prototype://bubble-opening',
  /** 跨窗主题：只接受 main 上报，由桌面端定向转发给 pet/bubble/menu。 */
  theme: 'prototype_theme',
  themeEvent: 'prototype://theme',
  /** 浮窗装载晚于首份事件时的主题补拉；返回宿主缓存的最近一次生效主题。 */
  themeState: 'prototype_theme_state',
} as const;

export const WINDOW_COMMANDS = [
  'show_chat',
  'hide_chat',
  'show_pet',
  'hide_pet',
  'toggle_pause',
  'start_dragging',
  'quit',
  'open_bubble',
  'open_menu',
  'close_self',
  'show_main',
] as const;

export type WindowCommand = (typeof WINDOW_COMMANDS)[number];

export type WindowLabel = 'main' | 'pet' | 'bubble' | 'menu';

/** show_main 允许的页面参数；宿主定向发导航事件，由主窗走自己的回执流程。 */
export const SHOW_MAIN_PAGES = ['chat', 'memory', 'ability'] as const;

export type ShowMainPage = (typeof SHOW_MAIN_PAGES)[number];

/** 与 Rust 端 `open_panel`/`hide_panel` 的 panel 取值完全一致。 */
export const PANELS = ['presets', 'memory', 'diagnostics'] as const satisfies readonly PanelName[];

/** A 会话生命周期命令；仍只走 main 的受控派发入口。 */
export const SESSION_LIFECYCLE_COMMANDS = [
  'new_session',
  'switch_session',
  'archive_session',
] as const;

/** B 伙伴注册表命令；新 ID 由受信注册服务签发，前端只提交名称与人设意图。 */
export const BUDDY_LIFECYCLE_COMMANDS = [
  'create_buddy',
  'switch_buddy',
  'rename_buddy',
] as const;

/**
 * 每个业务命令发起时携带的伙伴上下文。字段名与形状是冻结契约的一部分：
 * 缺失、旧修订或另一伙伴由宿主拒绝为 NotExecuted。
 */
export interface DispatchContext {
  expectedBuddyId: string;
  expectedBuddiesRevision: number;
}

/** `prototype_dispatch` 的冻结负载：保留 `command`，另加必填 `context`。 */
export interface DispatchEnvelope {
  command: DispatchCommand;
  context: DispatchContext;
}

/** 发起时从宿主快照捕获上下文；空串哨兵表示宿主尚未签发任何伙伴。 */
export function dispatchContext(expectation: BuddyExpectation): DispatchContext {
  return {
    expectedBuddyId: expectation.expectedBuddyId,
    expectedBuddiesRevision: expectation.expectedBuddiesRevision,
  };
}

export function dispatchEnvelope(
  command: DispatchCommand,
  expectation: BuddyExpectation,
): DispatchEnvelope {
  return { command, context: dispatchContext(expectation) };
}

export interface ConfigureModelFields {
  endpoint: string;
  model: string;
  persona: string;
  allowTransmission: boolean;
  /** 字符串显式替换（空串清除）；null 仅在端点与模型均未变化时保留本次进程凭据。 */
  apiKey: string | null;
}

/** 连接预设的非秘密字段；连接不拥有模型和参数。 */
export interface ConnectionFields {
  name: string;
  protocol: string;
  endpoint: string;
  /** `complete` 原样发送；`service_root` 由宿主解析出完整聊天请求路径。 */
  endpointKind: EndpointKind;
}

/** 连接命令的目标与乐观并发栅栏：连接版本和目录修订都取发起时的快照。 */
export interface ConnectionTarget {
  id: string;
  expectedVersion: number;
  expectedConnectionsRevision: number;
}

/**
 * 连接测试随连接一并探测的用途：`model` 为 null 时只探测连接本身（地址与凭据），
 * 给出模型与参数时探测这份用途是否被服务接受。两种情况都不带人设、记忆或会话历史。
 */
export interface ConnectionTestFields {
  model: string | null;
  parameters: ParameterView[];
}

/** 伙伴聊天用途：引用连接，并独立保存模型与受支持参数。 */
export interface ChatUsageFields {
  connectionId: string;
  /**
   * 用户选中该连接时看到的 `ConnectionView.version`。未被引用的连接改址不会推进
   * 伙伴修订，宿主以此识别旧表单：与当前目录不一致即 `connection_stale`，未执行。
   */
  expectedConnectionVersion: number;
  model: string;
  /** 整数用十进制字符串；名称不得重复。 */
  parameters: ParameterView[];
  persona: string;
  /** 发送许可只在本次进程有效，每次绑定都显式给出。 */
  allowTransmission: boolean;
}

export type DispatchCommand =
  | {
      kind: 'create_buddy';
      label: string;
      persona: string;
      expectedManagementDraftVersion: number;
    }
  | { kind: 'switch_buddy'; id: string }
  | { kind: 'rename_buddy'; label: string; expectedManagementDraftVersion: number }
  | ({ kind: 'create_connection' } & ConnectionFields & {
      /** 发起时的目录修订；过期即 NotExecuted。 */
      expectedConnectionsRevision: number;
      /** 字符串设置本次进程凭据；null 或空串表示暂不设置。 */
      apiKey: string | null;
    })
  | ({ kind: 'update_connection'; id: string; expectedVersion: number } & ConnectionFields & {
      expectedConnectionsRevision: number;
      /** 字符串替换（空串清除）；null 仅在地址与协议未变化时保留本次进程凭据。 */
      apiKey: string | null;
    })
  | {
      kind: 'delete_connection';
      id: string;
      expectedVersion: number;
      expectedConnectionsRevision: number;
    }
  | ({ kind: 'test_connection' } & ConnectionTarget & ConnectionTestFields)
  | ({ kind: 'bind_chat_usage' } & ChatUsageFields)
  | { kind: 'set_draft'; text: string; expectedSessionId: string | null; expectedSessionsRevision: number }
  | { kind: 'send'; expectedSessionId: string | null; expectedSessionsRevision: number }
  | { kind: 'new_session'; expectedSessionId: string | null; expectedSessionsRevision: number }
  | {
      kind: 'switch_session';
      id: string;
      expectedSessionId: string | null;
      expectedSessionsRevision: number;
    }
  | {
      kind: 'archive_session';
      id: string;
      expectedSessionId: string | null;
      expectedSessionsRevision: number;
    }
  | { kind: 'hide_chat' }
  | { kind: 'close_chat' }
  | { kind: 'confirm_close'; discard: boolean; expectedIntent: ManagementExitView['intent'] | null }
  | { kind: 'confirm_management_discard'; version: number; intent: ManagementExitView['intent'] }
  | { kind: 'cancel_management_exit'; version: number; intent: ManagementExitView['intent'] }
  | { kind: 'revoke' }
  | { kind: 'open_panel'; panel: PanelName }
  | { kind: 'hide_panel'; panel: PanelName }
  | ({ kind: 'configure_model' } & ConfigureModelFields)
  | { kind: 'select_preset'; id: string }
  | { kind: 'remember'; text: string }
  | { kind: 'search_memories'; query: string }
  | { kind: 'update_memory'; id: string; revision: number; text: string }
  | { kind: 'delete_memory'; id: string; revision: number }
  | { kind: 'refresh_memories' }
  | { kind: 'refresh_diagnostics' };

function expectationFields(expectation: SessionExpectation): {
  expectedSessionId: string | null;
  expectedSessionsRevision: number;
} {
  return {
    expectedSessionId: expectation.expectedSessionId,
    expectedSessionsRevision: expectation.expectedSessionsRevision,
  };
}

export function setDraftCommand(text: string, expectation: SessionExpectation): DispatchCommand {
  return { kind: 'set_draft', text, ...expectationFields(expectation) };
}

export function sendCommand(expectation: SessionExpectation): DispatchCommand {
  return { kind: 'send', ...expectationFields(expectation) };
}

export function newSessionCommand(expectation: SessionExpectation): DispatchCommand {
  return { kind: 'new_session', ...expectationFields(expectation) };
}

/**
 * 创建伙伴只提交有界名称、人设与表单提交时的精确管理草稿版本。实例 ID、
 * 路径、继承来源与权限都由受信服务决定，前端不提供这些字段。
 */
export function createBuddyCommand(
  label: string,
  persona: string,
  expectedManagementDraftVersion: number,
): DispatchCommand {
  return { kind: 'create_buddy', label, persona, expectedManagementDraftVersion };
}

/** 选择已有伙伴；ID 必须来自宿主注册表，前端不构造。 */
export function switchBuddyCommand(id: string): DispatchCommand {
  return { kind: 'switch_buddy', id };
}

/** 改名只提交显示名与精确管理草稿版本；不改变实例身份、人设或模型绑定。 */
export function renameBuddyCommand(
  label: string,
  expectedManagementDraftVersion: number,
): DispatchCommand {
  return { kind: 'rename_buddy', label, expectedManagementDraftVersion };
}

export function switchSessionCommand(id: string, expectation: SessionExpectation): DispatchCommand {
  return { kind: 'switch_session', id, ...expectationFields(expectation) };
}

export function archiveSessionCommand(id: string, expectation: SessionExpectation): DispatchCommand {
  return { kind: 'archive_session', id, ...expectationFields(expectation) };
}

export function hideChatCommand(): DispatchCommand {
  return { kind: 'hide_chat' };
}

export function closeChatCommand(): DispatchCommand {
  return { kind: 'close_chat' };
}

export function confirmCloseCommand(
  discard: boolean,
  expectedIntent: ManagementExitView['intent'] | null,
): DispatchCommand {
  return { kind: 'confirm_close', discard, expectedIntent };
}

export function confirmManagementDiscardCommand(
  version: number,
  intent: ManagementExitView['intent'],
): DispatchCommand {
  return { kind: 'confirm_management_discard', version, intent };
}

export function cancelManagementExitCommand(
  version: number,
  intent: ManagementExitView['intent'],
): DispatchCommand {
  return { kind: 'cancel_management_exit', version, intent };
}

export function revokeCommand(): DispatchCommand {
  return { kind: 'revoke' };
}

export function openPanelCommand(panel: PanelName): DispatchCommand {
  return { kind: 'open_panel', panel };
}

export function hidePanelCommand(panel: PanelName): DispatchCommand {
  return { kind: 'hide_panel', panel };
}

export function configureModelCommand(fields: ConfigureModelFields): DispatchCommand {
  return {
    kind: 'configure_model',
    endpoint: fields.endpoint,
    model: fields.model,
    persona: fields.persona,
    allowTransmission: fields.allowTransmission,
    apiKey: fields.apiKey,
  };
}

export function selectPresetCommand(id: string): DispatchCommand {
  return { kind: 'select_preset', id };
}

/** C1 应用级连接命令；仍只走 main 的受控派发入口。 */
export const CONNECTION_COMMANDS = IPC_CONTRACT.connectionCommands as readonly (
  | 'create_connection'
  | 'update_connection'
  | 'delete_connection'
  | 'bind_chat_usage'
  | 'test_connection'
)[];

/**
 * 构造受支持参数的线格式。整数用十进制字符串，避免经 JavaScript 数字丢精度。
 * 这里只做形状转换，允许集合与范围由宿主裁决。
 */
export function parameter(name: string, kind: 'number', value: number): ParameterView;
/** 整数以字符串传入以保真；普通范围内的数字也可以。 */
export function parameter(
  name: string,
  kind: 'integer',
  value: string | number,
): ParameterView;
export function parameter(name: string, kind: 'boolean', value: boolean): ParameterView;
export function parameter(name: string, kind: 'text', value: string): ParameterView;
export function parameter(
  name: string,
  kind: ParameterView['kind'],
  value: number | string | boolean,
): ParameterView {
  if (kind === 'integer') {
    return { name, kind, value: String(value) };
  }
  if (kind === 'number') {
    return { name, kind, value: Number(value) };
  }
  if (kind === 'boolean') {
    return { name, kind, value: Boolean(value) };
  }
  return { name, kind, value: String(value) };
}

export function createConnectionCommand(
  fields: ConnectionFields,
  expectedConnectionsRevision: number,
  apiKey: string | null = null,
): DispatchCommand {
  return { kind: 'create_connection', ...fields, expectedConnectionsRevision, apiKey };
}

export function updateConnectionCommand(
  target: ConnectionTarget,
  fields: ConnectionFields,
  apiKey: string | null,
): DispatchCommand {
  return {
    kind: 'update_connection',
    id: target.id,
    expectedVersion: target.expectedVersion,
    expectedConnectionsRevision: target.expectedConnectionsRevision,
    ...fields,
    apiKey,
  };
}

export function deleteConnectionCommand(target: ConnectionTarget): DispatchCommand {
  return {
    kind: 'delete_connection',
    id: target.id,
    expectedVersion: target.expectedVersion,
    expectedConnectionsRevision: target.expectedConnectionsRevision,
  };
}

/**
 * 测试一条已保存的连接。凭据由宿主取该连接本次进程的 Key，命令里没有任何
 * 人设、历史或许可字段；`model` 必须显式给出（null 或字符串）。
 */
export function testConnectionCommand(
  target: ConnectionTarget,
  fields: ConnectionTestFields,
): DispatchCommand {
  return {
    kind: 'test_connection',
    id: target.id,
    expectedVersion: target.expectedVersion,
    expectedConnectionsRevision: target.expectedConnectionsRevision,
    model: fields.model,
    parameters: fields.parameters.map((item) => ({ ...item })),
  };
}

export function bindChatUsageCommand(fields: ChatUsageFields): DispatchCommand {
  return {
    kind: 'bind_chat_usage',
    connectionId: fields.connectionId,
    expectedConnectionVersion: fields.expectedConnectionVersion,
    model: fields.model,
    parameters: fields.parameters.map((item) => ({ ...item })),
    persona: fields.persona,
    allowTransmission: fields.allowTransmission,
  };
}

export function rememberCommand(text: string): DispatchCommand {
  return { kind: 'remember', text };
}

export function searchMemoriesCommand(query: string): DispatchCommand {
  return { kind: 'search_memories', query };
}

export function updateMemoryCommand(id: string, revision: number, text: string): DispatchCommand {
  return { kind: 'update_memory', id, revision, text };
}

export function deleteMemoryCommand(id: string, revision: number): DispatchCommand {
  return { kind: 'delete_memory', id, revision };
}

export function refreshMemoriesCommand(): DispatchCommand {
  return { kind: 'refresh_memories' };
}

export function refreshDiagnosticsCommand(): DispatchCommand {
  return { kind: 'refresh_diagnostics' };
}

/**
 * 主窗必须在发起时携带完整伙伴上下文的窗口命令。宠物窗只保留既有的
 * show_chat 与呈现/拖动/浮窗入口，不能借窗口命令隐藏聊天、退出或读取伙伴目录。
 */
export const WINDOW_CONTEXT_COMMANDS = IPC_CONTRACT.windowContextCommands as readonly WindowCommand[];

/**
 * `prototype_window` 的冻结负载：主窗上下文命令带 `context`，show_main 带
 * 页面参数，open_menu 可带宠物窗内锚点，纯呈现命令不带额外字段。
 */
export interface WindowCommandEnvelope {
  command: WindowCommand;
  context?: DispatchContext;
  page?: ShowMainPage;
  anchor?: { x: number; y: number };
}

export function windowCommandRequiresContext(command: WindowCommand): boolean {
  return WINDOW_CONTEXT_COMMANDS.includes(command);
}

export function windowCommandPayload(
  command: WindowCommand,
  label: string | null | undefined,
  expectation?: BuddyExpectation,
  extra?: { page?: ShowMainPage; anchor?: { x: number; y: number } },
): WindowCommandEnvelope {
  if (!windowCommandAllowed(label ?? undefined, command, extra?.page)) {
    throw new TypeError(`window ${label ?? 'unknown'} cannot run ${command}`);
  }
  if (command === 'show_main') {
    if (extra?.page === undefined || !showMainPageAllowed(extra.page)) {
      throw new TypeError('show_main requires a whitelisted page');
    }
    return { command, page: extra.page };
  }
  if (command === 'open_menu' && extra?.anchor !== undefined) {
    return { command, anchor: { ...extra.anchor } };
  }
  if (label === 'pet' && (command === 'hide_chat' || command === 'quit')) {
    throw new TypeError('pet window cannot hide chat or quit the application');
  }
  if (label === 'main' && windowCommandRequiresContext(command)) {
    if (expectation === undefined) {
      throw new TypeError('main window command requires the initiating buddy context');
    }
    // 上下文在调用方发起时捕获，这里只固化并复制，不读取当前选择。
    return { command, context: dispatchContext(expectation) };
  }
  return { command };
}

/** 读取与派发按「标签×命令」矩阵收口；完整标签矩阵在 Rust 侧逐条复验。 */

/** 快照读取：main 拿完整快照，bubble/menu 只拿宿主过滤后的受限视图。 */
export function snapshotSourceAllowed(label: string | null | undefined): boolean {
  return label === 'main' || label === 'bubble' || label === 'menu';
}

/**
 * 业务派发矩阵：main 保留全部命令；bubble 只允许当前会话的 set_draft/send；
 * 菜单没有任何业务派发命令（不派发 open_panel，也不派发 select_preset）。
 */
export function dispatchCommandAllowed(
  label: string | null | undefined,
  command: DispatchCommand,
): boolean {
  if (label === 'main') return true;
  if (label === 'bubble') {
    return command.kind === 'set_draft' || command.kind === 'send';
  }
  return false;
}

/** 管理稿同步、会话/伙伴生命周期仍然只授予主窗。 */
export function sessionLifecycleAllowed(label: string | null | undefined): boolean {
  return label === 'main';
}

export function buddyLifecycleAllowed(label: string | null | undefined): boolean {
  return label === 'main';
}

/** 帧状态只属于主窗与宠物窗的呈现链；浮窗不得读取。 */
export function frameSourceAllowed(label: string | null | undefined): boolean {
  return label === 'main' || label === 'pet';
}

/** 素材状态 main/pet 可读；菜单只读播放元数据。 */
export function materialStateAllowed(label: string | null | undefined): boolean {
  return label === 'main' || label === 'pet' || label === 'menu';
}

/** 素材命令 main 全量保留；菜单只允许 play，暂停/继续走既有 toggle_pause。 */
export function materialCommandAllowed(
  label: string | null | undefined,
  command: MaterialCommand,
): boolean {
  if (label === 'main') return true;
  if (label === 'menu') return command.type === 'play';
  return false;
}

/**
 * 窗口命令矩阵（标签×子命令×参数）；Rust 侧按同一矩阵默认拒绝。
 * - main 保留既有命令；pet 另有拖动与打开气泡/菜单；
 * - bubble 只能 show_chat / close_self / show_main(白名单页面)；
 * - menu 不能 start_dragging、不能 hide_chat。
 */
export function windowCommandAllowed(
  label: string | null | undefined,
  command: WindowCommand,
  page?: string,
): boolean {
  // 参数与子命令绑定：只有 show_main 接受页面参数，其余命令带参数即拒绝；
  // show_main 的页面必须在白名单内。
  if (page !== undefined && command !== 'show_main') return false;
  if (command === 'show_main' && (page === undefined || !showMainPageAllowed(page))) {
    return false;
  }
  switch (label) {
    case 'main':
      return (
        command === 'show_chat' ||
        command === 'hide_chat' ||
        command === 'show_pet' ||
        command === 'hide_pet' ||
        command === 'toggle_pause' ||
        command === 'quit'
      );
    case 'pet':
      return (
        command === 'show_chat' ||
        command === 'toggle_pause' ||
        command === 'start_dragging' ||
        command === 'open_bubble' ||
        command === 'open_menu'
      );
    case 'bubble':
      return command === 'show_chat' || command === 'close_self' || command === 'show_main';
    case 'menu':
      return (
        command === 'show_chat' ||
        command === 'hide_pet' ||
        command === 'toggle_pause' ||
        command === 'quit' ||
        command === 'close_self' ||
        command === 'open_bubble' ||
        command === 'show_main'
      );
    default:
      return false;
  }
}

/** show_main 的页面参数白名单；越权页面由宿主拒绝。 */
export function showMainPageAllowed(page: string): page is ShowMainPage {
  return (SHOW_MAIN_PAGES as readonly string[]).includes(page);
}
