import { computed, ref } from 'vue';
import { buddyCatalogOf, isSafeBuddyId } from '../../core/buddy';
import { releaseListeners, type Unlisten } from '../../core/listeners';
import {
  displayActiveBuddy,
  displayActiveBuddyPersona,
  displayBuddies,
  displayBuddyCatalog,
  displayMemories,
} from '../../core/projection';
import {
  activeSessionOf,
  isArchivedActiveSession,
  sessionCatalogOf,
  sessionStatusBlocksSend,
} from '../../core/session';
import { requestFrame } from '../../platform/tauri';
import type { MaterialFrameDescriptor } from '../../core/material';
import type {
  PrototypeError,
  PrototypeSnapshot,
  SnapshotResponse,
} from '../../core/types';
import type { MainViewLink } from './kernel';

/**
 * 快照层：排序存储之上的展示状态、连接状态、错误横幅状态、撤权终态锁存
 * 与全部权威投影。组合式函数只创建状态；initialize 与事件接线留在
 * MainView 编排层，经 link 回调访问其他模块。
 */
export function useSnapshot(link: MainViewLink): void {
  const snapshot = ref<PrototypeSnapshot | null>(null);
  const connectionState = ref<'loading' | 'ready' | 'failed'>('loading');
  const fatalMessage = ref('');
  const lastError = ref<string | null>(null);
  const paused = ref<boolean | null>(null);
  /** null 表示与 revision 无关的固定错误；数字表示错误携带的最新快照 revision。 */
  let lastErrorRevision: number | null = null;
  let frameEventCount = 0;
  /**
   * 撤权终态锁存：按伙伴作用域记录已确认的撤权事实，独立于快照排序缓存。
   * 重读（snapshots.reset）清空缓存后这道栅栏仍然生效；只有整页重载重建
   * 组件状态才会重置。键为撤权发生时的伙伴作用域，空串表示尚无伙伴。
   */
  const revokedScopeLatch = new Set<string>();

  const revoked = computed(() => snapshot.value?.revoked === true);
  const buddyCatalog = computed(() => displayBuddyCatalog(snapshot.value));
  const activeBuddy = computed(() => displayActiveBuddy(snapshot.value));
  const activeBuddyPersona = computed(() => displayActiveBuddyPersona(snapshot.value));
  const buddiesRevision = computed(() => buddyCatalog.value?.buddiesRevision ?? 0);
  const activeBuddyId = computed(() => buddyCatalog.value?.activeBuddyId ?? null);
  const buddyCatalogAvailable = computed(() => buddyCatalog.value !== null);
  const buddies = computed(() => displayBuddies(snapshot.value));
  const activeSession = computed(() => activeSessionOf(snapshot.value));
  const sessionSendingInFlight = computed(
    () =>
      snapshot.value?.chat.status.trim().toLowerCase() === 'sending' ||
      activeSession.value?.status === 'sending',
  );
  const activeSessionId = computed(() => sessionCatalogOf(snapshot.value)?.activeSessionId ?? null);
  const activeSessionArchived = computed(() => isArchivedActiveSession(snapshot.value));
  const sessionCatalogAvailable = computed(() => sessionCatalogOf(snapshot.value) !== null);
  const sessionsRevision = computed(
    () => sessionCatalogOf(snapshot.value)?.sessionsRevision ?? 0,
  );
  const memories = computed(() => displayMemories(snapshot.value));
  const closeConfirmation = computed(() => snapshot.value?.closeConfirmation === true);
  /** 空串只是“尚无伙伴”哨兵；发送等业务上下文必须要求真实签发的 ID。 */
  const hasActiveBuddyContext = computed(
    () => activeBuddyId.value !== null && isSafeBuddyId(activeBuddyId.value),
  );
  /** 会话目录中的当前会话处于未知/在途状态。 */
  const sessionStatusUnknown = computed(() => sessionStatusBlocksSend(snapshot.value));

  function setError(text: string, revision: number | null): void {
    lastError.value = text;
    lastErrorRevision = revision;
  }

  function clearError(): void {
    lastError.value = null;
    lastErrorRevision = null;
  }

  /** 仅当横幅错误不新于给定 revision 时清除：快照推进可清旧错误，旧错误不能清新错误。 */
  function clearErrorIfCurrent(revision: number): void {
    if (lastErrorRevision !== null && revision >= lastErrorRevision) clearError();
  }

  /** 记录撤权事实；重复的撤权回包幂等，正常路径不提供解除入口。 */
  function latchRevocation(buddyId: string): void {
    revokedScopeLatch.add(buddyId);
  }

  /** 只要存在任一已锁定的撤权作用域，就只接受 revoked 快照。 */
  function revocationLatched(): boolean {
    return revokedScopeLatch.size > 0;
  }

  function responseCatalogMismatch(
    response: SnapshotResponse,
    expected: SessionExpectationOf,
  ): boolean {
    // 撤权是单调的：即使会话预期不匹配，也必须让撤权快照进入统一清理路径。
    if (response.snapshot?.revoked === true) return false;
    const catalog = sessionCatalogOf(response.snapshot);
    if (catalog === null) return false;
    return catalog.activeSessionId !== expected.expectedSessionId;
  }

  /** 迟到的伙伴回包按发起时捕获的伙伴比较，不拿“当前伙伴”替换。 */
  function responseBuddyMismatch(response: SnapshotResponse, buddyId: string): boolean {
    if (response.snapshot?.revoked === true) return false;
    const catalog = buddyCatalogOf(response.snapshot);
    if (catalog === null) return false;
    return (catalog.activeBuddyId ?? '') !== buddyId;
  }

  /** 会话目录修订变旧时，迟到回包不得改写当前草稿或选择；撤权快照必须进入清理路径。 */
  function sessionResponseIsStale(
    response: SnapshotResponse,
    expectation: SessionExpectationOf,
  ): boolean {
    if (response.snapshot?.revoked === true) return false;
    const catalog = sessionCatalogOf(response.snapshot);
    if (catalog === null) return false;
    return catalog.sessionsRevision < expectation.expectedSessionsRevision;
  }

  function handleFrameEvent(state: MaterialFrameDescriptor | null): void {
    frameEventCount += 1;
    if (link.disposed || state === null) return;
    paused.value = state.paused;
  }

  async function refreshPausedFromHost(): Promise<void> {
    const seenAtRequest = frameEventCount;
    try {
      const frame = await requestFrame();
      if (!link.disposed && frameEventCount === seenAtRequest) paused.value = frame.paused;
    } catch {
      // 暂停徽标是可选的窗口状态；取不到时保留通用按钮文案，不影响聊天主链。
    }
  }

  function handleSnapshotEvent(response: SnapshotResponse | null): void {
    if (link.disposed) return;
    if (response === null) {
      // 自动通知的读取失败同样不能覆盖用户尚需看到的命令错误。
      if (lastError.value === null) setError('收到无法识别的桌面状态，已忽略。', null);
      return;
    }
    link.applyResponse(response, 'load', null, link.buddyTarget.expectedBuddyId, 'notification');
  }

  async function detachListeners(): Promise<PrototypeError | null> {
    const attached = link.unlisteners;
    link.unlisteners = [];
    const outcome = await releaseListeners(attached);
    if (outcome.ok) {
      delete document.documentElement.dataset.listenerRelease;
      return null;
    }
    // 释放失败时保留句柄，下次重连仍先尝试释放，不叠加新监听。
    link.unlisteners = attached;
    document.documentElement.dataset.listenerRelease = 'failed';
    return outcome.error;
  }

  /** 重读前重置快照层自身状态；其余模块状态由 MainView 的 initialize 复位。 */
  function resetForReload(): void {
    snapshot.value = null;
    connectionState.value = 'loading';
    fatalMessage.value = '';
    clearError();
    paused.value = null;
    frameEventCount = 0;
  }

  Object.assign(link, {
    snapshot,
    connectionState,
    fatalMessage,
    lastError,
    paused,
    revoked,
    activeBuddy,
    activeBuddyId,
    activeBuddyPersona,
    buddiesRevision,
    buddyCatalogAvailable,
    buddies,
    sessionSendingInFlight,
    activeSessionId,
    activeSessionArchived,
    sessionCatalogAvailable,
    sessionsRevision,
    memories,
    closeConfirmation,
    hasActiveBuddyContext,
    sessionStatusUnknown,
    setError,
    clearError,
    clearErrorIfCurrent,
    latchRevocation,
    revocationLatched,
    responseCatalogMismatch,
    responseBuddyMismatch,
    sessionResponseIsStale,
    refreshPausedFromHost,
    handleFrameEvent,
    handleSnapshotEvent,
    detachListeners,
    resetForReload,
  });
}

type SessionExpectationOf = {
  expectedSessionId: string | null;
  expectedSessionsRevision: number;
};

export type { Unlisten };
