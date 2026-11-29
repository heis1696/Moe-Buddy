<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  BuddyDraftDiscardWatermarks,
  BuddySessionDrafts,
  buddyExpectationOf,
} from '../core/buddy';
import { chatStatusAllowsSend } from '../core/chatStatus';
import { resolveComposerKey } from '../core/composer';
import {
  closeDialogBody,
  closeDialogConfirmLabel,
  closeDialogTitle,
  managementExitBody,
  managementExitConfirmLabel,
} from '../core/exitCopy';
import { consumeManagementDiscardReceipt } from '../core/managementDraftSync';
import {
  describeHostFailure,
  describeThrownFailure,
  formatSafeError,
  isSideEffectOperation,
  PrototypeBoundaryError,
} from '../core/failure';
import { releaseListeners, type Unlisten } from '../core/listeners';
import { modelFormFromSettings } from '../core/modelConfig';
import { PanelSwitchGuard } from '../core/panelGuard';
import { refreshDiagnosticsCommand } from '../core/protocol';
import {
  defaultThemeForBuddy,
  themeCssVars,
  type BuddyTheme,
  type ThemeProposalPayload,
} from '../core/theme';
import {
  displayBuddies,
  displayDiagnostics,
  displayExternalTransmissionAllowed,
  displayMessages,
  displayNotice,
  displayPersistenceEnabled,
  displaySessionCatalog,
  displaySessions,
  failureText,
  persistenceHint,
  statusText,
} from '../core/projection';
import { CommandUnconfirmedLock } from '../core/refresh';
import { RevisionOrderedSnapshots, type SnapshotUpdate } from '../core/snapshot';
import { sessionCatalogOf, sessionExpectation } from '../core/session';
import { clearedSensitiveDrafts } from '../core/sensitiveState';
import type {
  ChatMessage,
  DiagnosticView,
  SessionView,
  SnapshotResponse,
} from '../core/types';
import {
  dispatchPrototype,
  invokeWindowCommand,
  listenBubbleOpeningEvents,
  listenFrameEvents,
  listenMainNavigateEvents,
  listenSnapshotEvents,
  requestSnapshot,
} from '../platform/tauri';
import { createMainViewLink } from './composables/kernel';
import { useSnapshot } from './composables/useSnapshot';
import { useCommandLock } from './composables/useCommandLock';
import { useDrafts } from './composables/useDrafts';
import { useBuddyRegistry } from './composables/useBuddyRegistry';
import { useModelConfig } from './composables/useModelConfig';
import { useConnections } from './composables/useConnections';
import { useChatUsage } from './composables/useChatUsage';
import { useMemoryPanel } from './composables/useMemoryPanel';
import { useNavigation } from './composables/useNavigation';
import { useSessionChat } from './composables/useSessionChat';
import { useDiagnosticsFeed } from './composables/useDiagnosticsFeed';
import type { PaletteCommand } from './shell/CommandPalette.vue';
import CommandPalette from './shell/CommandPalette.vue';
import AppShell from './shell/AppShell.vue';
import CompanionRail from './shell/CompanionRail.vue';
import ContextSidebar from './shell/ContextSidebar.vue';
import TopBar from './shell/TopBar.vue';
import ChatPage from './pages/ChatPage.vue';
import AppearancePage from './pages/AppearancePage.vue';
import MemoryPage from './pages/MemoryPage.vue';
import MotionPage from './pages/MotionPage.vue';
import AbilityPage from './pages/AbilityPage.vue';
import ProfilePage from './pages/ProfilePage.vue';
import LibraryPage from './pages/LibraryPage.vue';
import SettingsPresetsPage from './pages/SettingsPresetsPage.vue';
import SettingsGeneralPage from './pages/SettingsGeneralPage.vue';
import SettingsPrivacyPage from './pages/SettingsPrivacyPage.vue';
import SettingsHotkeysPage from './pages/SettingsHotkeysPage.vue';
import StudioPage from './pages/StudioPage.vue';
import DiagnosticsPage from './pages/DiagnosticsPage.vue';
import BaseButton from './base/BaseButton.vue';
import BaseDialog from './base/BaseDialog.vue';
import BaseField from './base/BaseField.vue';
import {
  PAGE_SCOPE,
  PAGES,
  SCOPE_DEFAULT_PAGE,
  type PageId,
  type ScopeId,
} from './pages/registry';
import './main-view.css';

/**
 * 主窗编排层：快照应用、作用域清场与初始化留在这里；草稿、伙伴注册表、
 * 模型配置、记忆面板、导航与会话动作分属 src/app/composables/ 下的组合式
 * 函数，经共享内核（link）协作。全部语义与拆分前一致。
 */
const link = createMainViewLink();
Object.assign(link, {
  disposed: false,
  buddyTarget: buddyExpectationOf(null),
  buddyScopeGeneration: 0,
  draftTarget: { expectedSessionId: null, expectedSessionsRevision: 0 },
  draftEditGeneration: 0,
  modelInteractionGeneration: 0,
  managementInteractionGeneration: 0,
  lastManagementDraftSignal: null,
  unconfirmedOperation: null,
  snapshots: new RevisionOrderedSnapshots(),
  commandLock: new CommandUnconfirmedLock(),
  buddyDrafts: new BuddySessionDrafts(),
  buddyDiscardWatermarks: new BuddyDraftDiscardWatermarks(),
  panelGuard: new PanelSwitchGuard(),
  unlisteners: [] as Unlisten[],
});

useSnapshot(link);
useCommandLock(link);
useDrafts(link);
useBuddyRegistry(link);
useModelConfig(link);
useConnections(link);
useChatUsage(link);
useMemoryPanel(link);
useNavigation(link);
useSessionChat(link);

const {
  snapshot,
  connectionState,
  fatalMessage,
  lastError,
  paused,
  revoked,
  activeBuddy,
  activeBuddyPersona,
  activeSessionId,
  activeSessionArchived,
  sessionCatalogAvailable,
  hasActiveBuddyContext,
  sessionStatusUnknown,
  closeConfirmation,
  setError,
  clearError,
  busy,
  commandUnconfirmed,
  draft,
  composing,
  buddyForm,
  buddyCreateOpen,
  buddyRenameOpen,
  buddyRenameLabel,
  buddyNotice,
  buddyError,
  modelForm,
  modelSettings,
  presets,
  activePreset,
  modelChangeHint,
  modelApplyNotice,
  modelPanelDirty,
  connectionForm,
  connectionEditorOpen,
  connectionError,
  connectionDeleteArm,
  connections,
  connectionTest,
  connectionTestPending,
  hasConnectionDraft,
  usageForm,
  usageEditorMode,
  usageNotice,
  usageError,
  usagePasteOpen,
  usagePasteText,
  usagePasteError,
  usageCopyOpen,
  usageCopyText,
  usageCopyState,
  usageBound,
  usagePanelDirty,
  boundUsageSummary,
  usageConnection,
  usageFormTest,
  usagePreviousTest,
  boundUsageTest,
  memoryQuery,
  rememberDraft,
  memoryDraft,
  memoryEdit,
  memoryNotice,
  memoryError,
  deleteArm,
  pendingMemoryEditSwitch,
  memoryEditStale,
  memoryEditMissingTarget,
  activePage,
  activePanel,
  panelBusy,
  panelNotice,
  pendingPanelLeave,
  pendingLeaveDescription,
  archiveArmed,
  revokeArmed,
  closeDialogBuddyId,
  interactionLocked,
  managementExitConfirmation,
  canRequestRevoke,
  sendBlockade,
  archiveBlockReason,
  newSessionBlockReason,
  switchSessionBlockReason,
  panelActionsAllowed,
  sendIsolationAllowed,
  createBuddyBlockReason,
  buddyActionBlockReason,
  pageNavBlockReason,
  requestPage,
  cancelPanelLeave,
  confirmPanelLeave,
  requestRevoke,
  confirmRevoke,
  requestQuit,
  requestClose,
  resolveClose,
  resolveManagementExit,
  send,
  startNewSession,
  switchToSession,
  requestArchiveSession,
  confirmArchiveSession,
  onDraftInput,
  onCompositionStart,
  onCompositionEnd,
  beginEditMemory,
  cancelMemoryEdit,
  saveMemory,
  confirmMemoryEditSwitch,
  cancelMemoryEditSwitch,
  confirmDeleteMemory,
  requestDeleteMemory,
  cancelDeleteMemory,
  rememberMemory,
  refreshMemories,
  searchMemories,
  noteManagementInteraction,
  applyModelSettings,
  selectPreset,
  onModelIdentityInput,
  onTransmissionChange,
  noteModelInteraction,
  resetModelForm,
  openBuddyCreate,
  cancelBuddyCreate,
  submitBuddyCreate,
  openBuddyRename,
  cancelBuddyRename,
  submitBuddyRename,
  switchToBuddy,
  consumeChatDraftDiscard,
  adoptSessionScope,
  reconcileDraft,
  adoptBuddyScope,
  consumeCommittedBuddyAction,
  consumeCommittedModelApply,
  syncModelForm,
  discardConnectionDrafts,
  openConnectionCreate,
  openConnectionEdit,
  cancelConnectionEdit,
  saveConnection,
  requestDeleteConnection,
  cancelDeleteConnection,
  confirmDeleteConnection,
  testSavedConnection,
  resetUsageDrafts,
  resetUsageForm,
  setUsageEditorMode,
  selectUsageConnection,
  reselectUsageConnection,
  onUsageModelInput,
  toggleUsageTransmission,
  noteUsageInteraction,
  applyChatUsage,
  openUsagePaste,
  cancelUsagePaste,
  loadUsagePaste,
  openUsageCopy,
  cancelUsageCopy,
  copyUsageText,
  testUsageForm,
  testBoundUsage,
  managementDraftSignal,
  managementDraftIntent,
  recordManagementSignalBaseline,
  clearBuddyFormDrafts,
  rebuildManagementDraftSync,
  resetModelCommitIntent,
  resetPanelMemoryState,
  markCommandUnknown,
  syncCommandUnconfirmed,
  latchRevocation,
  revocationLatched,
  clearErrorIfCurrent,
  detachListeners,
  resetForReload,
  handleSnapshotEvent,
  handleFrameEvent,
  refreshPausedFromHost,
} = link;

/** 六页与诊断页组件句柄：编排层经它们聚焦输入框、滚动消息与定位日志台。 */
const chatPageRef = ref<InstanceType<typeof ChatPage> | null>(null);
const diagnosticsPageRef = ref<InstanceType<typeof DiagnosticsPage> | null>(null);

let initializing = false;
let receivedSuccessfulSnapshot = false;

/** ---- 模板投影 ---- */
const messages = computed<ChatMessage[]>(() => displayMessages(snapshot.value));
const sessions = computed<SessionView[]>(() => displaySessions(snapshot.value));
const activeSession = computed<SessionView | null>(() => {
  const catalog = displaySessionCatalog(snapshot.value);
  if (catalog === null || catalog.activeSessionId === null) return null;
  return catalog.sessions.find((session) => session.id === catalog.activeSessionId) ?? null;
});
const closeIntent = computed(() => snapshot.value?.closeIntent ?? null);
const buddiesView = computed(() => displayBuddies(snapshot.value));
const sessionDirectoryRevision = computed(() =>
  sessionCatalogAvailable.value ? link.sessionsRevision.value : null,
);
const diagnostics = computed<DiagnosticView[]>(() => displayDiagnostics(snapshot.value));
const externalTransmissionAllowed = computed(() =>
  displayExternalTransmissionAllowed(snapshot.value),
);
const persistenceEnabled = computed(() => displayPersistenceEnabled(snapshot.value));
const hostNotice = computed(() => displayNotice(snapshot.value));
const persistenceNotice = computed(() => persistenceHint(snapshot.value));
const chatFailure = computed(() => failureText(snapshot.value?.chat.failure));
const chatStatus = computed(() => snapshot.value?.chat.status.trim().toLowerCase() ?? '');
const sendAllowed = computed(() => chatStatusAllowsSend(chatStatus.value));
const statusLabel = computed(() => (revoked.value ? '已撤回授权' : statusText(chatStatus.value)));

const canCompose = computed(
  () =>
    connectionState.value === 'ready' &&
    snapshot.value !== null &&
    !revoked.value &&
    !activeSessionArchived.value &&
    !interactionLocked.value,
);
const canSend = computed(
  () =>
    canCompose.value &&
    hasActiveBuddyContext.value &&
    !commandUnconfirmed.value &&
    !sessionStatusUnknown.value &&
    sendAllowed.value &&
    draft.value.trim().length > 0,
);
link.canSend = canSend;
const canMutate = computed(
  () =>
    connectionState.value === 'ready' &&
    snapshot.value !== null &&
    !revoked.value &&
    !interactionLocked.value &&
    !commandUnconfirmed.value &&
    !panelBusy.value,
);
link.canMutate = canMutate;

/**
 * 素材命令在发起时捕获当前完整 B context；这里只做只读投影。
 * 必须读响应式的 snapshot ref：link.snapshots.current 是普通类 getter，
 * computed 依赖不到它，会把启动时的初始 context 永久冻结在首帧。
 */
const materialContext = computed(() => buddyExpectationOf(snapshot.value));
const materialBlockReason = computed<string | null>(() => {
  if (connectionState.value !== 'ready' || snapshot.value === null) return '尚未连接桌面应用。';
  if (revoked.value) return '授权已撤回，没有可用的伙伴上下文。';
  if (!hasActiveBuddyContext.value) return '需要当前伙伴上下文后才能选择素材。';
  if (closeConfirmation.value || managementExitConfirmation.value !== null) {
    return '关闭/退出确认处理中，暂不能变更素材。';
  }
  if (revokeArmed.value) return '撤回授权确认处理中，暂不能变更素材。';
  return null;
});

const activeScope = computed<ScopeId>(() => PAGE_SCOPE[activePage.value]);
const pageTitle = computed(() => PAGES[activePage.value].name);
const pageCrumb = computed(() => {
  if (activeScope.value === 'pet') return activeBuddy.value?.label ?? '';
  if (activeScope.value === 'library' || activeScope.value === 'settings') {
    return { library: '资源库', settings: '设置' }[activeScope.value];
  }
  return '';
});

/** ---- v2 外壳：深浅色与侧栏折叠（应用级前端偏好，运行时生效） ---- */
type ThemePreference = 'system' | 'light' | 'dark';
const themePreference = ref<ThemePreference>('system');
const systemPrefersDark = ref(false);
const themeDark = computed(
  () =>
    themePreference.value === 'dark' ||
    (themePreference.value === 'system' && systemPrefersDark.value),
);
watch(
  themeDark,
  (dark) => {
    // 深浅色挂 html；默认跟随系统，切换只改前端呈现状态，不新增持久化。
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  },
  { immediate: true },
);
function setThemePreference(preference: ThemePreference): void {
  themePreference.value = preference;
}
function toggleTheme(): void {
  themePreference.value = themeDark.value ? 'light' : 'dark';
}

const sidebarManuallyCollapsed = ref(false);
const narrowViewport = ref(false);
const sidebarCollapsed = computed(() => sidebarManuallyCollapsed.value || narrowViewport.value);
function toggleSidebar(): void {
  sidebarManuallyCollapsed.value = !sidebarManuallyCollapsed.value;
}

/** ---- 伙伴主题（V2-4）：`.themed` 容器跟随当前伙伴，会话级、不落盘 ---- */
/** 按伙伴 ID 隔离的会话级主题；撤权与伙伴作用域清场一致，这里一并清空。 */
const buddyThemes = ref(new Map<string, BuddyTheme>());
const activeBuddyTheme = computed<BuddyTheme | null>(() => {
  const buddy = activeBuddy.value;
  if (buddy === null) return null;
  return buddyThemes.value.get(buddy.id) ?? defaultThemeForBuddy(buddy.id, buddy.label);
});
/** 只把 --h/--cm 注入主窗根节点；其他窗口与全局 :root 不被触碰。 */
const themeVars = computed(() => (activeBuddyTheme.value === null ? {} : themeCssVars(activeBuddyTheme.value)));
const themeBlockReason = computed<string | null>(() => {
  if (connectionState.value !== 'ready' || snapshot.value === null) return '尚未连接桌面应用。';
  if (revoked.value) return '授权已撤回，主题编辑不可用。';
  if (activeBuddy.value === null) return '需要当前伙伴后才能调整主题。';
  return null;
});
/** 伙伴提议仅组件形态：生产恒为 null，依赖模型受控输出属后续阶段。 */
const themeProposal = ref<ThemeProposalPayload | null>(null);
function applyBuddyTheme(theme: BuddyTheme): void {
  if (themeBlockReason.value !== null) return;
  const buddy = activeBuddy.value;
  if (buddy === null) return;
  const next = new Map(buddyThemes.value);
  next.set(buddy.id, theme);
  buddyThemes.value = next;
}

/** ---- 命令面板（Ctrl K，纯前端；导航仍走既有 Hide/Open 回执流程） ---- */
const paletteOpen = ref(false);
const paletteCommands = computed<PaletteCommand[]>(() => {
  const commands: PaletteCommand[] = [];
  for (const id of Object.keys(PAGES) as PageId[]) {
    commands.push({
      id: `page:${id}`,
      group: scopeLabelOf(PAGE_SCOPE[id]),
      label: PAGES[id].name,
    });
  }
  for (const buddy of displayBuddies(snapshot.value)) {
    commands.push({ id: `buddy:${buddy.id}`, group: '切换伙伴', label: buddy.label });
  }
  commands.push({ id: 'action:create-buddy', group: '操作', label: '新建伙伴' });
  commands.push({ id: 'action:toggle-theme', group: '操作', label: '切换深浅色' });
  return commands;
});

function scopeLabelOf(scope: ScopeId): string {
  return {
    pet: `当前伙伴 · ${activeBuddy.value?.label ?? '待新建'}`,
    library: '资源库',
    settings: '设置',
    studio: '工作台',
    diag: '诊断',
  }[scope];
}

function runPaletteCommand(id: string): void {
  if (id.startsWith('page:')) {
    requestPage(id.slice(5) as PageId);
    return;
  }
  if (id.startsWith('buddy:')) {
    void switchToBuddy(id.slice(6));
    return;
  }
  if (id === 'action:create-buddy') {
    openBuddyCreate();
    return;
  }
  if (id === 'action:toggle-theme') toggleTheme();
}

function onGlobalKeydown(event: KeyboardEvent): void {
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && key === 'k') {
    event.preventDefault();
    paletteOpen.value = true;
  } else if ((event.ctrlKey || event.metaKey) && key === 'b') {
    event.preventDefault();
    toggleSidebar();
  } else if (event.key === 'Escape' && paletteOpen.value) {
    paletteOpen.value = false;
  }
}

/** ---- 左轨与伙伴动作 ---- */
async function submitBuddyCreateThenProfile(): Promise<void> {
  const ok = await submitBuddyCreate();
  if (ok) requestPage('profile');
}

/**
 * 左轨头像：点击其他伙伴照常切换；点击当前伙伴且不在伙伴作用域时返回
 * 伙伴作用域（与 v2 预览 pickPet 一致的纯呈现页导航，不发业务命令）。
 */
function onRailSwitchBuddy(id: string): void {
  if (id === activeBuddy.value?.id && activeScope.value !== 'pet') {
    requestPage('chat');
    return;
  }
  void switchToBuddy(id);
}

function onRailOpenScope(scope: ScopeId): void {
  if (scope === 'pet') return;
  requestPage(SCOPE_DEFAULT_PAGE[scope]);
}

/** ---- 窗口命令 ---- */
async function refreshDiagnostics(): Promise<void> {
  if (!panelActionsAllowed.value || panelBusy.value) return;
  const capturedBuddy = buddyExpectationOf(link.snapshots.current);
  const scopeGeneration = link.buddyScopeGeneration;
  panelBusy.value = true;
  panelNotice.value = null;
  clearError();
  try {
    const update = applyResponse(
      await dispatchPrototype(refreshDiagnosticsCommand(), capturedBuddy),
      'diagnostics_refresh',
      null,
      capturedBuddy.expectedBuddyId,
    );
    if (
      !link.disposed &&
      !revoked.value &&
      link.buddyScopeGeneration === scopeGeneration &&
      activePanel.value === 'diagnostics' &&
      update.kind === 'success'
    ) {
      panelNotice.value = '诊断列表已刷新。';
    }
  } catch (error) {
    if (
      !link.disposed &&
      !revoked.value &&
      link.buddyScopeGeneration === scopeGeneration &&
      activePanel.value === 'diagnostics'
    ) {
      setError(describeThrownFailure('diagnostics_refresh', error), null);
    }
  } finally {
    if (!link.disposed) panelBusy.value = false;
  }
}

async function togglePetPause(): Promise<void> {
  try {
    await invokeWindowCommand('toggle_pause');
    await refreshPausedFromHost();
  } catch (error) {
    if (!link.disposed) setError(describeThrownFailure('window', error), null);
  }
}

/** “显示宠物”必须真正恢复 pet 窗口，不借隐藏聊天冒充。 */
async function showPet(): Promise<void> {
  try {
    await invokeWindowCommand('show_pet');
  } catch (error) {
    if (!link.disposed) setError(describeThrownFailure('window', error), null);
  }
}

/** 隐藏聊天是独立且语义明确的窗口操作，与显示宠物互不替代。 */
async function hideChat(): Promise<void> {
  // 发起时即捕获完整伙伴上下文；宿主排队期间的选择变化不得改写本次命令。
  const capturedBuddy = buddyExpectationOf(link.snapshots.current);
  try {
    await invokeWindowCommand('hide_chat', capturedBuddy);
  } catch (error) {
    if (!link.disposed) setError(describeThrownFailure('window', error), null);
  }
}

/** ---- 聊天输入 ---- */
function handleKeydown(event: KeyboardEvent): void {
  const action = resolveComposerKey({
    key: event.key,
    shiftKey: event.shiftKey,
    composing: composing.value,
    eventComposing: event.isComposing,
    keyCode: event.keyCode,
    canSend: canSend.value,
  });
  if (action === 'send') {
    event.preventDefault();
    void send();
  }
}

/** 消息滚动与输入框聚焦都在聊天页组件内；编排层经组件句柄触发同一行为。 */
function scrollToBottom(): void {
  void nextTick(() => chatPageRef.value?.scrollToBottom());
}

function focusComposer(): void {
  void nextTick(() => chatPageRef.value?.focusComposer());
}
link.focusComposer = focusComposer;
link.scrollToBottom = scrollToBottom;

/** ---- 撤权与管理稿清场 ---- */
/** 显式丢弃管理草稿时同时清空创建/改名表单，不让受保护文本残留。 */
function discardManagedDrafts(): void {
  discardPanelDrafts();
  clearBuddyFormDrafts();
  recordManagementSignalBaseline();
}

function discardPanelDrafts(): void {
  link.managementInteractionGeneration += 1;
  link.modelInteractionGeneration += 1;
  const cleared = clearedSensitiveDrafts();
  modelForm.apiKeyInput = cleared.apiKeyInput;
  modelForm.clearApiKey = cleared.clearApiKey;
  Object.assign(modelForm, modelFormFromSettings(modelSettings.value, activeBuddyPersona.value));
  // 连接编辑器的密码框与用途草稿同属面板：一并丢弃，不把 Key 输入或用途带到别处。
  discardConnectionDrafts();
  resetUsageDrafts();
  memoryEdit.value = cleared.memoryEdit;
  memoryDraft.value = '';
  rememberDraft.value = cleared.rememberDraft;
  memoryQuery.value = cleared.searchQuery;
  memoryNotice.value = null;
  memoryError.value = null;
  deleteArm.value = null;
  modelApplyNotice.value = null;
}

function resetSensitiveForRevoke(): void {
  // 撤权事实先于清理锁存到独立标记：后续重读会清空快照缓存，但不能清除这道栅栏。
  latchRevocation(link.buddyTarget.expectedBuddyId);
  activePanel.value = null;
  activePage.value = 'chat';
  pendingPanelLeave.value = null;
  link.pendingLeavePage.value = null;
  link.pendingLeaveLabel.value = null;
  link.panelGuard.cancel();
  panelNotice.value = null;
  resetPanelMemoryState();
  discardPanelDrafts();
  syncModelForm(true);
  // 撤权后伙伴注册表、全部伙伴的会话草稿与丢弃水位都不得继续留在客户端缓存。
  link.buddyDrafts.clear();
  link.buddyDiscardWatermarks.clear();
  // 伙伴主题按伙伴作用域隔离；撤权清场后不再保留任何伙伴的会话级主题。
  buddyThemes.value = new Map();
  link.buddyScopeGeneration += 1;
  const revokedBuddyId = link.buddyTarget.expectedBuddyId;
  link.buddyTarget = buddyExpectationOf(null);
  link.commandLock.migrateGlobalUnknown(revokedBuddyId, link.buddyTarget.expectedBuddyId);
  rebuildManagementDraftSync();
  // 未知锁按伙伴作用域保留：撤权会清展示缓存，但不把未确认的外部副作用当成已收口。
  syncCommandUnconfirmed();
  clearBuddyFormDrafts();
  buddyNotice.value = null;
  closeDialogBuddyId.value = null;
  archiveArmed.value = false;
  link.draftTarget = { expectedSessionId: null, expectedSessionsRevision: 0 };
  link.draftEditGeneration += 1;
  resetModelCommitIntent();
  draft.value = '';
  link.draftSync.cancel();
  recordManagementSignalBaseline();
}

/** 关闭确认出现时绑定当前伙伴；确认框消失后清除绑定。 */
function syncCloseDialogScope(): void {
  if (snapshot.value?.closeConfirmation !== true) {
    closeDialogBuddyId.value = null;
    return;
  }
  if (closeDialogBuddyId.value === null) {
    closeDialogBuddyId.value = link.buddyTarget.expectedBuddyId;
  }
}

/** ---- 快照应用（编排在 MainView，动作分属各组合式函数） ---- */
function applyResponse(
  response: SnapshotResponse,
  operation: Parameters<typeof link.applyResponse>[1],
  capturedSessionId: string | null = null,
  capturedBuddyId: string = link.buddyTarget.expectedBuddyId,
  // 自动通知只同步状态；显式重读与命令回执才拥有错误收口权。
  source: 'command' | 'refresh' | 'notification' = 'command',
): SnapshotUpdate {
  if (link.disposed) return { kind: 'none' };
  // 撤权是单调的：已撤权的展示不能被迟到、未撤权的业务回包复活。
  // 锁存独立于快照缓存：重读清空 snapshots 后栅栏仍然生效；在写入排序
  // 存储前拒绝，避免旧非撤权快照占据更高展示修订。
  if (revocationLatched() && response.snapshot !== null && response.snapshot.revoked !== true) {
    return { kind: 'none' };
  }
  // 伙伴作用域切换前的快照用于把旧伙伴草稿留在它自己的槽位。
  const previousSnapshot = link.snapshots.current;
  const update = link.snapshots.applyResponse(response);
  if (update.kind === 'none') {
    // 事件或较新的重读可能已应用同一回执；这里仍按同一证据收口，避免回复
    // 先到/丢失后重读两个入口不一致。
    consumeCommittedModelApply(link.snapshots.current);
    consumeCommittedBuddyAction(link.snapshots.current);
    return update;
  }

  // 管理编辑丢弃回执必须属于当前同步实例绑定的**完整作用域**；旧伙伴或同一
  // 伙伴的旧选择修订回执都不清当前编辑。响应缺少注册表时使用空哨兵。
  consumeManagementDiscardReceipt(
    response.snapshot,
    link.managementDraftSync,
    discardManagedDrafts,
    buddyExpectationOf(response.snapshot),
  );

  if (update.kind === 'success') {
    const wasInitialized = receivedSuccessfulSnapshot;
    snapshot.value = link.snapshots.current;
    receivedSuccessfulSnapshot = true;
    // 必须先按同一 buddyCommit 消费本次提交证据，再采纳作用域：事件先到时
    // adoptBuddyScope 不能先把提交后新增的表单正文清掉。
    consumeCommittedBuddyAction(snapshot.value);
    // 宿主注册表是伙伴身份与选择的唯一权威；切换时隔离全部伙伴作用域缓存。
    adoptBuddyScope(previousSnapshot);
    syncCloseDialogScope();
    if (!wasInitialized && snapshot.value !== null) {
      link.managementDraftSync.adopt(snapshot.value.managementDraft, link.buddyTarget);
    }
    // 未知按 (伙伴, 会话) 隔离；旧伙伴/旧会话的未知仍保留在锁中。
    link.commandLock.enterScope(
      link.buddyTarget.expectedBuddyId,
      sessionCatalogOf(snapshot.value)?.activeSessionId ?? null,
    );
    consumeCommittedModelApply(snapshot.value);
    if (isSideEffectOperation(operation) && link.unconfirmedOperation === operation) {
      link.commandLock.confirmScoped(operation, capturedBuddyId, capturedSessionId);
      link.unconfirmedOperation = null;
    }
    syncCommandUnconfirmed();
    // 通知只推进状态：旧命令错误保持原样，等命令回执或显式重读收口。
    if (source !== 'notification' && update.snapshot !== null) {
      clearErrorIfCurrent(update.snapshot.revision);
    }
    if (connectionState.value !== 'ready') {
      connectionState.value = 'ready';
      fatalMessage.value = '';
    }
    consumeChatDraftDiscard(snapshot.value);
    adoptSessionScope();
    reconcileDraft();
    // 撤权是单调的：即使响应快照因排序未覆盖当前展示，也立即清空敏感缓存。
    // 首个权威快照强制建立表单基线：未配置模型的伙伴也要显示自己已绑定的人设。
    if (snapshot.value?.revoked === true || update.snapshot.revoked === true) {
      resetSensitiveForRevoke();
    } else {
      syncModelForm(!wasInitialized);
    }
    return update;
  }

  if (update.stale) {
    consumeCommittedModelApply(link.snapshots.current);
    consumeCommittedBuddyAction(link.snapshots.current);
    return update;
  }
  snapshot.value = link.snapshots.current;
  consumeCommittedBuddyAction(snapshot.value);
  adoptBuddyScope(previousSnapshot);
  syncCloseDialogScope();
  link.commandLock.enterScope(
    link.buddyTarget.expectedBuddyId,
    sessionCatalogOf(snapshot.value)?.activeSessionId ?? null,
  );
  consumeCommittedModelApply(snapshot.value);
  consumeChatDraftDiscard(snapshot.value);
  adoptSessionScope();
  // 明确未执行的失败不能成为之后某次成功回包清除更早 Unknown 的凭据。
  if (
    isSideEffectOperation(operation) &&
    link.unconfirmedOperation === operation &&
    update.error.disposition === 'not_executed'
  ) {
    link.unconfirmedOperation = null;
  }
  if (isSideEffectOperation(operation) && update.error.disposition === 'unknown') {
    // 撤权后原伙伴作用域已关闭；把未知保留在关闭后的作用域，绝不把撤权当成已收口。
    markCommandUnknown(
      operation,
      'business_unknown',
      operation === 'send' ? capturedSessionId : null,
      snapshot.value?.revoked === true ? link.buddyTarget.expectedBuddyId : capturedBuddyId,
    );
  } else {
    syncCommandUnconfirmed();
  }
  // 自动通知的重读失败不覆盖用户尚需看到的命令错误。
  if (source !== 'notification') {
    setError(
      describeHostFailure(operation, update.error),
      update.snapshot === null ? null : update.snapshot.revision,
    );
  }
  reconcileDraft();
  if (snapshot.value?.revoked === true) {
    resetSensitiveForRevoke();
  } else {
    syncModelForm(false);
  }
  return update;
}

link.applyResponse = applyResponse;
link.resetSensitiveForRevoke = resetSensitiveForRevoke;
link.discardPanelDrafts = discardPanelDrafts;

/** ---- 初始化与重读 ---- */
async function initialize(): Promise<void> {
  if (initializing || link.disposed) return;
  initializing = true;
  // 刷新未知状态期间保持现有锁；只有下面的屏障读取成功才解除。
  link.commandLock.beginRefresh();
  try {
    // 重连前必须先确认旧监听已释放；失败时不能伪装成已释放并叠加新监听。
    const releaseError = await detachListeners();
    if (link.disposed) return;
    if (releaseError !== null) {
      link.commandLock.finishRefresh(false, false);
      syncCommandUnconfirmed();
      connectionState.value = 'failed';
      fatalMessage.value = formatSafeError(releaseError);
      return;
    }

    link.snapshots.reset();
    resetForReload();
    revokeArmed.value = false;
    archiveArmed.value = false;
    receivedSuccessfulSnapshot = false;
    draft.value = '';
    composing.value = false;
    link.draftTarget = sessionExpectation(null);
    // 重读先回到“未知伙伴作用域”，由首个权威注册表快照重新采纳；旧伙伴的
    // 未知锁仍按各自作用域保留，普通重读不能解除它们。
    link.buddyTarget = buddyExpectationOf(null);
    link.buddyScopeGeneration += 1;
    rebuildManagementDraftSync();
    // 重读不清伙伴创建/改名表单：草稿与打开状态保留，读取失败也不丢稿；
    // 只有用户显式放弃或精确匹配的提交回执才清。
    buddyNotice.value = null;
    buddyError.value = null;
    closeDialogBuddyId.value = null;
    link.draftSync.cancel();
    link.draftSync = link.createDraftSync();
    recordManagementSignalBaseline();

    let unlistenSnapshot: Unlisten;
    try {
      unlistenSnapshot = await listenSnapshotEvents(handleSnapshotEvent);
    } catch {
      throw new PrototypeBoundaryError('snapshot_listen_failed', '无法监听桌面聊天状态');
    }
    if (link.disposed) {
      await releaseListeners([unlistenSnapshot]);
      return;
    }
    link.unlisteners.push(unlistenSnapshot);

    try {
      const unlistenFrame = await listenFrameEvents(handleFrameEvent);
      if (link.disposed) {
        await releaseListeners([unlistenFrame]);
        return;
      }
      link.unlisteners.push(unlistenFrame);
    } catch {
      // 主窗的暂停徽标是可选的窗口状态；暂停命令仍可调用，不影响聊天主链。
      paused.value = null;
    }

    // V2-2：宿主定向导航事件（show_main 触发）与气泡打开前的草稿 flush 通知。
    // 两者都是可选呈现链路：监听失败不影响聊天主链。
    try {
      const unlistenNavigate = await listenMainNavigateEvents((page) => {
        if (link.disposed || page === null) return;
        requestPage(page);
      });
      if (link.disposed) {
        await releaseListeners([unlistenNavigate]);
      } else {
        link.unlisteners.push(unlistenNavigate);
      }
    } catch {
      // show_main 导航入口不可用时，主窗仍可从托盘/浮窗 show_chat 打开。
    }
    try {
      const unlistenBubbleOpening = await listenBubbleOpeningEvents(() => {
        if (link.disposed || link.revoked.value) return;
        if (activePage.value !== 'chat') return;
        // 气泡打开前先 flush 主窗草稿：气泡读取的快照才携带最新权威正文。
        void link.flushLatestDraft(link.draft.value);
      });
      if (link.disposed) {
        await releaseListeners([unlistenBubbleOpening]);
      } else {
        link.unlisteners.push(unlistenBubbleOpening);
      }
    } catch {
      // flush 通知不可用时气泡以最近一次权威快照为准，冲突由宿主拒绝兜底。
    }

    const response = await requestSnapshot();
    if (link.disposed) return;
    applyResponse(response, 'load', null, link.buddyTarget.expectedBuddyId, 'refresh');
    if (response.error !== null) {
      link.commandLock.finishRefresh(false, false);
      syncCommandUnconfirmed();
      connectionState.value = 'failed';
      fatalMessage.value = describeHostFailure('load', response.error);
      return;
    }
    const current = link.snapshots.current;
    if (current === null) {
      link.commandLock.finishRefresh(false, false);
      syncCommandUnconfirmed();
      connectionState.value = 'failed';
      fatalMessage.value = '桌面应用未返回初始聊天状态。';
      return;
    }
    // 屏障读取还必须不旧于当前已应用的状态，避免旧缓存响应解除未知命令锁。
    const readIsCurrent =
      response.snapshot !== null && response.snapshot.revision >= current.revision;
    link.commandLock.finishRefresh(readIsCurrent, true);
    syncCommandUnconfirmed();
    connectionState.value = 'ready';
    fatalMessage.value = '';
    void refreshPausedFromHost();
  } catch (error) {
    if (link.disposed) return;
    link.commandLock.finishRefresh(false, false);
    syncCommandUnconfirmed();
    const message = describeThrownFailure('load', error);
    if (receivedSuccessfulSnapshot) {
      connectionState.value = 'ready';
      fatalMessage.value = '';
      setError(message, null);
    } else {
      connectionState.value = 'failed';
      fatalMessage.value = message;
    }
  } finally {
    initializing = false;
  }
}

/** ---- 诊断日志台吸附（状态机在 core/diagnosticsFeed） ---- */
const {
  diagnosticsFeedFollow,
  onDiagnosticsFeedScroll,
  onDiagnosticsFeedUserIntent,
  jumpToLatestDiagnostics,
} = useDiagnosticsFeed({
  diagnostics,
  activePanel,
  resolveFeedEl: () => diagnosticsPageRef.value?.feedEl ?? null,
});
link.diagnosticsFeedFollow = diagnosticsFeedFollow;

/** ---- 全局横幅：图标 + 说明 + 一个动作，颜色以外必须有文字 ---- */
const globalBanners = computed(() => {
  const items: Array<{
    id: string;
    tone: 'info' | 'warn' | 'danger';
    icon: string;
    role: 'status' | 'alert';
    text: string;
    actionLabel: string;
    action: () => void;
  }> = [];
  if (hostNotice.value) {
    items.push({
      id: 'host-notice', tone: 'info', icon: 'info', role: 'status',
      text: `应用提示：${hostNotice.value}`,
      actionLabel: '重新读取状态', action: () => void initialize(),
    });
  }
  if (persistenceNotice.value) {
    items.push({
      id: 'persistence', tone: 'warn', icon: 'info', role: 'status',
      text: persistenceNotice.value,
      actionLabel: '重新读取状态', action: () => void initialize(),
    });
  }
  if (lastError.value) {
    items.push({
      id: 'error', tone: 'danger', icon: 'info', role: 'alert',
      text: lastError.value,
      actionLabel: '关闭提示', action: clearError,
    });
  }
  if (commandUnconfirmed.value) {
    items.push({
      id: 'unknown', tone: 'danger', icon: 'shield', role: 'status',
      text: '桌面应用未确认最近一次操作的结果，发送、模型配置与记忆编辑已锁定；请重新读取状态后再操作。',
      actionLabel: '重新读取状态', action: () => void initialize(),
    });
  }
  return items;
});

/** ---- 生命周期 ---- */
watch(
  () => messages.value.length,
  () => scrollToBottom(),
);

watch(
  () => messages.value[messages.value.length - 1]?.text,
  () => scrollToBottom(),
);

watch(
  managementDraftSignal,
  (signal) => {
    if (snapshot.value?.revoked === true) return;
    // 回包基线、作用域清场与成功消费都不算新的本编辑。
    if (signal === link.lastManagementDraftSignal) return;
    link.lastManagementDraftSignal = signal;
    const intent = managementDraftIntent.value;
    if (!link.managementDraftSync.record(intent.dirty, intent.kind, link.buddyTarget)) {
      setError('管理编辑版本已达到上限，退出保护状态无法继续同步。', null);
    }
  },
);

// 归档确认只针对确认时的当前会话；目录选择变化后必须重新确认。
watch(activeSessionId, () => {
  archiveArmed.value = false;
});

let themeMediaQuery: MediaQueryList | null = null;
let themeListener: ((event: MediaQueryListEvent) => void) | null = null;
let narrowMediaQuery: MediaQueryList | null = null;
let narrowListener: ((event: MediaQueryListEvent) => void) | null = null;

function detachShellListeners(): void {
  if (themeMediaQuery !== null && themeListener !== null) {
    themeMediaQuery.removeEventListener('change', themeListener);
  }
  if (narrowMediaQuery !== null && narrowListener !== null) {
    narrowMediaQuery.removeEventListener('change', narrowListener);
  }
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onGlobalKeydown);
}

onMounted(() => {
  void initialize();
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    systemPrefersDark.value = themeMediaQuery.matches;
    themeListener = (event) => {
      systemPrefersDark.value = event.matches;
    };
    themeMediaQuery.addEventListener('change', themeListener);
    narrowMediaQuery = window.matchMedia('(max-width: 900px)');
    narrowViewport.value = narrowMediaQuery.matches;
    narrowListener = (event) => {
      narrowViewport.value = event.matches;
    };
    narrowMediaQuery.addEventListener('change', narrowListener);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onGlobalKeydown);
  }
});

onBeforeUnmount(() => {
  link.disposed = true;
  resetModelCommitIntent();
  link.modelInteractionGeneration += 1;
  link.managementInteractionGeneration += 1;
  link.buddyScopeGeneration += 1;
  link.draftSync.cancel();
  link.managementDraftSync.cancel();
  link.buddyDrafts.clear();
  link.buddyDiscardWatermarks.clear();
  archiveArmed.value = false;
  closeDialogBuddyId.value = null;
  link.panelGuard.cancel();
  discardPanelDrafts();
  link.snapshots.reset();
  snapshot.value = null;
  detachShellListeners();
  const attached = link.unlisteners;
  link.unlisteners = [];
  void releaseListeners(attached).then((outcome) => {
    if (!outcome.ok) {
      document.documentElement.dataset.listenerRelease = 'failed';
    }
  });
});
</script>

<template>
  <div class="main-view themed" :style="themeVars">
    <!-- 本地装饰 SVG：仅作界面插画与图标，不代表当前素材或任何业务状态。 -->
    <svg class="svg-defs" aria-hidden="true" focusable="false">
      <defs>
        <symbol id="mb-icon-chat" viewBox="0 0 24 24"><path d="M20 11.4a8.4 8.4 0 0 1-8.5 8.2 9 9 0 0 1-3.4-.7L3 20l1.2-4.5A8 8 0 0 1 3 11.4a8.5 8.5 0 0 1 17 0Z"/><path d="M8 10h8m-8 4h5"/></symbol>
        <symbol id="mb-icon-buddy" viewBox="0 0 24 24"><path d="M5 10 4 3l6 4h4l6-4-1 7a7 7 0 0 1 1 4c0 4-3.6 7-8 7s-8-3-8-7a7 7 0 0 1 1-4Z"/><path d="M8 13h.01M16 13h.01M10 17q2 2 4 0"/></symbol>
        <symbol id="mb-icon-sparkle" viewBox="0 0 24 24"><path d="m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4Z"/></symbol>
        <symbol id="mb-icon-memory" viewBox="0 0 24 24"><path d="M5 4h6v16H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm6 0h8a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-8m4-12h3m-3 4h3m-3 4h2"/></symbol>
        <symbol id="mb-icon-sliders" viewBox="0 0 24 24"><path d="M4 7h3m4 0h9M4 17h9m4 0h3"/><circle cx="9" cy="7" r="2"/><circle cx="15" cy="17" r="2"/></symbol>
        <symbol id="mb-icon-pulse" viewBox="0 0 24 24"><path d="M3 12h4l3-7 4 14 3-7h4"/></symbol>
        <symbol id="mb-icon-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
        <symbol id="mb-icon-send" viewBox="0 0 24 24"><path d="m21 3-6 18-4-8-8-4Zm0 0L11 13"/></symbol>
        <symbol id="mb-icon-search" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></symbol>
        <symbol id="mb-icon-refresh" viewBox="0 0 24 24"><path d="M20 7v5h-5M4 17v-5h5m10.4-3A8 8 0 0 0 5 6m-.4 9A8 8 0 0 0 19 18"/></symbol>
        <symbol id="mb-icon-lock" viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/></symbol>
        <symbol id="mb-icon-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10h.01"/></symbol>
        <symbol id="mb-icon-window" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18m-14 5h4"/></symbol>
        <symbol id="mb-icon-exit" viewBox="0 0 24 24"><path d="M10 4H5v16h5m-1-8h12m-4-4 4 4-4 4"/></symbol>
        <symbol id="mb-icon-shield" viewBox="0 0 24 24"><path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6Z"/><path d="m9 12 2 2 4-4"/></symbol>
        <symbol id="mb-icon-sidebar" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></symbol>
        <symbol id="mb-icon-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.6 5.5 3.6 9s-1.1 6.5-3.6 9c-2.5-2.5-3.6-5.5-3.6-9S9.5 5.5 12 3Z"/></symbol>
        <symbol id="mb-icon-moon" viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z"/></symbol>
        <symbol id="mb-icon-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4 1.4"/></symbol>
        <symbol id="mb-icon-min" viewBox="0 0 24 24"><path d="M6 12h12"/></symbol>
        <symbol id="mb-icon-close" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></symbol>
        <symbol id="mb-icon-archive" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9m-9 4h4"/></symbol>
        <symbol id="mb-icon-look" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 0 18c1 0 1.6-.8 1.6-1.7 0-1.2-1-1.6-1-2.6 0-.9.7-1.7 1.7-1.7H17a4 4 0 0 0 4-4C21 6.5 17 3 12 3Z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10.5" cy="7.5" r="1"/><circle cx="15" cy="7.5" r="1"/></symbol>
        <symbol id="mb-icon-play" viewBox="0 0 24 24"><path d="M7 5v14l12-7Z"/></symbol>
        <symbol id="mb-icon-skill" viewBox="0 0 24 24"><path d="M10 3h4v3a2 2 0 1 0 4 0V3h3v7h-3a2 2 0 1 0 0 4h3v7h-7v-3a2 2 0 1 0-4 0v3H3v-7h3a2 2 0 1 0 0-4H3V3h7Z"/></symbol>
        <symbol id="mb-icon-id" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="11" r="2"/><path d="M6 16c.6-1.5 1.7-2 3-2s2.4.5 3 2m3-6h3m-3 3h2"/></symbol>
        <symbol id="mb-icon-kb" viewBox="0 0 24 24"><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/></symbol>
        <symbol id="mb-icon-tool" viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 0 0 5 5L21 13l-8 8-3-3 6.7-6.7a4 4 0 0 1-5-5L13 5Z"/><path d="m3 21 6-6"/></symbol>
        <symbol id="mb-icon-key" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-4 4 3 3"/></symbol>
        <symbol id="mb-icon-gear" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 4.5V3m0 18v-1.5M5.6 5.6 4.5 4.5m15 15-1.1-1.1M4.5 12H3m18 0h-1.5M5.6 18.4l-1.1 1.1m15-15-1.1 1.1"/></symbol>
        <symbol id="mb-icon-bolt" viewBox="0 0 24 24"><path d="M13 3 5 13h5l-1 8 8-10h-5Z"/></symbol>
        <symbol id="mb-icon-graph" viewBox="0 0 24 24"><rect x="3" y="4" width="6" height="5" rx="1.5"/><rect x="15" y="4" width="6" height="5" rx="1.5"/><rect x="9" y="15" width="6" height="5" rx="1.5"/><path d="M9 6.5h6M6 9v3.5h6V15m6-6v3.5h-6"/></symbol>
        <symbol id="mb-icon-library" viewBox="0 0 24 24"><path d="M4 5h4v15H4zM10 5h4v15h-4zM16.5 5.5l3.6-1 3 14.2-3.6 1z"/></symbol>
        <symbol id="mb-cat" viewBox="0 0 180 180">
          <path d="M42 124C21 126 14 112 22 101" fill="none" stroke="#879d72" stroke-width="12" stroke-linecap="round"/>
          <path d="M48 96C37 119 43 146 61 149h58c18-4 24-27 12-53" fill="#e3eaca" stroke="#82976b" stroke-width="2.5"/>
          <path d="m43 67 1-38c0-4 4-5 7-2l25 22c9-2 20-2 29 0l26-22c3-3 7-2 7 2l-1 38c21 36 1 66-47 66S22 104 43 67Z" fill="#f3f4dc" stroke="#82976b" stroke-width="2.5"/>
          <path d="m49 38 1 25 16-12m64-13-1 25-16-12" fill="#dbb5a1" opacity=".7"/>
          <path d="M64 87q7-8 14 0m25 0q7-8 14 0" stroke="#63754f" stroke-width="3" fill="none" stroke-linecap="round"/>
          <path d="m86 95 5 5 5-5" fill="#9c9570"/><path d="M91 100v4m-9-1q4 6 9 1 5 5 9-1" stroke="#78845d" stroke-width="2" fill="none" stroke-linecap="round"/>
          <ellipse cx="58" cy="98" rx="9" ry="5" fill="#e9c0a6" opacity=".65"/><ellipse cx="123" cy="98" rx="9" ry="5" fill="#e9c0a6" opacity=".65"/>
          <path d="M68 139v10m43-10v10" stroke="#82976b" stroke-width="2.5" stroke-linecap="round"/>
          <path d="m83 54 5 9m11-9-4 9" stroke="#c4cfaa" stroke-width="3" stroke-linecap="round"/>
        </symbol>
      </defs>
    </svg>

    <!-- v2 外壳：伙伴轨 + 上下文侧栏 + 工作区。连接状态只占据工作区，
         让导航契约与键盘路径在“正在连接”期间同样可预测。 -->
    <AppShell>
      <template #rail>
        <CompanionRail
          :revoked="revoked"
          :buddies="buddiesView"
          :active-buddy-id="activeBuddy?.id ?? null"
          :active-scope="activeScope"
          :paused="paused"
          :create-block-reason="createBuddyBlockReason"
          :collapsed="false"
          :theme-dark="themeDark"
          @switch-buddy="onRailSwitchBuddy"
          @create-buddy="openBuddyCreate"
          @open-scope="onRailOpenScope"
          @toggle-theme="toggleTheme"
        />
      </template>
      <template #sidebar>
        <ContextSidebar
          :active-page="activePage"
          :active-scope="activeScope"
          :page-nav-block-reason="pageNavBlockReason"
          :revoked="revoked"
          :has-snapshot="snapshot !== null"
          :can-request-revoke="canRequestRevoke"
          :active-buddy="activeBuddy"
          :paused="paused"
          :status-label="statusLabel"
          :sessions="sessions"
          :active-session-id="activeSessionId"
          :session-catalog-available="sessionCatalogAvailable"
          :session-directory-revision="sessionDirectoryRevision"
          :new-session-block-reason="newSessionBlockReason"
          :switch-session-block-reason="switchSessionBlockReason"
          :archive-block-reason="archiveBlockReason"
          :active-session="activeSession"
          :active-session-archived="activeSessionArchived"
          @navigate="requestPage"
          @revoke="requestRevoke"
          @new-session="startNewSession"
          @switch-session="switchToSession"
          @request-archive="requestArchiveSession"
        />
      </template>
      <TopBar
        :page-title="pageTitle"
        :crumb="pageCrumb"
        :active-scope="activeScope"
        :connection-state="connectionState"
        :revoked="revoked"
        :external-transmission-allowed="externalTransmissionAllowed"
        :busy="busy"
        :panel-busy="panelBusy"
        :close-confirmation="closeConfirmation"
        :sidebar-collapsed="sidebarCollapsed"
        :has-snapshot="snapshot !== null"
        :interaction-locked="interactionLocked"
        @toggle-sidebar="toggleSidebar"
        @open-palette="paletteOpen = true"
        @goto-ability="requestPage('ability')"
        @hide-chat="hideChat"
        @close-chat="requestClose"
        @quit="requestQuit"
      />

      <div v-if="connectionState === 'loading'" class="center-state">
        <p>正在连接桌面应用…</p>
        <p class="muted">初始化聊天状态与事件监听。</p>
      </div>

      <div v-else-if="connectionState === 'failed'" class="center-state">
        <p class="center-title">无法连接桌面应用</p>
        <p class="muted">{{ fatalMessage }}</p>
        <BaseButton variant="primary" @click="initialize">重试连接</BaseButton>
      </div>

      <template v-else>
        <!-- 以下横幅与确认属于整个应用：任何作用域都可见，不会被切页隐藏。
             统一「图标 + 说明 + 一个动作」，颜色以外必须有文字。 -->
        <div
          v-for="banner in globalBanners"
          :key="banner.id"
          class="global-banner"
          :data-tone="banner.tone"
          :role="banner.role"
        >
          <svg class="icon" aria-hidden="true"><use :href="`#mb-icon-${banner.icon}`" /></svg>
          <span class="banner-text">{{ banner.text }}</span>
          <button type="button" class="banner-action" @click="banner.action">
            {{ banner.actionLabel }}
          </button>
        </div>

        <ChatPage
          ref="chatPageRef"
          v-model:draft="draft"
          :active-page="activePage"
          :revoked="revoked"
          :active-session-archived="activeSessionArchived"
          :messages="messages"
          :chat-failure="chatFailure"
          :send-blockade="sendBlockade"
          :send-isolation-allowed="sendIsolationAllowed"
          :command-unconfirmed="commandUnconfirmed"
          :can-compose="canCompose"
          :can-send="canSend"
          :external-transmission-allowed="externalTransmissionAllowed"
          :new-session-block-reason="newSessionBlockReason"
          :session-catalog-available="sessionCatalogAvailable"
          :buddy-name="activeBuddy?.label ?? null"
          :bound-usage="boundUsageSummary"
          :bound-usage-test="boundUsageTest"
          :connection-test-pending="connectionTestPending"
          @navigate="requestPage"
          @send="send"
          @draft-input="onDraftInput"
          @composer-keydown="handleKeydown"
          @composition-start="onCompositionStart"
          @composition-end="onCompositionEnd"
          @test-connection="testBoundUsage"
        />

        <AppearancePage
          :active-page="activePage"
          :revoked="revoked"
          :paused="paused"
          :material-context="materialContext"
          :material-block-reason="materialBlockReason"
          :theme="activeBuddyTheme"
          :theme-block-reason="themeBlockReason"
          :buddy-label="activeBuddy?.label ?? null"
          :theme-proposal="themeProposal"
          @show-pet="showPet"
          @toggle-pet-pause="togglePetPause"
          @apply-theme="applyBuddyTheme"
        />

        <MemoryPage
          v-model:memory-query="memoryQuery"
          v-model:memory-draft="memoryDraft"
          v-model:remember-draft="rememberDraft"
          :active-page="activePage"
          :active-buddy="activeBuddy"
          :panel-busy="panelBusy"
          :management-exit-confirmation="managementExitConfirmation"
          :panel-actions-allowed="panelActionsAllowed"
          :active-panel="activePanel"
          :panel-notice="panelNotice"
          :memories="link.memories.value"
          :can-mutate="canMutate"
          :delete-arm="deleteArm"
          :memory-edit="memoryEdit"
          :memory-edit-missing-target="memoryEditMissingTarget"
          :memory-edit-stale="memoryEditStale"
          :memory-error="memoryError"
          :memory-notice="memoryNotice"
          :command-unconfirmed="commandUnconfirmed"
          @navigate="requestPage"
          @refresh-memories="refreshMemories"
          @search-memories="searchMemories"
          @note-management-interaction="noteManagementInteraction"
          @begin-edit="beginEditMemory"
          @request-delete="requestDeleteMemory"
          @cancel-delete="cancelDeleteMemory"
          @confirm-delete="confirmDeleteMemory"
          @cancel-edit="cancelMemoryEdit"
          @save-memory="saveMemory"
          @remember-memory="rememberMemory"
        />

        <MotionPage
          :active-page="activePage"
          :material-context="materialContext"
          :material-block-reason="materialBlockReason"
          @open-studio="requestPage('studio')"
        />

        <AbilityPage
          :active-page="activePage"
          :active-buddy="activeBuddy"
          :panel-busy="panelBusy"
          :management-exit-confirmation="managementExitConfirmation"
          :active-panel="activePanel"
          :panel-notice="panelNotice"
          :external-transmission-allowed="externalTransmissionAllowed"
          :persistence-enabled="persistenceEnabled"
          :active-preset="activePreset"
          :presets="presets"
          :model-settings="modelSettings"
          :model-change-hint="modelChangeHint"
          :model-apply-notice="modelApplyNotice"
          :model-form="modelForm"
          :model-panel-dirty="modelPanelDirty"
          :can-mutate="canMutate"
          :connections="connections"
          :usage-form="usageForm"
          :usage-editor-mode="usageEditorMode"
          :usage-bound="usageBound"
          :usage-panel-dirty="usagePanelDirty"
          :can-copy-usage="usageBound"
          :usage-connection="usageConnection"
          :usage-form-test="usageFormTest"
          :usage-previous-test="usagePreviousTest"
          :connection-test-pending="connectionTestPending"
          :usage-notice="usageNotice"
          :usage-error="usageError"
          @navigate="requestPage"
          @select-preset="selectPreset"
          @apply-model-settings="applyModelSettings"
          @model-identity-input="onModelIdentityInput"
          @transmission-change="onTransmissionChange"
          @note-model-interaction="noteModelInteraction"
          @reset-model-form="resetModelForm"
          @set-usage-mode="setUsageEditorMode"
          @select-usage-connection="selectUsageConnection"
          @reselect-usage-connection="reselectUsageConnection"
          @usage-model-input="onUsageModelInput"
          @usage-interaction="noteUsageInteraction"
          @toggle-usage-transmission="toggleUsageTransmission"
          @apply-usage="applyChatUsage"
          @reset-usage="resetUsageForm"
          @open-usage-paste="openUsagePaste"
          @open-usage-copy="openUsageCopy"
          @test-usage="testUsageForm"
        />

        <ProfilePage
          v-model:buddy-rename-label="buddyRenameLabel"
          v-model:buddy-error="buddyError"
          :active-page="activePage"
          :revoked="revoked"
          :busy="busy"
          :can-mutate="canMutate"
          :active-buddy="activeBuddy"
          :buddy-rename-open="buddyRenameOpen"
          :buddy-notice="buddyNotice"
          :buddy-action-block-reason="buddyActionBlockReason"
          :persona="activeBuddyPersona"
          @navigate="requestPage"
          @open-rename="openBuddyRename"
          @cancel-rename="cancelBuddyRename"
          @submit-rename="submitBuddyRename"
        />

        <LibraryPage
          :active-page="activePage"
          section="kb"
          @navigate="requestPage"
        />
        <LibraryPage
          :active-page="activePage"
          section="skill"
          @navigate="requestPage"
        />
        <LibraryPage
          :active-page="activePage"
          section="tool"
          @navigate="requestPage"
        />

        <SettingsPresetsPage
          :active-page="activePage"
          :active-buddy="activeBuddy"
          :panel-busy="panelBusy"
          :management-exit-confirmation="managementExitConfirmation"
          :active-panel="activePanel"
          :panel-notice="panelNotice"
          :external-transmission-allowed="externalTransmissionAllowed"
          :persistence-enabled="persistenceEnabled"
          :connections="connections"
          :connection-editor-open="connectionEditorOpen"
          :connection-form="connectionForm"
          :connection-error="connectionError"
          :connection-delete-arm="connectionDeleteArm"
          :connection-test="connectionTest"
          :has-draft="hasConnectionDraft"
          :can-mutate="canMutate"
          :has-active-buddy-context="hasActiveBuddyContext"
          :connection-test-pending="connectionTestPending"
          @navigate="requestPage"
          @note-interaction="noteModelInteraction"
          @open-create="openConnectionCreate"
          @open-edit="openConnectionEdit"
          @cancel-edit="cancelConnectionEdit"
          @save="saveConnection"
          @request-delete="requestDeleteConnection"
          @cancel-delete="cancelDeleteConnection"
          @confirm-delete="confirmDeleteConnection"
          @test="testSavedConnection"
        />

        <SettingsGeneralPage
          :active-page="activePage"
          :theme-preference="themePreference"
          :can-quit="snapshot !== null && !interactionLocked"
          @set-theme-preference="setThemePreference"
          @quit="requestQuit"
        />

        <SettingsPrivacyPage
          :active-page="activePage"
          :revoked="revoked"
          :can-request-revoke="canRequestRevoke"
          :persistence-enabled="persistenceEnabled"
          @revoke="requestRevoke"
        />

        <SettingsHotkeysPage :active-page="activePage" />

        <StudioPage :active-page="activePage" />

        <DiagnosticsPage
          ref="diagnosticsPageRef"
          :active-page="activePage"
          :panel-busy="panelBusy"
          :management-exit-confirmation="managementExitConfirmation"
          :panel-actions-allowed="panelActionsAllowed"
          :active-panel="activePanel"
          :panel-notice="panelNotice"
          :diagnostics="diagnostics"
          :diagnostics-feed-follow="diagnosticsFeedFollow"
          @navigate="requestPage"
          @refresh-diagnostics="refreshDiagnostics"
          @feed-scroll="onDiagnosticsFeedScroll"
          @feed-user-intent="onDiagnosticsFeedUserIntent"
          @jump-to-latest="jumpToLatestDiagnostics"
        />

        <div v-if="revokeArmed" class="inline-confirm" role="alertdialog" aria-label="撤回授权确认">
          <p>撤回后将清空界面展示的聊天与草稿，并且不能在此重新授权。</p>
          <div class="inline-confirm-actions">
            <BaseButton variant="quiet" :disabled="busy" @click="revokeArmed = false">取消</BaseButton>
            <BaseButton variant="danger" :disabled="busy" @click="confirmRevoke">
              确认撤回
            </BaseButton>
          </div>
        </div>

        <div v-if="archiveArmed" class="inline-confirm" role="alertdialog" aria-label="归档会话确认">
          <p>
            归档后仍可显式选择查看，但不能发送或继续编辑草稿；不会回收原文或删除会话，解归档暂未提供。
          </p>
          <div class="inline-confirm-actions">
            <BaseButton variant="quiet" :disabled="busy" @click="archiveArmed = false">取消</BaseButton>
            <BaseButton variant="danger" :disabled="busy" @click="confirmArchiveSession">
              确认归档
            </BaseButton>
          </div>
        </div>

        <BaseDialog
          v-if="closeConfirmation"
          labelledby="close-dialog-title"
          describedby="close-dialog-body"
        >
          <h2 id="close-dialog-title">{{ closeDialogTitle(closeIntent) }}</h2>
          <p id="close-dialog-body">{{ closeDialogBody(closeIntent) }}</p>
          <template #actions>
            <BaseButton variant="quiet" :disabled="busy" @click="resolveClose(false)">取消</BaseButton>
            <BaseButton variant="danger" :disabled="busy" @click="resolveClose(true)">
              {{ closeDialogConfirmLabel(closeIntent) }}
            </BaseButton>
          </template>
        </BaseDialog>

        <BaseDialog
          v-if="managementExitConfirmation !== null"
          labelledby="management-exit-title"
          describedby="management-exit-body"
        >
          <h2 id="management-exit-title">
            {{ closeDialogTitle(managementExitConfirmation.intent) }}
          </h2>
          <p id="management-exit-body">
            {{ managementExitBody(snapshot?.managementDraft.dirty === true, managementExitConfirmation.intent) }}
          </p>
          <template #actions>
            <BaseButton variant="quiet" :disabled="busy" @click="resolveManagementExit(false)">取消</BaseButton>
            <BaseButton variant="danger" :disabled="busy" @click="resolveManagementExit(true)">
              {{ managementExitConfirmLabel(snapshot?.managementDraft.dirty === true) }}
            </BaseButton>
          </template>
        </BaseDialog>

        <BaseDialog v-if="pendingPanelLeave !== null" labelledby="leave-dialog-title" describedby="leave-dialog-body">
          <h2 id="leave-dialog-title">放弃未保存的编辑？</h2>
          <p id="leave-dialog-body">
            {{ pendingLeaveDescription }}选择“继续编辑”会保留当前草稿和页面。
          </p>
          <template #actions>
            <BaseButton variant="quiet" @click="cancelPanelLeave">继续编辑</BaseButton>
            <BaseButton variant="danger" @click="confirmPanelLeave">放弃并离开</BaseButton>
          </template>
        </BaseDialog>

        <BaseDialog
          v-if="pendingMemoryEditSwitch !== null"
          labelledby="memory-switch-title"
          describedby="memory-switch-body"
        >
          <h2 id="memory-switch-title">放弃未保存的编辑？</h2>
          <p id="memory-switch-body">
            当前记忆编辑尚未保存。选择“继续编辑”会保留当前草稿与编辑目标；确认放弃后才会切换到另一条记忆。
          </p>
          <template #actions>
            <BaseButton
              variant="quiet"
              data-testid="memory-switch-cancel"
              @click="cancelMemoryEditSwitch"
            >
              继续编辑
            </BaseButton>
            <BaseButton
              variant="danger"
              data-testid="memory-switch-confirm"
              @click="confirmMemoryEditSwitch"
            >
              放弃并切换
            </BaseButton>
          </template>
        </BaseDialog>

        <!-- 用途复制粘贴：文本只含连接标识、模型与参数；Key 永远不在其中。 -->
        <BaseDialog
          v-if="usagePasteOpen"
          labelledby="usage-paste-title"
          describedby="usage-paste-body"
        >
          <h2 id="usage-paste-title">粘贴用途</h2>
          <div id="usage-paste-body" class="usage-transfer-body">
            <p class="panel-note">
              把从其他伙伴复制的用途文本粘到下面。只会载入连接、模型与参数；人设与发送许可保持这位伙伴自己的设置，文本里夹带 Key、人设或许可会被整体拒绝。
            </p>
            <BaseField label="用途文本">
              <textarea
                v-model="usagePasteText"
                class="input code"
                rows="6"
                spellcheck="false"
                data-testid="usage-paste-text"
                :disabled="!canMutate"
              ></textarea>
            </BaseField>
            <p v-if="usagePasteError" class="chat-failure" role="alert">{{ usagePasteError }}</p>
          </div>
          <template #actions>
            <BaseButton variant="quiet" @click="cancelUsagePaste">取消</BaseButton>
            <BaseButton
              variant="primary"
              data-testid="usage-paste-load"
              :disabled="!canMutate || usagePasteText.trim().length === 0"
              @click="loadUsagePaste"
            >
              载入用途
            </BaseButton>
          </template>
        </BaseDialog>

        <BaseDialog
          v-if="usageCopyOpen"
          labelledby="usage-copy-title"
          describedby="usage-copy-body"
        >
          <h2 id="usage-copy-title">复制当前用途</h2>
          <div id="usage-copy-body" class="usage-transfer-body">
            <p class="panel-note">
              这段文本只包含连接标识、模型与参数，可以贴给另一位伙伴。API Key 不在其中，仍由这条连接在本次进程提供。
            </p>
            <textarea
              class="input code"
              rows="6"
              readonly
              spellcheck="false"
              data-testid="usage-copy-text"
              :value="usageCopyText"
            ></textarea>
            <p v-if="usageCopyState === 'copied'" class="panel-message" role="status">
              已复制到剪贴板。
            </p>
            <p v-else-if="usageCopyState === 'manual'" class="panel-message" role="status">
              系统剪贴板不可用；请选中上方文本手动复制。
            </p>
          </div>
          <template #actions>
            <BaseButton variant="quiet" @click="cancelUsageCopy">关闭</BaseButton>
            <BaseButton variant="primary" data-testid="usage-copy-button" @click="copyUsageText">
              复制
            </BaseButton>
          </template>
        </BaseDialog>

        <BaseDialog
          v-if="buddyCreateOpen && !revoked"
          labelledby="buddy-create-title"
          describedby="buddy-create-body"
        >
          <h2 id="buddy-create-title">新建伙伴</h2>
          <div id="buddy-create-body" class="buddy-create-body">
            <BaseField label="伙伴名称">
              <input
                v-model="buddyForm.label"
                class="input"
                type="text"
                :disabled="!canMutate"
                placeholder="最多 24 个 Unicode 字符"
                @input="buddyError = null"
              />
            </BaseField>
            <BaseField label="伙伴人设">
              <textarea
                v-model="buddyForm.persona"
                class="input"
                rows="3"
                :disabled="!canMutate"
                placeholder="不继承任何旧伙伴的私密经历"
                @input="buddyError = null"
              />
            </BaseField>
            <p class="panel-note">
              新实例 ID、私有域与归属由受信注册服务裁决；前端不提供 ID、路径、继承来源或权限字段。
            </p>
            <p v-if="buddyError" class="chat-failure" role="alert">{{ buddyError }}</p>
          </div>
          <template #actions>
            <BaseButton variant="quiet" :disabled="busy" @click="cancelBuddyCreate">取消</BaseButton>
            <BaseButton variant="primary" :disabled="!canMutate" data-testid="buddy-create-submit" @click="submitBuddyCreateThenProfile">
              创建伙伴
            </BaseButton>
          </template>
        </BaseDialog>
      </template>
    </AppShell>

    <CommandPalette
      :open="paletteOpen && connectionState !== 'loading'"
      :commands="paletteCommands"
      @close="paletteOpen = false"
      @run="runPaletteCommand"
    />
  </div>
</template>
