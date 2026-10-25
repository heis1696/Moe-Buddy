import { computed, nextTick, ref } from 'vue';
import { buddyExpectationOf } from '../../core/buddy';
import { chatStatusAllowsSend } from '../../core/chatStatus';
import { describeThrownFailure } from '../../core/failure';
import {
  archiveSessionCommand,
  cancelManagementExitCommand,
  closeChatCommand,
  confirmCloseCommand,
  confirmManagementDiscardCommand,
  newSessionCommand,
  revokeCommand,
  sendCommand,
  switchSessionCommand,
} from '../../core/protocol';
import { displayDraft, statusText } from '../../core/projection';
import { sessionCatalogOf, sessionExpectation } from '../../core/session';
import { dispatchPrototype, invokeWindowCommand } from '../../platform/tauri';
import type { MainViewLink, SessionDraftCapture } from './kernel';

/**
 * 会话与全局动作层：发送、会话生命周期、撤权、关闭/退出与管理稿离开回执。
 * 全部语义与拆分前一致：草稿先行、预期复验、Unknown 不重发、迟到回包隔离。
 */
export function useSessionChat(link: MainViewLink): void {
  const archiveArmed = ref(false);
  const revokeArmed = ref(false);
  /** 关闭确认所属伙伴；确认动作必须仍在该伙伴作用域内，避免旧确认作用于新伙伴。 */
  const closeDialogBuddyId = ref<string | null>(null);

  const chatStatus = computed(
    () => link.snapshot.value?.chat.status.trim().toLowerCase() ?? '',
  );
  const sendAllowed = computed(() => chatStatusAllowsSend(chatStatus.value));
  /** 显式新建隔离会话只由受信应用的 `sessionIsolationAllowed` 开放，
   * 且不能被任何全局未知（保存失败、记忆/配置未知等）绕过。 */
  const sendIsolationAllowed = computed(
    () => link.snapshot.value?.sessionIsolationAllowed === true && !link.globalUnknown.value,
  );
  const managementExitConfirmation = computed(
    () => link.snapshot.value?.managementExit ?? null,
  );
  const interactionLocked = computed(
    () =>
      link.busy.value ||
      link.closeConfirmation.value ||
      managementExitConfirmation.value !== null ||
      revokeArmed.value,
  );
  // 注册表 Unknown 仍允许撤权；入口不能依赖管理面板打开成功或普通业务许可。
  const canRequestRevoke = computed(
    () =>
      link.connectionState.value === 'ready' &&
      link.snapshot.value !== null &&
      !link.revoked.value &&
      !interactionLocked.value &&
      !link.panelBusy.value,
  );

  /** 生命周期动作的共同前置；在途发送或关闭确认期间明确拒绝，由界面说明原因。 */
  const sessionActionBlockReason = computed<string | null>(() => {
    if (link.connectionState.value !== 'ready' || link.snapshot.value === null) {
      return '尚未连接桌面应用。';
    }
    if (link.revoked.value) return '授权已撤回，没有可用的会话目录。';
    if (!link.sessionCatalogAvailable.value) {
      return '应用尚未提供会话目录与目录状态，无法安全新建、切换或归档会话。';
    }
    if (link.closeConfirmation.value || managementExitConfirmation.value !== null) {
      return '关闭/退出确认处理中，暂不能变更会话。';
    }
    if (revokeArmed.value) return '撤回授权确认处理中，暂不能变更会话。';
    if (link.busy.value) return '当前有未完成的操作，暂不能变更会话。';
    if (link.panelBusy.value) return '管理面板操作尚未确认，暂不能变更会话。';
    if (link.sessionSendingInFlight.value) {
      return '当前会话仍有在途发送，尚未确认结束，暂不能变更会话。';
    }
    return null;
  });

  const newSessionBlockReason = computed<string | null>(() => {
    const base = sessionActionBlockReason.value;
    if (base !== null) return base;
    if (link.globalUnknown.value) {
      return `存在未确认的${link.unknownOperationLabel.value ?? '全局副作用'}操作；新建会话不能解除记忆、配置、存储、撤权等未知锁。`;
    }
    // 宿主仍报告当前会话未知（含保存失败叠加 send_unknown）却不给隔离许可时，
    // 不能把“聊天状态未知”当成可以另开。正常无未知的新建不受此限。
    const statusUnknown = chatStatus.value === 'unknown' || link.sessionStatusUnknown.value;
    if (statusUnknown && !sendIsolationAllowed.value) {
      return '当前会话仍为未知状态，或叠加了存储/保存失败等全局未知；应用未开放显式隔离新建。';
    }
    if (link.commandUnconfirmed.value && !sendIsolationAllowed.value) {
      return '当前会话的外部结果尚未确认本地处理结束，或叠加了存储/保存失败等全局未知；应用未开放显式隔离新建。';
    }
    return null;
  });

  const switchSessionBlockReason = computed<string | null>(() => {
    const base = sessionActionBlockReason.value;
    if (base !== null) return base;
    if (link.commandUnconfirmed.value) {
      return '存在未确认的副作用操作；切换会话不能解除 Unknown，请先重新读取状态。';
    }
    return null;
  });

  const archiveBlockReason = computed<string | null>(() => {
    const base = switchSessionBlockReason.value;
    if (base !== null) return base;
    const active = activeSessionOfCurrent();
    if (active === null) return '尚未确认当前会话，无法归档。';
    if (active.archived) return '当前会话已归档。';
    return null;
  });

  const sendBlockade = computed(() => {
    if (link.revoked.value || link.snapshot.value === null) return null;
    if (!link.hasActiveBuddyContext.value) {
      return '尚无可用的伙伴身份，暂不能发送。';
    }
    if (link.activeSessionArchived.value) {
      return '当前会话已归档，只能只读查看；不能发送或继续编辑草稿，暂不支持解除归档。';
    }
    if (link.sessionStatusUnknown.value) {
      return '会话目录中的当前会话状态为未知/在途，尚未确认可发送；请先重新读取状态。';
    }
    if (chatStatus.value === 'unknown') {
      if (link.commandLock.source === 'ipc_reply_lost') {
        return '上一次命令回包未收到，发送保持锁定；普通状态重读不能确认其结果。';
      }
      return '业务结果未知，发送保持锁定；普通状态重读不能解除未知，请勿重复发送。';
    }
    if (chatStatus.value === 'sending') {
      return '消息仍在发送中，等待发送确认后才能再次发送。';
    }
    if (!sendAllowed.value) {
      return `当前聊天状态“${statusText(chatStatus.value)}”不可发送，请先确认当前状态。`;
    }
    return null;
  });

  function activeSessionOfCurrent() {
    const catalog = sessionCatalogOf(link.snapshots.current);
    if (catalog === null || catalog.activeSessionId === null) return null;
    return catalog.sessions.find((session) => session.id === catalog.activeSessionId) ?? null;
  }

  /**
   * 生命周期失败分支的恢复凭据：派发时的会话 ID、目录修订与本地编辑代际。
   * 只比较 ID 不够：同 ID 新修订、A→B→A、派发后继续编辑都必须拒绝回填旧稿。
   * （SessionDraftCapture 定义见 kernel；与伙伴层的 BuddyActionCapture 同构。）
   */

  /**
   * 只有当前权威快照仍指向派发时的同一会话与同一目录修订、未撤权，且本地没有
   * 新编辑时，失败分支才可恢复原会话草稿；否则保留宿主/用户更新的状态。
   */
  function currentSessionStill(capture: SessionDraftCapture): boolean {
    if (link.disposed || link.snapshots.current?.revoked === true) return false;
    if (link.draftEditGeneration !== capture.draftEditGeneration) return false;
    const catalog = sessionCatalogOf(link.snapshots.current);
    if (catalog === null) return capture.expectedSessionId === null;
    return catalog.activeSessionId === capture.expectedSessionId &&
      catalog.sessionsRevision === capture.expectedSessionsRevision;
  }

  /** 成功回包也必须符合本次动作语义，否则如实报未确认，不伪造会话。 */
  function sessionActionOutcomeProblem(
    operation: 'new_session' | 'switch_session' | 'archive_session',
    targetId: string | null,
    previousSessionId: string | null,
  ): string | null {
    const catalog = sessionCatalogOf(link.snapshots.current);
    if (catalog === null) return null;
    if (operation === 'new_session') {
      if (catalog.activeSessionId === null) {
        return '应用未返回新的会话目录项，未确认本次新建。';
      }
      if (catalog.activeSessionId === previousSessionId) {
        return '应用未切换到新会话，未确认本次新建。';
      }
      return null;
    }
    if (operation === 'switch_session') {
      return catalog.activeSessionId === targetId
        ? null
        : '应用未切换到所选会话，请重新读取状态后再操作。';
    }
    if (catalog.activeSessionId !== previousSessionId) {
      return '归档后当前会话已变化，请重新读取状态。';
    }
    const target = catalog.sessions.find((session) => session.id === targetId);
    if (target === undefined || !target.archived) {
      return '应用未确认当前会话已归档，请重新读取状态。';
    }
    return null;
  }

  async function send(): Promise<void> {
    if (link.busy.value || !link.canSend.value) return;
    const requestedSessionId = link.activeSessionId.value;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    let expectation = sessionExpectation(link.snapshot.value);
    link.busy.value = true;
    link.clearError();
    try {
      if (!(await link.flushLatestDraft(link.draft.value))) {
        if (!link.disposed) link.setError('草稿尚未同步，本次发送已取消。', null);
        return;
      }
      if (link.disposed) return;
      // 草稿同步期间的会话/伙伴变化必须取消本轮发送，绝不让旧预期进入新作用域。
      const latestBuddy = buddyExpectationOf(link.snapshots.current);
      if (!buddyMatches(latestBuddy, capturedBuddy)) {
        link.setError('伙伴在草稿同步期间发生变化，本次发送已取消；草稿已保留。', null);
        return;
      }
      const latest = sessionExpectation(link.snapshot.value);
      if (latest.expectedSessionId !== requestedSessionId) {
        link.setError('会话在草稿同步期间发生变化，本次发送已取消；草稿已保留。', null);
        return;
      }
      expectation = latest;
      link.rememberCurrentDraft(link.draft.value);
      const response = await dispatchPrototype(sendCommand(expectation), latestBuddy);
      if (link.disposed) return;
      if (link.responseBuddyMismatch(response, capturedBuddy.expectedBuddyId)) {
        link.setError('收到其他伙伴的发送回包，未回填当前伙伴；请重新读取状态确认结果。', null);
        return;
      }
      if (link.responseCatalogMismatch(response, expectation)) {
        // 不把另一会话的回包当作本轮结果，也不清对应会话锁。
        link.setError('收到其他会话的发送回包，未回填当前会话；请重新读取状态确认结果。', null);
        return;
      }
      if (link.sessionResponseIsStale(response, expectation)) {
        // 同 ID 但目录修订较旧的回包不能回写当前目录或草稿；请求本身不重发。
        link.setError('收到较旧的会话目录回包，未回填当前会话；请重新读取状态确认结果。', null);
        return;
      }
      link.applyResponse(
        response,
        'send',
        expectation.expectedSessionId,
        capturedBuddy.expectedBuddyId,
      );
    } catch (error) {
      if (!link.disposed) {
        link.markCommandUnknown(
          'send',
          'ipc_reply_lost',
          expectation.expectedSessionId,
          capturedBuddy.expectedBuddyId,
        );
        link.setError(describeThrownFailure('send', error), null);
      }
    } finally {
      if (!link.disposed) {
        link.busy.value = false;
        link.focusComposer();
      }
    }
  }

  function buddyMatches(
    a: ReturnType<typeof buddyExpectationOf>,
    b: ReturnType<typeof buddyExpectationOf>,
  ): boolean {
    return (
      a.expectedBuddyId === b.expectedBuddyId &&
      a.expectedBuddiesRevision === b.expectedBuddiesRevision
    );
  }

  async function runSessionAction(
    operation: 'new_session' | 'switch_session' | 'archive_session',
    targetId: string | null,
    build: (expectation: ReturnType<typeof sessionExpectation>) => ReturnType<typeof newSessionCommand>,
  ): Promise<void> {
    if (link.busy.value) return;
    const block =
      operation === 'new_session'
        ? newSessionBlockReason.value
        : operation === 'archive_session'
          ? archiveBlockReason.value
          : switchSessionBlockReason.value;
    if (block !== null) {
      link.setError(block, null);
      return;
    }
    const expectationBeforeFlush = sessionExpectation(link.snapshot.value);
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    const previousSessionId = expectationBeforeFlush.expectedSessionId;
    let previousDraft = link.draft.value;
    if (previousSessionId !== null) {
      link.rememberSessionDraft(previousSessionId, previousDraft);
    }

    // 先完成当前草稿同步，再请求生命周期动作；失败就取消并保留草稿。
    if (!link.activeSessionArchived.value) {
      const synced = await link.flushLatestDraft(link.draft.value);
      if (link.disposed) return;
      if (!synced) {
        link.setError('草稿尚未同步，本次会话操作已取消；草稿已保留。', null);
        return;
      }
    }
    if (link.disposed) return;

    // 同步期间的伙伴变化必须取消本轮会话动作，伙伴上下文不能替代 A 的校验。
    const latestBuddy = buddyExpectationOf(link.snapshots.current);
    if (!buddyMatches(latestBuddy, capturedBuddy)) {
      link.setError('伙伴在草稿同步期间发生变化，本次会话操作已取消；草稿已保留。', null);
      return;
    }
    // 同步期间用户仍可输入；以同步完成后的最新正文与会话预期为准。
    const expectation = sessionExpectation(link.snapshot.value);
    if (expectation.expectedSessionId !== previousSessionId) {
      link.setError('会话在草稿同步期间发生变化，本次会话操作已取消；草稿已保留。', null);
      return;
    }
    previousDraft = link.draft.value;
    if (previousSessionId !== null) link.rememberSessionDraft(previousSessionId, previousDraft, true);
    // 派发凭据固定在这一刻：之后任何会话/修订/编辑变化都会让失败回包失去恢复资格。
    const capture: SessionDraftCapture = {
      expectedSessionId: expectation.expectedSessionId,
      expectedSessionsRevision: expectation.expectedSessionsRevision,
      draftEditGeneration: link.draftEditGeneration,
    };

    link.busy.value = true;
    link.clearError();
    try {
      const response = await dispatchPrototype(build(expectation), latestBuddy);
      if (link.disposed) return;
      // 撤权回包必须先进统一清理路径；不能被“目录较旧”或“会话不匹配”提前丢弃。
      if (response.snapshot?.revoked === true) {
        link.applyResponse(response, operation, previousSessionId, capturedBuddy.expectedBuddyId);
        return;
      }
      if (link.responseBuddyMismatch(response, capturedBuddy.expectedBuddyId)) {
        link.setError('收到其他伙伴的会话回包，已忽略本次结果；草稿与选择保持原样。', null);
        return;
      }
      if (link.sessionResponseIsStale(response, expectation)) {
        link.setError('收到较旧的会话目录回包，已忽略本次结果；草稿与选择保持原样。', null);
        return;
      }
      const update = link.applyResponse(
        response,
        operation,
        previousSessionId,
        capturedBuddy.expectedBuddyId,
      );
      if (update.kind === 'failure' && !update.stale) {
        // 拒绝/失败不清稿：只在会话、目录修订与编辑代际都未变时恢复原会话草稿。
        const stillPrevious = currentSessionStill(capture);
        if (stillPrevious) {
          if (previousSessionId !== null) {
            link.rememberSessionDraft(previousSessionId, previousDraft, true);
          }
          if (!link.disposed) link.draft.value = previousDraft;
        }
        return;
      }
      if (update.kind !== 'success') return;
      const problem = sessionActionOutcomeProblem(operation, targetId, previousSessionId);
      if (problem !== null) {
        if (currentSessionStill(capture) && previousSessionId !== null) {
          link.rememberSessionDraft(previousSessionId, previousDraft, true);
        }
        link.setError(problem, link.snapshots.current?.revision ?? null);
        return;
      }
      archiveArmed.value = false;
    } catch (error) {
      if (!link.disposed) {
        // 会话生命周期回包丢失时无法确定目录变化，按全局未知保守锁定；不自动重发。
        link.markCommandUnknown(
          operation,
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        link.setError(describeThrownFailure(operation, error), null);
        if (currentSessionStill(capture)) {
          if (previousSessionId !== null) {
            link.rememberSessionDraft(previousSessionId, previousDraft, true);
          }
          link.draft.value = previousDraft;
        }
      }
    } finally {
      if (!link.disposed) {
        link.busy.value = false;
        link.focusComposer();
      }
    }
  }

  async function startNewSession(): Promise<void> {
    await runSessionAction('new_session', null, (expectation) => newSessionCommand(expectation));
  }

  async function switchToSession(id: string): Promise<void> {
    if (id === link.activeSessionId.value) return;
    await runSessionAction('switch_session', id, (expectation) =>
      switchSessionCommand(id, expectation),
    );
  }

  function requestArchiveSession(): void {
    if (link.busy.value || archiveBlockReason.value !== null) return;
    archiveArmed.value = true;
  }

  async function confirmArchiveSession(): Promise<void> {
    const id = link.activeSessionId.value;
    if (id === null) {
      archiveArmed.value = false;
      return;
    }
    archiveArmed.value = false;
    await runSessionAction('archive_session', id, (expectation) =>
      archiveSessionCommand(id, expectation),
    );
  }

  /** 显式整应用退出；与托盘共用宿主的全伙伴、全会话及管理稿确认链。 */
  async function requestQuit(): Promise<void> {
    if (link.disposed || link.snapshot.value === null || interactionLocked.value) return;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    const wasRevoked = link.revoked.value;
    const capturedDraft = link.draftSync;
    const capturedManagement = link.managementDraftSync;
    link.busy.value = true;
    link.clearError();
    try {
      // 先让本次输入触发的管理稿 watcher 登记版本，再等待宿主确认。
      await nextTick();
      if (!wasRevoked) {
        if (!(await capturedManagement.flush()) || !(await capturedDraft.flushLatest(link.draft.value))) {
          if (!link.disposed) link.setError('未保存内容尚未同步，退出已取消；请确认状态后重试。', null);
          return;
        }
      }
      if (link.disposed) return;
      if (
        !buddyMatches(buddyExpectationOf(link.snapshots.current), capturedBuddy) ||
        link.revoked.value !== wasRevoked ||
        capturedDraft !== link.draftSync || capturedManagement !== link.managementDraftSync ||
        (!wasRevoked && (!capturedManagement.isSynced || !capturedDraft.isSynced() ||
          capturedDraft.latestRequested !== link.draft.value))
      ) {
        link.setError('伙伴或未保存内容在同步期间变化，退出已取消；请重新操作。', null);
        return;
      }
      await invokeWindowCommand('quit', capturedBuddy);
    } catch {
      if (!link.disposed) link.setError('退出结果尚未确认。请检查退出提示或只读刷新状态，不会自动重试。', null);
    } finally {
      if (!link.disposed) link.busy.value = false;
    }
  }

  async function requestClose(): Promise<void> {
    if (link.busy.value || link.revoked.value || link.closeConfirmation.value) return;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    link.busy.value = true;
    link.clearError();
    try {
      if (!(await link.managementDraftSync.flush())) {
        if (!link.disposed) link.setError('管理编辑状态尚未同步，本次关闭已取消。', null);
        return;
      }
      if (!(await link.flushLatestDraft(link.draft.value))) {
        if (!link.disposed) link.setError('草稿尚未同步，本次关闭操作已取消。', null);
        return;
      }
      if (link.disposed) return;
      const latestBuddy = buddyExpectationOf(link.snapshots.current);
      if (!buddyMatches(latestBuddy, capturedBuddy)) {
        link.setError('伙伴在同步期间发生变化，本次关闭操作已取消。', null);
        return;
      }
      link.applyResponse(
        await dispatchPrototype(closeChatCommand(), latestBuddy),
        'close',
        null,
        capturedBuddy.expectedBuddyId,
      );
    } catch (error) {
      if (!link.disposed) {
        link.markCommandUnknown('close', 'ipc_reply_lost', null, capturedBuddy.expectedBuddyId);
        link.setError(describeThrownFailure('close', error), null);
      }
    } finally {
      if (!link.disposed) link.busy.value = false;
    }
  }

  async function resolveClose(discard: boolean): Promise<void> {
    if (link.busy.value) return;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    // 关闭确认绑定发起时的伙伴：切换后旧确认不得作用于新伙伴。
    // null 只表示「尚未绑定」：撤权是永久终态，撤权清场在每次快照应用的收口
    // 都会清掉绑定，且晚于同一次应用里的补绑；之后不再有应用把它补回来。
    // 若把 null 当成伙伴已变化，撤权期间的关闭/退出确认连取消都进不去。
    if (closeDialogBuddyId.value === null) {
      closeDialogBuddyId.value = capturedBuddy.expectedBuddyId;
    } else if (closeDialogBuddyId.value !== capturedBuddy.expectedBuddyId) {
      link.setError('关闭确认所属伙伴已变化，本次确认未执行；请重新读取状态。', null);
      return;
    }
    link.busy.value = true;
    link.clearError();
    try {
      link.applyResponse(
        await dispatchPrototype(
          confirmCloseCommand(discard, link.snapshot.value?.closeIntent ?? null),
          capturedBuddy,
        ),
        'confirm_close',
        null,
        capturedBuddy.expectedBuddyId,
      );
    } catch (error) {
      if (!link.disposed) {
        link.markCommandUnknown(
          'confirm_close',
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        link.setError(describeThrownFailure('confirm_close', error), null);
      }
    } finally {
      if (!link.disposed) link.busy.value = false;
    }
  }

  async function resolveManagementExit(discard: boolean): Promise<void> {
    if (link.busy.value) return;
    const exit = managementExitConfirmation.value;
    if (exit === null) return;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    if (!link.managementDraftSync.matchesScope(capturedBuddy)) {
      link.setError('管理编辑状态所属伙伴作用域已变化，本次退出处理未执行；请重新读取状态。', null);
      return;
    }
    link.busy.value = true;
    link.clearError();
    try {
      if (!(await link.managementDraftSync.flush()) || link.managementDraftSync.version !== exit.version) {
        link.setError('管理编辑已变化或尚未同步，请等待确认结束后再处理退出。', null);
        return;
      }
      const command = discard
        ? confirmManagementDiscardCommand(exit.version, exit.intent)
        : cancelManagementExitCommand(exit.version, exit.intent);
      link.applyResponse(
        await dispatchPrototype(command, capturedBuddy),
        'management_exit',
        null,
        capturedBuddy.expectedBuddyId,
      );
    } catch (error) {
      if (!link.disposed) {
        link.markCommandUnknown(
          'management_exit',
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        link.setError(describeThrownFailure('management_exit', error), null);
      }
    } finally {
      if (!link.disposed) link.busy.value = false;
    }
  }

  function requestRevoke(): void {
    if (canRequestRevoke.value) revokeArmed.value = true;
  }

  async function confirmRevoke(): Promise<void> {
    if (link.busy.value) return;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    link.busy.value = true;
    link.clearError();
    // 撤权前丢弃尚未派发的草稿，避免撤权后仍有 set_draft 排队发出。
    link.draftSync.discardPending();
    try {
      link.applyResponse(
        await dispatchPrototype(revokeCommand(), capturedBuddy),
        'revoke',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (link.snapshot.value?.revoked === true) {
        revokeArmed.value = false;
        return;
      }
      if (!link.disposed) {
        link.draft.value = displayDraft(link.snapshot.value);
        if (!link.draftSync.hasPendingWork) link.draftSync.adoptHostDraft(link.draft.value);
      }
    } catch (error) {
      if (!link.disposed) {
        link.markCommandUnknown(
          'revoke',
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        link.setError(describeThrownFailure('revoke', error), null);
        link.draft.value = displayDraft(link.snapshot.value);
      }
    } finally {
      if (!link.disposed) link.busy.value = false;
    }
  }

  Object.assign(link, {
    archiveArmed,
    revokeArmed,
    closeDialogBuddyId,
    interactionLocked,
    sendIsolationAllowed,
    managementExitConfirmation,
    canRequestRevoke,
    sendBlockade,
    archiveBlockReason,
    newSessionBlockReason,
    switchSessionBlockReason,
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
  });
}
