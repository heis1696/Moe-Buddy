import type { Ref } from 'vue';
import type {
  BuddyDraftDiscardWatermarks,
  BuddySessionDrafts,
} from '../../core/buddy';
import type { DraftSyncQueue } from '../../core/draftSync';
import type { ManagementDraftSync } from '../../core/managementDraftSync';
import type { Operation } from '../../core/failure';
import type { CommandUnconfirmedLock } from '../../core/refresh';
import type { RevisionOrderedSnapshots, SnapshotUpdate } from '../../core/snapshot';
import type { PanelTarget } from '../../core/panelGuard';
import type { ModelFormState } from '../../core/modelConfig';
import type { MemoryDeleteArm, MemoryEditState } from '../../core/memoryEditor';
import type { DiagnosticsFeedFollow } from '../../core/diagnosticsFeed';
import type { DispatchCommand } from '../../core/protocol';
import type { PageId } from '../pages/registry';
import type {
  BuddyExpectation,
  BuddyView,
  ManagementExitView,
  MemoryView,
  ModelSettingsView,
  PresetView,
  PrototypeSnapshot,
  SessionExpectation,
  SnapshotResponse,
} from '../../core/types';

/** 会话生命周期失败分支的恢复凭据（与 MainView 原定义一致）。 */
export interface SessionDraftCapture {
  expectedSessionId: string | null;
  expectedSessionsRevision: number;
  draftEditGeneration: number;
}

/**
 * MainView 各组合式函数共享的编排内核：跨模块的可变原语、常驻实例与
 * 彼此暴露的状态/动作。字段都在调用时读写，避免模块级单例；MainView
 * 在 setup 中创建唯一一份并随组件销毁丢弃。组合式函数的构造器只创建
 * 状态，不读取 link 上尚未回填的字段；跨模块调用都在事件触发时发生。
 */
export interface MainViewLink {
  /** ---- 跨模块可变原语（直接读写） ---- */
  /** 组件已卸载；置位后所有异步回填失效。 */
  disposed: boolean;
  /** 当前伙伴作用域（发起命令时捕获的预期选择与注册表修订）。 */
  buddyTarget: BuddyExpectation;
  /** 伙伴作用域代际：切换伙伴、撤权或释放都会推进，旧异步回填不得写回。 */
  buddyScopeGeneration: number;
  /** 当前草稿/发送命令携带的预期会话与目录修订。 */
  draftTarget: SessionExpectation;
  /** 本地草稿编辑/交互代际：每次输入、作用域切换、撤权清理都推进。 */
  draftEditGeneration: number;
  /** 模型表单交互代际。 */
  modelInteractionGeneration: number;
  /** 管理交互代际。 */
  managementInteractionGeneration: number;
  /** 最近一次已记录到同步器的本地管理编辑信号，避免回包基线被当成新编辑。 */
  lastManagementDraftSignal: string | null;
  /** 最近一次未收口副作用的操作名；null 表示无在途未知。 */
  unconfirmedOperation: Operation | null;
  /** 当前聊天草稿同步队列（作用域切换时整体替换，身份比较据此失效）。 */
  draftSync: DraftSyncQueue;
  /** 当前管理编辑同步队列（绑定完整伙伴作用域）。 */
  managementDraftSync: ManagementDraftSync;

  /** ---- 常驻实例（创建后不变） ---- */
  readonly snapshots: RevisionOrderedSnapshots;
  readonly commandLock: CommandUnconfirmedLock;
  readonly buddyDrafts: BuddySessionDrafts;
  readonly buddyDiscardWatermarks: BuddyDraftDiscardWatermarks;
  /** 页面/面板切换守卫（useNavigation 使用，伙伴层撤权清场时取消挂起请求）。 */
  readonly panelGuard: import('../../core/panelGuard').PanelSwitchGuard;

  /** ---- 快照层与投影（useSnapshot） ---- */
  snapshot: Ref<PrototypeSnapshot | null>;
  connectionState: Ref<'loading' | 'ready' | 'failed'>;
  fatalMessage: Ref<string>;
  lastError: Ref<string | null>;
  paused: Ref<boolean | null>;
  revoked: Readonly<Ref<boolean>>;
  activeBuddy: Readonly<Ref<BuddyView | null>>;
  activeBuddyId: Readonly<Ref<string | null>>;
  activeBuddyPersona: Readonly<Ref<string | null>>;
  buddiesRevision: Readonly<Ref<number>>;
  activeSessionId: Readonly<Ref<string | null>>;
  activeSessionArchived: Readonly<Ref<boolean>>;
  sessionCatalogAvailable: Readonly<Ref<boolean>>;
  sessionsRevision: Readonly<Ref<number>>;
  memories: Readonly<Ref<MemoryView[]>>;
  closeConfirmation: Readonly<Ref<boolean>>;
  /** 伙伴注册表可用性与列表（宿主签发；useSnapshot 投影）。 */
  buddyCatalogAvailable: Readonly<Ref<boolean>>;
  buddies: Readonly<Ref<import('../../core/types').BuddyView[]>>;
  /** 当前会话仍有在途发送（chat 状态或会话目录状态）。 */
  sessionSendingInFlight: Readonly<Ref<boolean>>;
  /** 当前活动伙伴上下文可用于发送等业务命令。 */
  hasActiveBuddyContext: Readonly<Ref<boolean>>;
  /** 会话目录中的当前会话处于未知/在途状态。 */
  sessionStatusUnknown: Readonly<Ref<boolean>>;
  setError: (text: string, revision: number | null) => void;
  clearError: () => void;
  latchRevocation: (buddyId: string) => void;
  revocationLatched: () => boolean;
  /** 仅当横幅错误不新于给定 revision 时清除（快照推进可清旧错误）。 */
  clearErrorIfCurrent: (revision: number) => void;
  refreshPausedFromHost: () => Promise<void>;
  handleFrameEvent: (state: unknown) => void;
  handleSnapshotEvent: (response: SnapshotResponse | null) => void;
  detachListeners: () => Promise<import('../../core/types').PrototypeError | null>;
  resetForReload: () => void;
  /** 当前登记的平台事件监听释放句柄；initialize/unmount 维护。 */
  unlisteners: import('../../core/listeners').Unlisten[];
  responseBuddyMismatch: (response: SnapshotResponse, buddyId: string) => boolean;
  responseCatalogMismatch: (response: SnapshotResponse, expected: SessionExpectation) => boolean;
  sessionResponseIsStale: (response: SnapshotResponse, expectation: SessionExpectation) => boolean;

  /** ---- 命令锁（useCommandLock） ---- */
  busy: Ref<boolean>;
  commandUnconfirmed: Ref<boolean>;
  globalUnknown: Ref<boolean>;
  unknownOperationLabel: Ref<string | null>;
  markCommandUnknown: (
    operation: Operation,
    source: 'ipc_reply_lost' | 'business_unknown',
    sessionId?: string | null,
    buddyId?: string,
  ) => void;
  syncCommandUnconfirmed: () => void;

  /** ---- 草稿层（useDrafts） ---- */
  draft: Ref<string>;
  composing: Ref<boolean>;
  adoptSessionScope: () => void;
  reconcileDraft: () => void;
  consumeChatDraftDiscard: (current: PrototypeSnapshot | null) => void;
  pruneBuddyDrafts: (current: PrototypeSnapshot | null) => void;
  rememberSessionDraft: (
    sessionId: string,
    text: string,
    synced?: boolean,
    buddyId?: string,
    current?: PrototypeSnapshot | null,
  ) => void;
  rememberCurrentDraft: (text: string) => void;
  flushLatestDraft: (text: string) => Promise<boolean>;
  onDraftInput: (event: Event) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (event: CompositionEvent) => void;
  createDraftSync: () => import('../../core/draftSync').DraftSyncQueue;
  recreateDraftSync: (retainUnsynced: string | null) => void;
  handleDraftSettled: (
    text: string,
    response: SnapshotResponse | null,
    error: unknown,
  ) => void;

  /** ---- 伙伴注册表层（useBuddyRegistry） ---- */
  buddyForm: { label: string; persona: string };
  buddyCreateOpen: Ref<boolean>;
  buddyRenameOpen: Ref<boolean>;
  buddyRenameLabel: Ref<string>;
  buddyNotice: Ref<string | null>;
  buddyError: Ref<string | null>;
  buddyActionBlockReason: Readonly<Ref<string | null>>;
  createBuddyBlockReason: Readonly<Ref<string | null>>;
  adoptBuddyScope: (previousSnapshot: PrototypeSnapshot | null) => void;
  consumeCommittedBuddyAction: (current: PrototypeSnapshot | null) => void;
  managementDraftSignal: Readonly<Ref<string>>;
  managementDraftIntent: Readonly<Ref<{
    kind: 'none' | 'general' | 'buddy_create' | 'buddy_rename';
    dirty: boolean;
  }>>;
  managementFormDirty: Readonly<Ref<boolean>>;
  panelDirty: Readonly<Ref<boolean>>;
  recordManagementSignalBaseline: () => void;
  clearBuddyFormDrafts: () => void;
  managementSync: Readonly<Ref<{
    version: number;
    dirty: boolean;
    kind: import('../../core/types').ManagementDraftKind;
    synced: boolean;
  }>>;
  createManagementDraftSync: () => import('../../core/managementDraftSync').ManagementDraftSync;
  /** 取消旧管理同步队列并按当前伙伴作用域重建（撤权清场与重读共用）。 */
  rebuildManagementDraftSync: () => void;
  runBuddyAction: (
    operation: 'create_buddy' | 'switch_buddy' | 'rename_buddy',
    targetId: string | null,
    previousProfileRevision: number | null,
    expectedKind: 'buddy_create' | 'buddy_rename' | null,
    build: (context: BuddyExpectation, managementDraftVersion: number) => DispatchCommand,
    onConsumed?: (() => void) | null,
  ) => Promise<boolean>;
  openBuddyCreate: () => void;
  cancelBuddyCreate: () => void;
  submitBuddyCreate: () => Promise<boolean>;
  openBuddyRename: () => void;
  cancelBuddyRename: () => void;
  submitBuddyRename: () => Promise<boolean>;
  switchToBuddy: (id: string) => Promise<void>;

  /** ---- 模型配置层（useModelConfig） ---- */
  modelForm: ModelFormState;
  modelSettings: Readonly<Ref<ModelSettingsView | null>>;
  presets: Readonly<Ref<PresetView[]>>;
  activePreset: Readonly<Ref<string>>;
  /** 只读预设目录：类型、Key 状态、高级参数说明与伙伴绑定。 */
  presetCatalog: Readonly<Ref<import('../../core/presetCatalog').PresetCatalog>>;
  /** 本次进程观察到的其他伙伴绑定（活动伙伴始终以宿主快照为准）。 */
  presetBindingObservations: Readonly<
    Ref<import('../../core/presetCatalog').PresetBindingObservation>
  >;
  observePresetBindings: (current: PrototypeSnapshot | null) => void;
  clearPresetBindings: () => void;
  modelPanelDirty: Readonly<Ref<boolean>>;
  modelChangeHint: Readonly<Ref<string | null>>;
  modelApplyNotice: Ref<string | null>;
  syncModelForm: (force: boolean) => void;
  consumeCommittedModelApply: (current: PrototypeSnapshot | null) => void;
  /** 撤权清场时丢弃未结算的模型保存意图。 */
  resetModelCommitIntent: () => void;
  applyModelSettings: () => Promise<void>;
  selectPreset: (preset: PresetView) => Promise<void>;
  onModelIdentityInput: () => void;
  onTransmissionChange: () => void;
  noteModelInteraction: () => void;
  resetModelForm: () => void;

  /** ---- 记忆面板层（useMemoryPanel） ---- */
  memoryQuery: Ref<string>;
  rememberDraft: Ref<string>;
  memoryDraft: Ref<string>;
  memoryEdit: Ref<MemoryEditState | null>;
  memoryNotice: Ref<string | null>;
  memoryError: Ref<string | null>;
  deleteArm: Ref<MemoryDeleteArm | null>;
  pendingMemoryEditSwitch: Ref<MemoryView | null>;
  memoryPanelDirty: Readonly<Ref<boolean>>;
  memoryEditStale: Readonly<Ref<boolean>>;
  memoryEditMissingTarget: Readonly<Ref<boolean>>;
  resetPanelMemoryState: () => void;
  searchMemories: () => Promise<void>;
  refreshMemories: () => Promise<void>;
  rememberMemory: () => Promise<void>;
  beginEditMemory: (memory: MemoryView) => void;
  confirmMemoryEditSwitch: () => void;
  cancelMemoryEditSwitch: () => void;
  cancelMemoryEdit: () => void;
  saveMemory: () => Promise<void>;
  requestDeleteMemory: (memory: MemoryView) => void;
  cancelDeleteMemory: () => void;
  confirmDeleteMemory: (memory: MemoryView) => Promise<void>;
  noteManagementInteraction: () => void;
  isManagementInteractionCurrent: (
    interaction: number,
    panel: 'presets' | 'memory' | 'diagnostics',
    scopeGeneration?: number,
  ) => boolean;

  /** ---- 导航层（useNavigation） ---- */
  activePage: Ref<PageId>;
  activePanel: Ref<'presets' | 'memory' | 'diagnostics' | null>;
  panelBusy: Ref<boolean>;
  panelNotice: Ref<string | null>;
  pageNavigating: Ref<boolean>;
  pendingPanelLeave: Ref<PanelTarget | null>;
  pendingLeavePage: Ref<PageId | null>;
  pendingLeaveLabel: Ref<string | null>;
  pendingLeaveDescription: Readonly<Ref<string>>;
  panelActionsAllowed: Readonly<Ref<boolean>>;
  pageNavBlockReason: (page: PageId) => string | null;
  requestPage: (page: PageId) => void;
  cancelPanelLeave: () => void;
  confirmPanelLeave: () => void;
  performPanelAction: (target: PanelTarget) => Promise<boolean>;

  /** ---- 会话与全局动作层（useSessionChat） ---- */
  archiveArmed: Ref<boolean>;
  revokeArmed: Ref<boolean>;
  closeDialogBuddyId: Ref<string | null>;
  interactionLocked: Readonly<Ref<boolean>>;
  sendIsolationAllowed: Readonly<Ref<boolean>>;
  sendBlockade: Readonly<Ref<string | null>>;
  archiveBlockReason: Readonly<Ref<string | null>>;
  newSessionBlockReason: Readonly<Ref<string | null>>;
  switchSessionBlockReason: Readonly<Ref<string | null>>;
  /** 管理操作共同前置（连接、授权、未知锁、忙碌）。MainView 计算并回填。 */
  canMutate: Readonly<Ref<boolean>>;
  /** 发送共同前置（可组合 + 伙伴上下文 + 状态允许 + 草稿非空）。MainView 计算并回填。 */
  canSend: Readonly<Ref<boolean>>;
  canRequestRevoke: Readonly<Ref<boolean>>;
  managementExitConfirmation: Readonly<Ref<ManagementExitView | null>>;
  requestRevoke: () => void;
  confirmRevoke: () => Promise<void>;
  requestQuit: () => Promise<void>;
  requestClose: () => Promise<void>;
  resolveClose: (discard: boolean) => Promise<void>;
  resolveManagementExit: (discard: boolean) => Promise<void>;
  send: () => Promise<void>;
  startNewSession: () => Promise<void>;
  switchToSession: (id: string) => Promise<void>;
  requestArchiveSession: () => void;
  confirmArchiveSession: () => Promise<void>;

  /** ---- MainView 提供的编排回调（组装后回填） ---- */
  applyResponse: (
    response: SnapshotResponse,
    operation: Operation,
    capturedSessionId?: string | null,
    capturedBuddyId?: string,
  ) => SnapshotUpdate;
  resetSensitiveForRevoke: () => void;
  discardPanelDrafts: () => void;
  focusComposer: () => void;
  scrollToBottom: () => void;
  /** 诊断日志台吸附状态（useDiagnosticsFeed）。 */
  diagnosticsFeedFollow: Readonly<Ref<DiagnosticsFeedFollow>>;
  /** 诊断页组件句柄（吸附滚动定位用）；MainView 持有并回填。 */
  diagnosticsPageEl: Ref<{ feedEl: HTMLElement | null } | null>;
}

/** 创建一份空白内核；字段由 MainView 与各组合式函数在 setup 内回填。 */
export function createMainViewLink(): MainViewLink {
  return {} as MainViewLink;
}
