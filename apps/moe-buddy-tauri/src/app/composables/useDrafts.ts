import { ref } from 'vue';
import {
  buddyCatalogOf,
  buddyExpectationMatches,
  buddyExpectationOf,
} from '../../core/buddy';
import { DraftSyncQueue } from '../../core/draftSync';
import { PrototypeBoundaryError, describeThrownFailure } from '../../core/failure';
import { setDraftCommand } from '../../core/protocol';
import { displayDraft } from '../../core/projection';
import { sessionCatalogOf } from '../../core/session';
import { dispatchPrototype } from '../../platform/tauri';
import type {
  BuddyExpectation,
  PrototypeSnapshot,
  SessionExpectation,
  SnapshotResponse,
} from '../../core/types';
import type { MainViewLink } from './kernel';

/**
 * 草稿层：按伙伴×会话隔离的草稿缓存、丢弃水位、同步队列与作用域采纳。
 * 队列创建时绑定完整伙伴作用域；作用域切换、撤权清理与丢弃回执的语义
 * 与拆分前一致（见各函数注释）。
 */
export function useDrafts(link: MainViewLink): void {
  const draft = ref('');
  const composing = ref(false);
  let draftSyncEpoch = 0;
  /** 当前草稿队列绑定的完整伙伴 context（ID + 选择修订）；迟到回包按它复验。 */
  let draftSyncScope: BuddyExpectation = { ...link.buddyTarget };

  /**
   * 读取某会话的权威草稿修订，不用其他会话推进的全局修订代替。
   */
  function draftSessionRevision(
    current: PrototypeSnapshot | null,
    sessionId: string | null,
  ): number {
    if (current === null || sessionId === null) return 0;
    const sessions = current.chatDraft.sessions;
    const entry = sessions.find((session) => session.id === sessionId);
    return entry?.revision ?? 0;
  }

  function handleDraftSettled(
    text: string,
    response: SnapshotResponse | null,
    error: unknown,
  ): void {
    if (link.disposed) return;
    // 队列创建时绑定的完整伙伴 context，不能用“当前伙伴/当前修订”替换。
    const capturedScope = draftSyncScope;
    if (response !== null) {
      if (link.responseBuddyMismatch(response, capturedScope.expectedBuddyId)) {
        link.setError('收到其他伙伴的草稿回包，已忽略对当前伙伴的回填；当前草稿保留。', null);
        return;
      }
      if (link.responseCatalogMismatch(response, link.draftTarget)) {
        link.setError('收到其他会话的草稿回包，已忽略对当前会话的回填；当前草稿保留。', null);
        return;
      }
      if (link.sessionResponseIsStale(response, link.draftTarget)) {
        link.setError('收到较旧会话目录修订的草稿回包，已忽略回填；当前草稿保留。', null);
        return;
      }
      link.applyResponse(response, 'draft');
      // 宿主已接受这份正文：记录该伙伴该会话的权威草稿修订，之后的丢弃水位
      // 不能清掉晚于回执的已确认编辑。旧回包中的正文从未被写回本地。
      const targetId = link.draftTarget.expectedSessionId;
      if (targetId !== null) {
        link.buddyDrafts.markSynced(
          capturedScope.expectedBuddyId,
          targetId,
          text,
          draftSessionRevision(link.snapshots.current, targetId),
        );
      }
      return;
    }
    link.setError(describeThrownFailure('draft', error), null);
  }

  function createDraftSync(): DraftSyncQueue {
    const epoch = ++draftSyncEpoch;
    const scope: BuddyExpectation = { ...link.buddyTarget };
    draftSyncScope = scope;
    return new DraftSyncQueue({
      // 每个请求在派发时读取当前会话预期，但伙伴 context 必须是创建队列时捕获的
      // 完整值；同一伙伴的修订推进也不能让旧排队草稿改用新修订发出。
      dispatch: (text) => {
        const current = buddyExpectationOf(link.snapshots.current);
        if (!buddyExpectationMatches(current, scope)) {
          throw new PrototypeBoundaryError(
            'buddy_scope_changed',
            '草稿所属伙伴作用域已变化，本次草稿同步未执行',
          );
        }
        return dispatchPrototype(setDraftCommand(text, { ...link.draftTarget }), current);
      },
      onSettled: (text, response, error) => {
        if (epoch !== draftSyncEpoch) return;
        handleDraftSettled(text, response, error);
      },
    });
  }

  function rememberSessionDraft(
    sessionId: string,
    text: string,
    synced: boolean = link.draftSync.isSynced(),
    buddyId: string = link.buddyTarget.expectedBuddyId,
    current: PrototypeSnapshot | null = link.snapshot.value,
  ): void {
    link.buddyDrafts.remember(
      buddyId,
      sessionId,
      text,
      draftSessionRevision(current, sessionId),
      link.draftEditGeneration,
      synced,
    );
  }

  function rememberCurrentDraft(text: string): void {
    const id = link.activeSessionId.value;
    if (id === null) return;
    // 每次输入都是本地未同步代际；宿主确认后由 handleDraftSettled 提升。
    rememberSessionDraft(id, text, false);
  }

  /** 只保留当前注册表仍列出的伙伴作用域；撤权或坏快照直接清空。 */
  function pruneBuddyDrafts(current: PrototypeSnapshot | null): void {
    const catalog = buddyCatalogOf(current);
    if (catalog === null) {
      link.buddyDrafts.clear();
      link.buddyDiscardWatermarks.clear();
      return;
    }
    const keep = catalog.buddies.map((buddy) => buddy.id);
    keep.push(link.buddyTarget.expectedBuddyId);
    link.buddyDrafts.prune(keep);
    link.buddyDiscardWatermarks.prune(keep);
  }

  /**
   * 宿主快照的当前会话变化时：
   * - 先把旧会话草稿留在本伙伴本会话自己的槽位，绝不搬运到新会话；
   * - 停掉旧草稿队列（含尚未派发的输入），按新会话预期重建；
   * - 只恢复本伙伴新会话自己的草稿；没有则用宿主草稿，不伪造正文。
   */
  function adoptSessionScope(): void {
    const current = link.snapshots.current;
    const catalog = sessionCatalogOf(current);
    const next: SessionExpectation =
      catalog === null
        ? { expectedSessionId: null, expectedSessionsRevision: 0 }
        : {
            expectedSessionId: catalog.activeSessionId,
            expectedSessionsRevision: catalog.sessionsRevision,
          };
    const previousId = link.draftTarget.expectedSessionId;
    const changed = next.expectedSessionId !== previousId;
    link.draftTarget = next;
    if (!changed) return;
    // 会话作用域变化也是一次交互代际：此前派发的失败回包不得再回填旧稿。
    if (previousId !== null && !link.disposed) {
      // 记录旧会话自己的同步修订、本地编辑代际与是否已确认；未同步正文
      // 在之后收到该会话的丢弃水位时仍保留，不因切换被误清。
      rememberSessionDraft(previousId, draft.value, link.draftSync.isSynced());
    }
    link.draftEditGeneration += 1;
    link.draftSync.cancel();
    link.draftSync = createDraftSync();
    const stored =
      next.expectedSessionId === null
        ? null
        : link.buddyDrafts.recallEntry(link.buddyTarget.expectedBuddyId, next.expectedSessionId);
    // 空槽位不是“清稿回执”：宿主非空草稿仍优先，避免用本地空串覆盖权威正文。
    const restored = stored !== null && stored.text.length > 0 ? stored.text : null;
    const hostDraft = displayDraft(current);
    draft.value = restored !== null ? restored : hostDraft;
    if (
      !link.disposed &&
      restored !== null &&
      restored !== hostDraft &&
      !link.activeSessionArchived.value
    ) {
      // 恢复的是该会话自己的草稿；只同步草稿，不重发已结束或未知的请求。
      link.draftSync.enqueue(restored);
    }
  }

  /**
   * 消费应用发出的权威聊天草稿丢弃回执：
   * - 以 `chatDraft.sessions` 的每会话水位为准逐会话消费，其他会话编辑推进
   *   全局 revision 不会让本会话的旧回执失效；
   * - 水位按伙伴隔离，其他伙伴的编辑或丢弃不会让本伙伴的旧回执失效；
   * - 每会话水位独立幂等，漏收中间事件后仍按最新水位补清；
   * - 只清同步修订早于水位的已同步缓存；晚于水位的已确认编辑和未同步正文、
   *   其他会话草稿都保留；
   * - 清当前会话时同时失效旧草稿队列与编辑代际，旧回包不能再把已丢弃正文写回；
   * - 消费必须先于会话恢复入口，绝不能先自动 set_draft 再清。
   */
  function consumeChatDraftDiscard(current: PrototypeSnapshot | null): void {
    if (current === null || current.revoked) return;
    const buddyId = link.buddyTarget.expectedBuddyId;
    // 输入框当前代表的是 draftTarget 绑定的会话；同一快照可能已切换到别的
    // 会话，因此不能用目录里的新 active 判断输入框是否被丢弃。
    const composerId = link.draftTarget.expectedSessionId;
    const watermarks = new Map<string, number>();
    for (const session of current.chatDraft.sessions) {
      if (session.discardedRevision === null) continue;
      const known = watermarks.get(session.id) ?? 0;
      if (session.discardedRevision > known) watermarks.set(session.id, session.discardedRevision);
    }
    if (watermarks.size === 0) return;
    const composerUnsynced = composerId !== null && !link.draftSync.isSynced();
    let composerDiscarded = false;
    for (const [sessionId, watermark] of watermarks) {
      const consumed = link.buddyDiscardWatermarks.get(buddyId, sessionId);
      if (watermark <= consumed) continue;
      link.buddyDiscardWatermarks.raise(buddyId, sessionId, watermark);
      const entry = link.buddyDrafts.peek(buddyId, sessionId);
      if (entry === null) {
        // 输入框没有缓存（例如超长正文未另存副本）：未同步正文仍保留。
        if (sessionId === composerId && !composerUnsynced) composerDiscarded = true;
        continue;
      }
      // 已确认编辑的同步修订晚于丢弃水位：该正文晚于丢弃产生，必须保留。
      if (entry.revision >= watermark) continue;
      // 更新但尚未同步的正文不是宿主丢弃的对象，保留本地工作副本。
      if (!entry.synced) continue;
      link.buddyDrafts.forget(buddyId, sessionId);
      if (sessionId === composerId) composerDiscarded = true;
    }
    if (!composerDiscarded) return;
    // 不直接取当前快照的 chat.draft：该快照可能已属于下一会话，会把别的
    // 会话正文写回旧会话缓存。先清空并用新队列接管，恢复/对账随后决定正文。
    link.draftEditGeneration += 1;
    link.draftSync.cancel();
    link.draftSync = createDraftSync();
    draft.value = '';
  }

  function reconcileDraft(): void {
    if (link.snapshot.value?.revoked === true) {
      link.draftSync.cancel();
      draft.value = '';
      link.revokeArmed.value = false;
      return;
    }
    // 输入法组合期间本地文本仍在变化，不能拿宿主旧草稿覆盖。
    if (composing.value || !link.draftSync.isSynced()) return;
    const hostDraft = displayDraft(link.snapshot.value);
    if (draft.value !== hostDraft) draft.value = hostDraft;
    link.draftSync.adoptHostDraft(hostDraft);
    const id = link.activeSessionId.value;
    if (id !== null) {
      // 已与宿主对齐的正文记录本伙伴本会话的权威修订，后续丢弃水位不能清它。
      link.buddyDrafts.markSynced(
        link.buddyTarget.expectedBuddyId,
        id,
        hostDraft,
        draftSessionRevision(link.snapshot.value, id),
      );
    }
  }

  function onDraftInput(event: Event): void {
    const target = event.target as HTMLTextAreaElement;
    const inputEvent = event as InputEvent;
    if (composing.value || inputEvent.isComposing) return;
    draft.value = target.value;
    link.draftEditGeneration += 1;
    rememberCurrentDraft(target.value);
    link.draftSync.enqueue(target.value);
  }

  function onCompositionStart(): void {
    composing.value = true;
  }

  function onCompositionEnd(event: CompositionEvent): void {
    composing.value = false;
    const target = event.target as HTMLTextAreaElement;
    draft.value = target.value;
    link.draftEditGeneration += 1;
    rememberCurrentDraft(target.value);
    link.draftSync.enqueue(target.value);
  }

  /**
   * 同一伙伴仅选择修订推进时由伙伴层调用：取消旧队列、保稿重建。
   * 旧修订下在途/待发的正文不得自动改用新修订重发，但输入框里尚未确认的
   * 本地正文必须保留，等用户下一次编辑。
   */
  function recreateDraftSync(retainUnsynced: string | null): void {
    link.draftSync.cancel();
    link.draftSync = createDraftSync();
    if (retainUnsynced !== null) link.draftSync.retainUnsynced(retainUnsynced);
  }

  Object.assign(link, {
    draft,
    composing,
    adoptSessionScope,
    reconcileDraft,
    consumeChatDraftDiscard,
    pruneBuddyDrafts,
    rememberSessionDraft,
    rememberCurrentDraft,
    flushLatestDraft: (text: string) => link.draftSync.flushLatest(text),
    createDraftSync,
    recreateDraftSync,
    handleDraftSettled,
    onDraftInput,
    onCompositionStart,
    onCompositionEnd,
  });

  // 挂载时即建立绑定当前伙伴作用域的首个草稿队列（与拆分前的 setup 初始化一致）。
  link.draftSync = createDraftSync();
}
