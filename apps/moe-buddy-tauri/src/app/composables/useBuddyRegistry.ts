import { computed, reactive, ref } from 'vue';
import {
  BUDDY_REGISTRY_MAX,
  buddyCatalogOf,
  buddyCommitMatchesIntent,
  buddyExpectationMatches,
  buddyExpectationOf,
  buddyLabelProblem,
  buddyPersonaProblem,
  isSafeBuddyId,
} from '../../core/buddy';
import {
  ManagementDraftSync,
} from '../../core/managementDraftSync';
import { describeThrownFailure, PrototypeBoundaryError } from '../../core/failure';
import {
  createBuddyCommand,
  renameBuddyCommand,
  switchBuddyCommand,
  type DispatchCommand,
} from '../../core/protocol';
import { PAGE_PANELS } from '../pages/registry';
import { dispatchPrototype, updateManagementDraftState } from '../../platform/tauri';
import type { ManagementDraftKind } from '../../core/types';
import type { BuddyExpectation, PrototypeSnapshot } from '../../core/types';
import type { MainViewLink } from './kernel';

/**
 * 伙伴注册表层：创建/切换/改名编排、管理编辑同步队列与作用域采纳。
 * 伙伴作用域代际、表单捕获证据与 buddyCommit 消费语义与拆分前一致。
 */
export function useBuddyRegistry(link: MainViewLink): void {
  const buddyNotice = ref<string | null>(null);
  const buddyError = ref<string | null>(null);
  const buddyCreateOpen = ref(false);
  const buddyRenameOpen = ref(false);
  const buddyForm = reactive({ label: '', persona: '' });
  const buddyRenameLabel = ref('');
  /** 管理同步状态变化时推进，让依赖它的只读界面重新求值。 */
  const managementSyncRevision = ref(0);

  /**
   * 管理编辑同步实例绑定**完整伙伴作用域**（ID + 选择修订）。派发只使用创建时
   * 捕获的作用域，绝不在这里重新读取“当前上下文”：否则排队中的旧编辑会在选择
   * 修订推进后拿到新修订。修订推进时由 `adoptBuddyScope` 取消旧实例并用新作用域
   * 重建；旧实例既不再派发也不再采纳迟到回执。
   * 种类是必填同步载荷，回执仍只有 `{ version, dirty }`。
   */
  function createManagementDraftSync(): ManagementDraftSync {
    const scope = link.buddyTarget;
    return new ManagementDraftSync(
      scope,
      async (version, dirty, kind) => {
        const current = buddyExpectationOf(link.snapshots.current);
        if (!buddyExpectationMatches(current, scope)) {
          throw new PrototypeBoundaryError(
            'buddy_scope_changed',
            '管理编辑状态所属伙伴作用域已变化，本次同步未执行',
          );
        }
        return updateManagementDraftState(version, dirty, kind, scope);
      },
      () => {
        if (!link.disposed && link.snapshots.current?.revoked !== true) {
          link.setError('管理编辑状态未能确认同步，退出保护仍待确认。', null);
        }
      },
      () => {
        managementSyncRevision.value += 1;
      },
    );
  }

  /** 创建/改名的本地可见编辑；打开空表单本身不构成 dirty。 */
  const buddyCreateDirty = computed(
    () => buddyCreateOpen.value && (buddyForm.label.length > 0 || buddyForm.persona.length > 0),
  );
  const buddyRenameDirty = computed(
    () =>
      buddyRenameOpen.value &&
      link.activeBuddy.value !== null &&
      buddyRenameLabel.value !== link.activeBuddy.value.label,
  );
  const managementFormDirty = computed(() => buddyCreateDirty.value || buddyRenameDirty.value);
  const managementSync = computed(() => {
    // 读取修订让同步器的异步回执也能使依赖方重新求值。
    void managementSyncRevision.value;
    return {
      version: link.managementDraftSync.version,
      dirty: link.managementDraftSync.dirty,
      kind: link.managementDraftSync.kind,
      synced: link.managementDraftSync.isSynced,
    };
  });

  /**
   * 本地受保护管理草稿的单一来源：同一时刻只允许一个种类处于 dirty。
   * 表单打开空内容时回到 none，与冻结契约 `dirty=false 只能是 none` 一致。
   */
  const managementDraftIntent = computed<{
    kind: ManagementDraftKind;
    dirty: boolean;
  }>(() => {
    if (buddyCreateDirty.value) return { kind: 'buddy_create', dirty: true };
    if (buddyRenameDirty.value) return { kind: 'buddy_rename', dirty: true };
    if (link.panelDirty.value) return { kind: 'general', dirty: true };
    return { kind: 'none', dirty: false };
  });

  /** 所有会改变管理编辑信号的本地值；用于区分真实编辑与回包基线刷新。 */
  const managementDraftSignal = computed(() =>
    JSON.stringify([
      buddyCreateOpen.value,
      buddyForm.label,
      buddyForm.persona,
      buddyRenameOpen.value,
      buddyRenameLabel.value,
      link.activePanel.value,
      link.modelForm.endpoint,
      link.modelForm.model,
      link.modelForm.persona,
      link.modelForm.allowTransmission,
      link.modelForm.apiKeyInput,
      link.modelForm.clearApiKey,
      link.modelForm.transmissionTouched,
      // 应用连接表单与连接用途表单同属 presets 面板的受保护管理草稿。
      link.connectionEditorOpen.value,
      link.connectionDraftRevision.value,
      link.connectionForm.id,
      link.connectionForm.name,
      link.connectionForm.protocol,
      link.connectionForm.endpoint,
      link.connectionForm.endpointKind,
      link.connectionForm.apiKeyInput,
      link.connectionForm.clearApiKey,
      link.usageEditorMode.value,
      link.usageForm.connectionId,
      link.usageForm.model,
      link.usageForm.persona,
      link.usageForm.allowTransmission,
      link.usageForm.parameters.map((draft) => `${draft.name}:${draft.enabled ? draft.text : ''}`),
      link.memoryEdit.value?.id ?? '',
      link.memoryEdit.value?.revision ?? 0,
      link.memoryDraft.value,
      link.rememberDraft.value,
    ]),
  );

  /** 管理面板、伙伴表单、同步器与权威 dirty 位都阻止伙伴作用域变化。 */
  const managementDirty = computed(
    () =>
      managementFormDirty.value ||
      link.panelDirty.value ||
      managementSync.value.dirty ||
      link.snapshot.value?.managementDraft.dirty === true,
  );

  /**
   * 不涉及管理草稿的共同前置：连接、授权、注册表、在途执行与全局未知。
   * 创建/改名会单独放行自己的表单种类。
   */
  const baseBuddyBlockReason = computed<string | null>(() => {
    if (link.connectionState.value !== 'ready' || link.snapshot.value === null) {
      return '尚未连接桌面应用。';
    }
    if (link.revoked.value) return '授权已撤回，没有可用的伙伴注册表。';
    if (!link.buddyCatalogAvailable.value) {
      return '应用尚未提供伙伴注册表与选择状态，无法安全创建、切换或改名伙伴。';
    }
    if (link.closeConfirmation.value || link.managementExitConfirmation.value !== null) {
      return '关闭/退出确认处理中，暂不能变更伙伴。';
    }
    if (link.revokeArmed.value) return '撤回授权确认处理中，暂不能变更伙伴。';
    if (link.busy.value) return '当前有未完成的操作，暂不能变更伙伴。';
    if (link.panelBusy.value) return '管理面板操作尚未确认，暂不能变更伙伴。';
    if (link.sessionSendingInFlight.value) {
      return '当前会话仍有在途发送，尚未确认结束，暂不能变更伙伴。';
    }
    if (link.globalUnknown.value) {
      return `存在未确认的${link.unknownOperationLabel.value ?? '全局副作用'}操作；变更伙伴不能解除记忆、配置、存储、撤权等未知锁。`;
    }
    return null;
  });

  /** 创建/改名只放行自己种类且已精确同步的表单，其他编辑仍阻止。 */
  function buddyFormBlockReason(kind: 'buddy_create' | 'buddy_rename'): string | null {
    if (link.panelDirty.value) {
      return '管理面板有未保存编辑；请先保存或显式放弃后再使用伙伴表单。';
    }
    const intent = managementDraftIntent.value;
    if (intent.dirty && intent.kind !== kind) {
      return '另一份伙伴表单有未保存编辑；请先保存或取消后再打开当前表单。';
    }
    if (intent.dirty) {
      const sync = managementSync.value;
      if (!sync.dirty || sync.kind !== kind) {
        return '伙伴表单尚未同步，暂不能保存。';
      }
      if (!sync.synced) {
        return '伙伴表单的退出保护状态尚未同步，暂不能保存。';
      }
    } else if (managementSync.value.dirty) {
      return '存在尚未确认的管理草稿状态；请先重新读取最新状态。';
    }
    return null;
  }

  /**
   * 切换伙伴：拒绝任何未保存管理稿（面板、创建、改名或未确认同步）。
   * 创建/改名各自的保存不走这里，避免自己的表单反过来阻止提交。
   */
  const buddyActionBlockReason = computed<string | null>(() => {
    const base = baseBuddyBlockReason.value;
    if (base !== null) return base;
    if (managementDirty.value) {
      return '管理面板或伙伴表单有未保存编辑或尚未确认的编辑状态；请先保存或显式放弃后再变更伙伴。';
    }
    if (!managementSync.value.synced) {
      return '管理编辑状态尚未同步，暂不能变更伙伴。';
    }
    return null;
  });

  /** 新建伙伴额外要求注册表未满；上限由受信服务裁决，界面只提前说明。 */
  const createBuddyBlockReason = computed<string | null>(() => {
    const base = baseBuddyBlockReason.value;
    if (base !== null) return base;
    const form = buddyFormBlockReason('buddy_create');
    if (form !== null) return form;
    if (link.buddies.value.length >= BUDDY_REGISTRY_MAX) {
      return `首批最多 ${BUDDY_REGISTRY_MAX} 个伙伴；暂不提供删除入口。`;
    }
    return null;
  });

  /** 改名要求存在受信活动伙伴，且只放行改名表单自己的精确版本。 */
  const renameBuddyBlockReason = computed<string | null>(() => {
    const base = baseBuddyBlockReason.value;
    if (base !== null) return base;
    if (link.activeBuddy.value === null) return '尚未确认活动伙伴，无法改名。';
    return buddyFormBlockReason('buddy_rename');
  });

  /**
   * 伙伴动作的恢复凭据：派发时的伙伴、注册表修订、作用域代际与本地编辑代际。
   * 只比较 ID 不够：同 ID 新修订、切换后继续编辑、撤权都必须拒绝恢复旧稿。
   */
  interface BuddyActionCapture {
    expectedBuddyId: string;
    expectedBuddiesRevision: number;
    generation: number;
    draftEditGeneration: number;
  }

  function currentBuddyStill(capture: BuddyActionCapture): boolean {
    if (link.disposed || link.snapshots.current?.revoked === true) return false;
    if (link.buddyScopeGeneration !== capture.generation) return false;
    if (link.draftEditGeneration !== capture.draftEditGeneration) return false;
    const current = buddyExpectationOf(link.snapshots.current);
    // 只比较伙伴 ID 不够：同 ID 的选择修订变化或 A→B→A 都必须拒绝旧稿恢复。
    return (
      current.expectedBuddyId === capture.expectedBuddyId &&
      current.expectedBuddiesRevision === capture.expectedBuddiesRevision
    );
  }

  /** 成功回包也必须符合本次动作语义，否则如实报未确认，不伪造选择或身份。 */
  function buddyActionOutcomeProblem(
    operation: 'create_buddy' | 'switch_buddy' | 'rename_buddy',
    targetId: string | null,
    previousBuddyId: string,
    previousRevision: number,
    previousProfileRevision: number | null,
  ): string | null {
    const catalog = buddyCatalogOf(link.snapshots.current);
    if (catalog === null) return null;
    if (operation === 'create_buddy' || operation === 'switch_buddy') {
      if (catalog.activeBuddyId === null) {
        return '应用未返回活动伙伴，未确认本次操作。';
      }
      if (operation === 'create_buddy' && catalog.activeBuddyId === previousBuddyId) {
        return '应用未切换到新伙伴，未确认本次新建。';
      }
      if (operation === 'switch_buddy' && catalog.activeBuddyId !== targetId) {
        return '应用未切换到所选伙伴，请重新读取状态后再操作。';
      }
      if (catalog.buddiesRevision <= previousRevision) {
        return '伙伴列表未更新，未确认本次操作。';
      }
      return null;
    }
    if (catalog.activeBuddyId !== previousBuddyId) {
      return '改名后当前伙伴发生变化，请重新读取状态。';
    }
    const target = catalog.buddies.find((buddy) => buddy.id === targetId);
    if (target === undefined) {
      return '应用未返回被改名的伙伴，请重新读取状态。';
    }
    if (previousProfileRevision !== null && target.profileRevision <= previousProfileRevision) {
      return '伙伴档案版本未推进，未确认本次改名。';
    }
    if (catalog.buddiesRevision <= previousRevision) {
      return '伙伴列表未更新，未确认本次改名。';
    }
    return null;
  }

  /** 提交时捕获的表单快照；回包到达后用于判断是否出现新编辑。 */
  interface BuddyFormCapture {
    createOpen: boolean;
    label: string;
    persona: string;
    renameOpen: boolean;
    renameLabel: string;
  }

  function captureBuddyForm(): BuddyFormCapture {
    return {
      createOpen: buddyCreateOpen.value,
      label: buddyForm.label,
      persona: buddyForm.persona,
      renameOpen: buddyRenameOpen.value,
      renameLabel: buddyRenameLabel.value,
    };
  }

  function buddyFormsDiffer(a: BuddyFormCapture, b: BuddyFormCapture): boolean {
    return (
      a.createOpen !== b.createOpen ||
      a.label !== b.label ||
      a.persona !== b.persona ||
      a.renameOpen !== b.renameOpen ||
      a.renameLabel !== b.renameLabel
    );
  }

  /**
   * 成功提交后只在宿主已把管理草稿消费为 clean/none 且版本不旧于提交版本时
   * 才撤掉表单保护。宿主仍报告 dirty 或更旧版本时保留表单并如实报告。
   */
  function managementDraftConsumed(version: number): boolean {
    const draft = link.snapshot.value?.managementDraft;
    if (draft === undefined || draft === null) return false;
    if (draft.dirty || draft.kind !== 'none' || draft.version < version) return false;
    return link.managementDraftSync.adopt(draft, link.buddyTarget);
  }

  /** 提交后用户已把表单完全关闭/清空时，没有需要保留的本地新编辑。 */
  function buddyFormBlank(intent: BuddyCommitIntent): boolean {
    if (intent.kind === 'create_buddy') {
      return (
        !buddyCreateOpen.value &&
        buddyForm.label.length === 0 &&
        buddyForm.persona.length === 0
      );
    }
    if (intent.kind === 'rename_buddy') {
      return !buddyRenameOpen.value && buddyRenameLabel.value.length === 0;
    }
    return true;
  }

  /**
   * 伙伴创建/改名/切换发起时捕获的完整证据。事件与调用回复走同一份证据：
   * - 只有动作、发起伙伴、发起修订、管理版本都匹配的 `buddyCommit` 才能消费；
   * - 表单是否清除由**本地编辑代际**决定：表单正文/信号或管理版本在提交后推进时
   *   只确认已提交版本，提交后新增的名称/人设保留为新的未提交稿；
   * - 事件先到与回复先到共用同一消费路径，重复事件/重复回复不能再次清稿；
   * - 更新稿在作用域切换后仍归属新作用域并重新登记退出保护，不自动应用到另一伙伴。
   */
  interface BuddyCommitIntent {
    kind: 'create_buddy' | 'switch_buddy' | 'rename_buddy';
    fromBuddyId: string;
    fromRevision: number;
    managementVersion: number;
    submittedForm: BuddyFormCapture;
    submittedSignal: string;
    submittedSync: ManagementDraftSync;
    submittedSyncVersion: number;
    applied: boolean;
    newerEdits: boolean;
    preservedForm: boolean;
    formSettled: boolean;
    protectionRecorded: boolean;
  }
  let buddyCommitIntent: BuddyCommitIntent | null = null;

  /**
   * 消费与本次伙伴动作精确匹配的 `buddyCommit`。事件先到、回复先到和回复丢失后
   * 重读都走这里，避免两个入口对表单做不同处理：
   * - 匹配后本次意图只消费一次，重复事件/重复回复不再清稿；
   * - 提交后的新编辑（正文、管理信号、管理版本任一推进）只确认旧保存，
   *   保留新稿并让 `adoptBuddyScope` 重新登记保护；
   * - 没有新编辑且宿主已按精确版本消费管理草稿时才撤表单，否则保留并如实报告。
   */
  function consumeCommittedBuddyAction(current: PrototypeSnapshot | null): void {
    const intent = buddyCommitIntent;
    if (intent === null || intent.applied || current === null || current.revoked) return;
    if (!buddyCommitMatchesIntent(intent, current.buddyCommit)) return;
    intent.applied = true;
    // 该回执证明本次伙伴动作已完成，先按发起伙伴收口对应 Unknown。
    if (link.unconfirmedOperation === intent.kind) {
      link.commandLock.confirmScoped(intent.kind, intent.fromBuddyId, null);
      if (!link.commandLock.locked) link.unconfirmedOperation = null;
      link.syncCommandUnconfirmed();
    }
    if (intent.kind === 'switch_buddy') {
      intent.formSettled = true;
      return;
    }
    const formBlank = buddyFormBlank(intent);
    intent.newerEdits = !formBlank && (
      intent.submittedSync.version !== intent.submittedSyncVersion ||
      managementDraftSignal.value !== intent.submittedSignal ||
      buddyFormsDiffer(captureBuddyForm(), intent.submittedForm)
    );
    if (!intent.newerEdits && managementDraftConsumed(intent.managementVersion)) {
      clearConsumedBuddyForm(intent);
      intent.formSettled = true;
      return;
    }
    // 有新编辑或宿主尚未按精确版本消费：保留正文，交给作用域采纳时重新登记保护。
    intent.preservedForm = true;
    intent.formSettled = false;
  }

  /** 只清除本次已确认消费的表单，不碰其他字段或另一份表单。 */
  function clearConsumedBuddyForm(intent: BuddyCommitIntent): void {
    if (intent.kind === 'create_buddy') {
      if (buddyCreateOpen.value) {
        buddyCreateOpen.value = false;
        buddyForm.label = '';
        buddyForm.persona = '';
      }
    } else if (intent.kind === 'rename_buddy') {
      if (buddyRenameOpen.value) {
        buddyRenameOpen.value = false;
        buddyRenameLabel.value = '';
      }
    }
    link.lastManagementDraftSignal = managementDraftSignal.value;
  }

  /**
   * 作用域变化是否来自本次尚未结算的伙伴提交。仅用于避免在确认期间清掉
   * 创建/改名表单；不把表单内容自动提交或复制到另一伙伴。
   */
  function pendingBuddyCommitChangesScope(
    previous: PrototypeSnapshot | null,
    current: PrototypeSnapshot | null,
  ): boolean {
    const intent = buddyCommitIntent;
    if (intent === null || intent.kind === 'switch_buddy' || current === null || current.revoked) {
      return false;
    }
    if (intent.applied) return intent.preservedForm;
    const next = buddyExpectationOf(current);
    if (intent.kind === 'create_buddy') {
      if (next.expectedBuddyId === intent.fromBuddyId) return false;
      // 未收到匹配回执时只保护“刚出现的新伙伴”，不把旧表单带到一个已存在的
      // 其他伙伴；否则无法证明这次作用域变化来自本次创建。
      const catalog = buddyCatalogOf(previous);
      return catalog === null || !catalog.buddies.some((buddy) => buddy.id === next.expectedBuddyId);
    }
    return next.expectedBuddyId === intent.fromBuddyId;
  }

  /**
   * 作用域切换后，保留的更新稿仍属于用户当前编辑的伙伴：在新作用域重新登记
   * dirty/种类，恢复退出保护；不自动派发保存，也不把正文搬到另一伙伴。
   */
  function recordPreservedBuddyCommitForm(): void {
    const intent = buddyCommitIntent;
    if (intent === null || !intent.preservedForm || intent.protectionRecorded) return;
    intent.protectionRecorded = true;
    const desired = managementDraftIntent.value;
    if (desired.dirty) {
      if (!link.managementDraftSync.record(desired.dirty, desired.kind, link.buddyTarget)) {
        link.setError('更新后的伙伴表单无法重新登记退出保护；请重新读取最新状态后再保存。', null);
      }
    }
    link.lastManagementDraftSignal = managementDraftSignal.value;
  }

  /** 清空创建/改名表单但不推进管理版本；由显式丢弃与撤权清场调用。 */
  function rememberSessionDraft(
    sessionId: string,
    text: string,
    synced?: boolean,
    buddyId?: string,
    current?: PrototypeSnapshot | null,
  ): void {
    link.rememberSessionDraft(sessionId, text, synced, buddyId, current);
  }

  function clearBuddyFormDrafts(): void {
    buddyCommitIntent = null;
    buddyCreateOpen.value = false;
    buddyRenameOpen.value = false;
    buddyForm.label = '';
    buddyForm.persona = '';
    buddyRenameLabel.value = '';
    buddyError.value = null;
  }

  function recordManagementSignalBaseline(): void {
    link.lastManagementDraftSignal = managementDraftSignal.value;
  }

  /**
   * 宿主注册表的活动伙伴变化时：
   * - 先把旧伙伴输入框正文留在旧伙伴自己的槽位，绝不搬运到新伙伴；
   * - 推进伙伴/草稿交互代际，取消并重建绑定新伙伴的草稿与管理同步队列；
   * - 清空只属于旧伙伴的面板、API Key 输入、管理编辑与确认缓存；
   * - 随后只从新伙伴自己的宿主快照恢复，不自动回填旧伙伴的任何正文或凭据。
   *
   * 同一伙伴的选择修订推进也视为作用域变化（A→B→A 不能只看 ID）：
   * - 旧的管理同步队列可能仍持有按旧修订记录的编辑，必须取消，不能给旧编辑
   *   换上新修订；取消只丢弃队列状态，不触碰当前表单正文；
   * - 用新修订重建管理同步并采纳宿主权威状态（有证据的受控协调）；在用户于新
   *   作用域重新编辑之前不再自动补发旧编辑；
   * - 推进作用域代际，让旧修订下在途的模型/记忆/诊断回填失去资格；
   * - 聊天草稿按会话归属，不随伙伴选择修订失效；其回填与恢复仍按会话目录修订复验。
   */
  function adoptBuddyScope(previousSnapshot: PrototypeSnapshot | null): void {
    const current = link.snapshots.current;
    const next = buddyExpectationOf(current);
    const previousId = link.buddyTarget.expectedBuddyId;
    if (buddyExpectationMatches(next, link.buddyTarget)) {
      return;
    }
    // 本次作用域变化若来自正在确认的创建/改名提交，不能先清掉提交后新增的
    // 名称/人设；是否清稿统一由 buddyCommit/本地编辑代际消费决定。
    const preserveCommittedForm = pendingBuddyCommitChangesScope(previousSnapshot, current);
    if (next.expectedBuddyId === previousId) {
      // 同一伙伴、仅选择修订推进：取消旧队列，保稿重建并采纳宿主当前状态。
      const hasUnsyncedDraft = !link.draftSync.isSynced();
      const retainedDraft = link.draft.value;
      link.buddyTarget = next;
      link.buddyScopeGeneration += 1;
      link.draftEditGeneration += 1;
      link.recreateDraftSync(hasUnsyncedDraft ? retainedDraft : null);
      rebuildManagementDraftSync();
      if (current !== null) {
        link.managementDraftSync.adopt(current.managementDraft, next);
      }
      // 修订推进不是新编辑：把当前信号记为基线，等用户真正改动时再按新作用域记录。
      link.lastManagementDraftSignal = managementDraftSignal.value;
      if (preserveCommittedForm) recordPreservedBuddyCommitForm();
      return;
    }
    if (!link.disposed && link.draftTarget.expectedSessionId !== null) {
      rememberSessionDraft(
        link.draftTarget.expectedSessionId,
        link.draft.value,
        link.draftSync.isSynced(),
        previousId,
        previousSnapshot,
      );
    }
    link.buddyScopeGeneration += 1;
    link.draftEditGeneration += 1;
    link.draftSync.cancel();
    link.buddyTarget = next;
    // 撤权/释放后原伙伴作用域关闭：未知锁随作用域迁移，绝不把撤权当成已收口。
    if (next.expectedBuddyId === '') {
      link.commandLock.migrateGlobalUnknown(previousId, next.expectedBuddyId);
    }
    // 旧实例的排队同步不得落到新伙伴；旧实例自身的回包也不再被采纳。
    rebuildManagementDraftSync();
    // 结束旧伙伴的会话作用域；恢复交给 adoptSessionScope 只读新伙伴的槽位。
    link.draftTarget = { expectedSessionId: null, expectedSessionsRevision: 0 };
    link.draftSync = link.createDraftSync();
    link.draft.value = '';
    // 面板与管理编辑属于旧伙伴：直接结束，不把未保存内容或 API Key 带入新伙伴。
    link.activePanel.value = null;
    if (PAGE_PANELS[link.activePage.value] !== null) link.activePage.value = 'chat';
    link.pendingPanelLeave.value = null;
    link.pendingLeavePage.value = null;
    link.pendingLeaveLabel.value = null;
    link.panelGuard.cancel();
    link.panelNotice.value = null;
    link.resetPanelMemoryState();
    link.discardPanelDrafts();
    link.syncModelForm(true);
    if (!preserveCommittedForm && previousId !== '') {
      // 只有真正的伙伴作用域切换才清表单；从未知的空作用域（首次挂载或重读）
      // 采纳首个注册表时保留创建/改名草稿与打开状态，不因重读丢稿。
      buddyCreateOpen.value = false;
      buddyRenameOpen.value = false;
      buddyForm.label = '';
      buddyForm.persona = '';
      buddyRenameLabel.value = '';
    }
    buddyNotice.value = null;
    buddyError.value = null;
    link.archiveArmed.value = false;
    link.pruneBuddyDrafts(current);
    if (current !== null) {
      link.managementDraftSync.adopt(current.managementDraft, next);
    }
    // 作用域切换后以新的已记录信号为基线：清场不是新编辑，不能再推进保护版本。
    link.lastManagementDraftSignal = managementDraftSignal.value;
    if (preserveCommittedForm) recordPreservedBuddyCommitForm();
  }

  /**
   * 创建/切换/改名共用流程：先确认没有未保存管理编辑与在途发送，再同步草稿，
   * 成功后才派发；失败或回包丢失都保留原选择、原草稿与 API Key 输入，不自动重发。
   * 创建/改名提交只消费与发起时同伙伴、同选择修订、同种类且精确版本的表单。
   */
  async function runBuddyAction(
    operation: 'create_buddy' | 'switch_buddy' | 'rename_buddy',
    targetId: string | null,
    previousProfileRevision: number | null,
    expectedKind: 'buddy_create' | 'buddy_rename' | null,
    build: (context: BuddyExpectation, managementDraftVersion: number) => DispatchCommand,
    onConsumed: (() => void) | null = null,
  ): Promise<boolean> {
    if (link.busy.value) return false;
    const block =
      operation === 'create_buddy'
        ? createBuddyBlockReason.value
        : operation === 'rename_buddy'
          ? renameBuddyBlockReason.value
          : buddyActionBlockReason.value;
    if (block !== null) {
      buddyError.value = block;
      return false;
    }
    // 首次点击即冻结完整伙伴 context（ID + 选择修订）。之后每个同步等待边界
    // 都只与它比较；等待期间推进到 r5 时必须取消本次操作，不能拿 r5 重新派发
    // 一个在 r4 下发起的意图。
    const firstClick = buddyExpectationOf(link.snapshots.current);
    const firstClickScopeGeneration = link.buddyScopeGeneration;
    const previousBuddyId = firstClick.expectedBuddyId;
    const actionContextStill = (): boolean =>
      !link.disposed &&
      link.buddyScopeGeneration === firstClickScopeGeneration &&
      buddyExpectationMatches(buddyExpectationOf(link.snapshots.current), firstClick);
    // 正文由点击入口同步捕获；它的表单快照和保护版本也必须在首次 await 前固定。
    // 等待同步期间出现新编辑时取消旧提交，不能用新版本替旧正文签收。
    const submittedSync = link.managementDraftSync;
    const submittedScopeGeneration = firstClickScopeGeneration;
    const submittedForm = captureBuddyForm();
    const submittedSignal = managementDraftSignal.value;
    const firstManagementVersion = submittedSync.version;
    const submittedFormStill = (): boolean =>
      link.managementDraftSync === submittedSync &&
      link.managementDraftSync.version === firstManagementVersion &&
      managementDraftSignal.value === submittedSignal &&
      !buddyFormsDiffer(captureBuddyForm(), submittedForm);
    if (expectedKind !== null && (!submittedSync.dirty || submittedSync.kind !== expectedKind)) {
      buddyError.value = '伙伴表单尚未同步为待提交状态，本次保存已取消；表单已保留。';
      return false;
    }
    const previousSessionId = link.activeSessionId.value;
    let previousDraft = link.draft.value;
    if (previousSessionId !== null) rememberSessionDraft(previousSessionId, previousDraft);

    // 草稿同步成功后才能切换/创建；失败保留原选择和文本。
    if (!link.activeSessionArchived.value) {
      const synced = await link.flushLatestDraft(link.draft.value);
      if (link.disposed) return false;
      if (!synced) {
        link.setError('草稿尚未同步，本次伙伴操作已取消；草稿已保留。', null);
        return false;
      }
    }
    if (link.disposed) return false;
    if (!actionContextStill()) {
      link.setError('伙伴上下文在草稿同步期间发生变化，本次操作已取消；草稿与表单已保留。', null);
      return false;
    }
    if (expectedKind !== null && !submittedFormStill()) {
      link.setError('等待同步期间表单有新编辑，本次保存已取消；新稿已保留。', null);
      return false;
    }
    // 管理编辑状态也必须已确认同步；界面不能用未保存编辑绕过退出保护。
    if (!(await link.managementDraftSync.flush())) {
      if (!link.disposed) link.setError('管理编辑状态尚未同步，本次伙伴操作已取消。', null);
      return false;
    }
    if (link.disposed) return false;
    if (!actionContextStill()) {
      link.setError('伙伴上下文在管理编辑同步期间发生变化，本次操作已取消；草稿与表单已保留。', null);
      return false;
    }
    let managementDraftVersion = 0;
    if (expectedKind !== null) {
      if (
        !submittedFormStill() ||
        link.buddyScopeGeneration !== submittedScopeGeneration ||
        !link.managementDraftSync.dirty ||
        link.managementDraftSync.kind !== expectedKind ||
        !link.managementDraftSync.isSynced
      ) {
        link.setError('伙伴表单在同步期间发生变化，本次保存已取消；表单已保留。', null);
        return false;
      }
      managementDraftVersion = firstManagementVersion;
    }
    previousDraft = link.draft.value;
    if (previousSessionId !== null) rememberSessionDraft(previousSessionId, previousDraft, true);
    const capture: BuddyActionCapture = {
      expectedBuddyId: firstClick.expectedBuddyId,
      expectedBuddiesRevision: firstClick.expectedBuddiesRevision,
      generation: firstClickScopeGeneration,
      draftEditGeneration: link.draftEditGeneration,
    };
    const submittedVersion = expectedKind !== null
      ? firstManagementVersion
      : link.managementDraftSync.version;
    const commitment: BuddyCommitIntent = {
      kind: operation,
      fromBuddyId: firstClick.expectedBuddyId,
      fromRevision: firstClick.expectedBuddiesRevision,
      managementVersion: submittedVersion,
      submittedForm,
      submittedSignal,
      submittedSync,
      submittedSyncVersion: submittedVersion,
      applied: false,
      newerEdits: false,
      preservedForm: false,
      formSettled: false,
      protectionRecorded: false,
    };
    buddyCommitIntent = commitment;

    link.busy.value = true;
    buddyError.value = null;
    link.clearError();
    try {
      // 派发使用首次点击捕获的完整 context，不用等待后重读的“最新值”。
      const response = await dispatchPrototype(build(firstClick, managementDraftVersion), firstClick);
      if (link.disposed) return false;
      // 撤权回包必须先进统一清理路径；不能被“注册表较旧”提前丢弃。
      if (response.snapshot?.revoked === true) {
        link.applyResponse(response, operation, null, previousBuddyId);
        return false;
      }
      // 改名不得改变活动伙伴；创建/切换本来就要换伙伴，由结果语义检查裁决。
      if (operation === 'rename_buddy' && link.responseBuddyMismatch(response, previousBuddyId)) {
        link.setError('收到其他伙伴的注册表回包，已忽略本次结果；选择与草稿保持原样。', null);
        return false;
      }
      const update = link.applyResponse(response, operation, null, previousBuddyId);
      // 事件先到与回复先到共用同一消费结果；matched 表示本次匹配回执已被消费。
      const matched = commitment.applied;
      if (!matched && update.kind === 'failure' && !update.stale) {
        // 明确未执行：这次动作不可能再产生匹配回执，不保留旧意图。
        if (buddyCommitIntent === commitment) buddyCommitIntent = null;
        // 拒绝/失败不清稿：只在伙伴、作用域代际与编辑代际都未变时恢复原草稿。
        if (currentBuddyStill(capture)) {
          if (previousSessionId !== null) {
            rememberSessionDraft(previousSessionId, previousDraft, true);
          }
          if (!link.disposed) link.draft.value = previousDraft;
        }
        return false;
      }
      if (!matched && update.kind !== 'success') {
        if (!link.disposed && expectedKind !== null) {
          link.setError(
            '未从事件或回复读取到本次保存的匹配成功回执；表单已保留，未确认本次保存。',
            link.snapshots.current?.revision ?? null,
          );
        }
        return false;
      }
      if (!matched && expectedKind !== null) {
        // 成功但缺回执：作用域可能已切换，仍须把保留下来的表单重新登记到
        // 当前作用域，不能因为缺少收据而丢失退出保护。
        commitment.preservedForm = true;
        recordPreservedBuddyCommitForm();
      }
      const problem = buddyActionOutcomeProblem(
        operation,
        targetId,
        previousBuddyId,
        capture.expectedBuddiesRevision,
        previousProfileRevision,
      );
      if (problem !== null) {
        link.setError(problem, link.snapshots.current?.revision ?? null);
        return false;
      }
      if (expectedKind !== null) {
        // 提交后用户继续编辑，或宿主尚未按精确版本消费：不得静默清掉当前表单。
        if (!matched || !commitment.formSettled) {
          link.setError(
            commitment.newerEdits
              ? '保存回包到达前出现了新的表单编辑；本次只确认已提交版本，新编辑仍受退出保护。'
              : matched
                ? '保存结果已读取，但应用尚未确认保存本次表单草稿；表单已保留以防未保存正文丢失。'
                : '保存结果未包含匹配的成功回执；表单已保留，未确认本次保存。',
            link.snapshots.current?.revision ?? null,
          );
          return false;
        }
        onConsumed?.();
        link.lastManagementDraftSignal = managementDraftSignal.value;
      }
      buddyNotice.value =
        operation === 'create_buddy'
          ? '已创建并选择新伙伴；新伙伴不继承任何旧伙伴的私密经历或凭据。'
          : operation === 'rename_buddy'
            ? '伙伴名称已更新；实例身份、人设与模型绑定未改变。'
            : '已切换伙伴；各伙伴的会话、草稿与配置互不串档。';
      link.archiveArmed.value = false;
      return true;
    } catch (error) {
      if (!link.disposed) {
        if (commitment.applied) {
          // 事件已证明本次动作完成；回复丢失不再是 Unknown。更新稿仍保留。
          if (expectedKind !== null && !commitment.formSettled) {
            link.setError(
              commitment.newerEdits
                ? '保存已确认，但回包前出现了新的表单编辑；新编辑仍受退出保护。'
                : '保存已确认，但回包丢失且应用尚未确认保存表单草稿；表单已保留。',
              link.snapshots.current?.revision ?? null,
            );
            return false;
          }
          buddyNotice.value =
            operation === 'create_buddy'
              ? '已创建并选择新伙伴；新伙伴不继承任何旧伙伴的私密经历或凭据。'
              : operation === 'rename_buddy'
                ? '伙伴名称已更新；实例身份、人设与模型绑定未改变。'
                : '已切换伙伴；各伙伴的会话、草稿与配置互不串档。';
          link.archiveArmed.value = false;
          return true;
        }
        // 注册表回包丢失时无法确定选择是否已变化，按全局未知保守锁定；不自动重发。
        // 保留意图供迟到事件/匹配回执收口，但绝不拿最新 context 自行重发。
        link.markCommandUnknown(operation, 'ipc_reply_lost', null, previousBuddyId);
        link.setError(describeThrownFailure(operation, error), null);
        if (currentBuddyStill(capture)) {
          if (previousSessionId !== null) {
            rememberSessionDraft(previousSessionId, previousDraft, true);
          }
          link.draft.value = previousDraft;
        }
      }
      return false;
    } finally {
      if (!link.disposed) {
        link.busy.value = false;
        link.focusComposer();
      }
      if (
        buddyCommitIntent === commitment &&
        commitment.applied &&
        commitment.formSettled
      ) {
        buddyCommitIntent = null;
      }
    }
  }

  function openBuddyCreate(): void {
    if (buddyCreateOpen.value) return;
    if (createBuddyBlockReason.value !== null) return;
    // 打开另一份空表单不丢稿；有未保存编辑时上面的阻塞原因已拒绝。
    buddyRenameOpen.value = false;
    buddyRenameLabel.value = '';
    buddyCreateOpen.value = true;
    buddyForm.label = '';
    buddyForm.persona = '';
    buddyError.value = null;
    buddyNotice.value = null;
    link.clearError();
  }

  function cancelBuddyCreate(): void {
    buddyCommitIntent = null;
    buddyCreateOpen.value = false;
    buddyForm.label = '';
    buddyForm.persona = '';
    buddyError.value = null;
  }

  async function submitBuddyCreate(): Promise<boolean> {
    if (link.busy.value) {
      buddyError.value = '当前有未完成的操作，暂不能创建伙伴。';
      return false;
    }
    const label = buddyForm.label;
    const labelProblem = buddyLabelProblem(label);
    if (labelProblem !== null) {
      buddyError.value = labelProblem;
      return false;
    }
    const persona = buddyForm.persona;
    const personaProblem = buddyPersonaProblem(persona);
    if (personaProblem !== null) {
      buddyError.value = personaProblem;
      return false;
    }
    if (createBuddyBlockReason.value !== null) {
      buddyError.value = createBuddyBlockReason.value;
      return false;
    }
    const ok = await runBuddyAction(
      'create_buddy',
      null,
      null,
      'buddy_create',
      (_context, managementDraftVersion) =>
        createBuddyCommand(label, persona, managementDraftVersion),
      () => {
        buddyCreateOpen.value = false;
        buddyForm.label = '';
        buddyForm.persona = '';
      },
    );
    return ok;
  }

  function openBuddyRename(): void {
    const current = link.activeBuddy.value;
    if (buddyRenameOpen.value) return;
    if (current === null || renameBuddyBlockReason.value !== null) return;
    // 打开另一份空表单不丢稿；有未保存编辑时上面的阻塞原因已拒绝。
    buddyCreateOpen.value = false;
    buddyForm.label = '';
    buddyForm.persona = '';
    buddyRenameOpen.value = true;
    buddyRenameLabel.value = current.label;
    buddyError.value = null;
    buddyNotice.value = null;
    link.clearError();
  }

  function cancelBuddyRename(): void {
    buddyCommitIntent = null;
    buddyRenameOpen.value = false;
    buddyRenameLabel.value = '';
    buddyError.value = null;
  }

  async function submitBuddyRename(): Promise<boolean> {
    const current = link.activeBuddy.value;
    if (current === null || link.busy.value) return false;
    const label = buddyRenameLabel.value;
    const labelProblem = buddyLabelProblem(label);
    if (labelProblem !== null) {
      buddyError.value = labelProblem;
      return false;
    }
    if (renameBuddyBlockReason.value !== null) {
      buddyError.value = renameBuddyBlockReason.value;
      return false;
    }
    if (label.trim() === current.label.trim()) {
      // 名称未变化：不为纯展示编辑推进档案版本。
      cancelBuddyRename();
      return false;
    }
    const targetId = current.id;
    const profileRevision = current.profileRevision;
    return runBuddyAction(
      'rename_buddy',
      targetId,
      profileRevision,
      'buddy_rename',
      (_context, managementDraftVersion) =>
        renameBuddyCommand(label, managementDraftVersion),
      () => {
        buddyRenameOpen.value = false;
        buddyRenameLabel.value = '';
      },
    );
  }

  async function switchToBuddy(id: string): Promise<void> {
    if (id === link.activeBuddyId.value) return;
    if (!isSafeBuddyId(id)) {
      buddyError.value = '该伙伴不在当前伙伴列表中，请重新读取状态。';
      return;
    }
    const target = link.buddies.value.find((buddy) => buddy.id === id);
    if (target === undefined) {
      buddyError.value = '该伙伴不在当前伙伴列表中，请重新读取状态。';
      return;
    }
    // 切换前不预先关闭表单；未保存编辑由共同前置拒绝并原样保留。
    await runBuddyAction(
      'switch_buddy',
      id,
      null,
      null,
      () => switchBuddyCommand(id),
    );
  }

  /** 取消旧管理同步队列并按当前伙伴作用域重建；撤权清场与重读共用。 */
  function rebuildManagementDraftSync(): void {
    link.managementDraftSync.cancel();
    link.managementDraftSync = createManagementDraftSync();
    managementSyncRevision.value += 1;
  }

  Object.assign(link, {
    buddyForm,
    buddyCreateOpen,
    buddyRenameOpen,
    buddyRenameLabel,
    buddyNotice,
    buddyError,
    buddyActionBlockReason,
    createBuddyBlockReason,
    adoptBuddyScope,
    consumeCommittedBuddyAction,
    managementDraftSignal,
    managementDraftIntent,
    managementFormDirty,
    managementSync,
    recordManagementSignalBaseline,
    clearBuddyFormDrafts,
    createManagementDraftSync,
    rebuildManagementDraftSync,
    runBuddyAction,
    openBuddyCreate,
    cancelBuddyCreate,
    submitBuddyCreate,
    openBuddyRename,
    cancelBuddyRename,
    submitBuddyRename,
    switchToBuddy,
  });

  // 挂载时即建立绑定当前伙伴作用域的首个管理编辑同步队列。
  link.managementDraftSync = createManagementDraftSync();
}
