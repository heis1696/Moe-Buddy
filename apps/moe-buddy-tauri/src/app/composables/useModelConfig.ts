import { computed, reactive, ref } from 'vue';
import {
  buddyCommitMatchesIntent,
  buddyExpectationMatches,
  buddyExpectationOf,
} from '../../core/buddy';
import {
  buildConfigureModelCommand,
  endpointOrModelChanged,
  modelFormAfterApply,
  modelFormDirty,
  modelFormFromSettings,
  requiresTransmissionReset,
  type ModelFormState,
} from '../../core/modelConfig';
import { describeThrownFailure } from '../../core/failure';
import { selectPresetCommand, type DispatchCommand } from '../../core/protocol';
import {
  displayActivePreset,
  displayModelSettings,
  displayPresets,
} from '../../core/projection';
import { dispatchPrototype } from '../../platform/tauri';
import type {
  ModelSettingsView,
  PresetView,
  PrototypeError,
  PrototypeSnapshot,
} from '../../core/types';
import type { MainViewLink, PanelCommitIntent } from './kernel';

/**
 * 模型配置层：历史内联端点的端点/模型/人设/外传/Key 原子表单、保存意图与回执
 * 消费。configure_model 仍是单条原子命令；表单交互代际与管理版本对齐语义不变。
 *
 * 自应用级连接接入后，伙伴的常规配置在 useChatUsage 里绑定连接；内联表单只服务
 * 尚未改用连接的伙伴。两者共用本层的提交骨架与回执账本：同一面板里同一时刻
 * 只有一份保存意图在等回执。
 */
export function useModelConfig(link: MainViewLink): void {
  const modelForm = reactive<ModelFormState>(modelFormFromSettings(null));
  const modelApplyNotice = ref<string | null>(null);

  const modelSettings = computed(() => displayModelSettings(link.snapshot.value));
  const presets = computed(() => displayPresets(link.snapshot.value));
  const activePreset = computed(() => displayActivePreset(link.snapshot.value));

  const modelChangeHint = computed(() => {
    if (!endpointOrModelChanged(modelSettings.value, modelForm)) return null;
    const credentialHandled = modelForm.apiKeyInput.length > 0 || modelForm.clearApiKey;
    const transmissionHandled =
      modelSettings.value?.allowTransmission !== true || modelForm.transmissionTouched;
    if (credentialHandled && transmissionHandled) return null;
    return '端点或模型已变化：旧 API Key 不会自动沿用，发送许可也需要重新确认。';
  });

  const modelPanelDirty = computed(() =>
    modelFormDirty(modelSettings.value, modelForm, link.activeBuddyPersona.value),
  );

  /** presets 面板当前等待回执的保存意图；内联配置与连接用途共用这一个位置。 */
  let panelCommit: PanelCommitIntent | null = null;

  function setPanelCommit(intent: PanelCommitIntent): void {
    panelCommit = intent;
  }

  function panelCommitIs(intent: PanelCommitIntent): boolean {
    return panelCommit === intent;
  }

  function clearPanelCommit(intent: PanelCommitIntent): void {
    if (panelCommit === intent) panelCommit = null;
  }

  /** 撤权清场时丢弃未结算的保存意图；不改变当前表单内容。 */
  function resetModelCommitIntent(): void {
    panelCommit = null;
  }

  function syncModelForm(force: boolean): void {
    const settings = modelSettings.value;
    if (force) link.modelInteractionGeneration += 1;
    // 已引用连接的伙伴不再提供内联表单，这份隐藏的草稿始终跟随基线：连接改址会
    // 推进宿主的模型设置，不能让它在那一刻被误判为未保存编辑而锁住整个面板。
    if (force || link.usageBound.value || !modelFormDirty(settings, modelForm, link.activeBuddyPersona.value)) {
      Object.assign(modelForm, modelFormFromSettings(settings, link.activeBuddyPersona.value));
    }
    link.syncUsageForm(force);
  }

  /** 管理交互代际与面板、伙伴作用域代际都未变时，本次交互仍有效。 */
  function isManagementInteractionCurrent(
    interaction: number,
    panel: 'presets' | 'memory' | 'diagnostics',
    scopeGeneration: number = link.buddyScopeGeneration,
  ): boolean {
    return (
      !link.disposed &&
      !link.revoked.value &&
      link.activePanel.value === panel &&
      link.managementInteractionGeneration === interaction &&
      link.buddyScopeGeneration === scopeGeneration
    );
  }

  /**
   * 表单回到宿主基线不是新编辑：先在本地基线中消费已提交版本，再按需同步 clean。
   * 内联配置与连接用途的成功回执都经这里收口退出保护。
   */
  function settleManagementDraftAfterApply(current: PrototypeSnapshot): void {
    link.lastManagementDraftSignal = link.managementDraftSignal.value;
    if (current.managementDraft.dirty || link.managementDraftSync.dirty) {
      link.managementDraftSync.record(false, 'none', link.buddyTarget);
    }
  }

  /**
   * 消费与本次显式保存精确匹配的成功回执：
   * - 动作、发起伙伴/修订与管理版本必须完全一致；
   * - 当前快照必须已经处于回执指定的新 context（同一伙伴、buddiesRevision 到达
   *   toRevision），避免无关迟到回执或后续动作被当成这次保存；
   * - 本地模型交互代际仍须符合发起值；期间有新编辑时只确认旧保存已结算，
   *   不清新编辑，也不回填旧配置；
   * - 密码输入和已提交表单基线正常清除并退出 dirty；丢失回包后由事件或重读
   *   带来的同一回执也能收口 Unknown。
   */
  function consumeCommittedModelApply(current: PrototypeSnapshot | null): void {
    const intent = panelCommit;
    if (intent === null || intent.applied || current === null || current.revoked) return;
    const receipt = current.buddyCommit;
    if (!buddyCommitMatchesIntent(intent, receipt)) return;
    // 证据只消费一次；即使当前编辑已更新，也不能让同一回执以后再次清稿。
    intent.applied = true;
    if (panelCommit === intent) panelCommit = null;

    // 该回执证明本次保存已完成，先按发起伙伴收口对应 Unknown。
    if (link.unconfirmedOperation === intent.operation) {
      link.commandLock.confirmScoped(intent.operation, intent.fromBuddyId, null);
      if (!link.commandLock.locked) link.unconfirmedOperation = null;
      link.syncCommandUnconfirmed();
    }

    // 之后到达的无关动作已推进 context，或用户已离开配置面板：只确认结算，
    // 不用旧回执覆盖当前表单。
    if (
      link.disposed ||
      link.revoked.value ||
      link.activePanel.value !== 'presets' ||
      link.activeBuddyId.value !== receipt?.toBuddyId ||
      link.buddiesRevision.value !== receipt?.toRevision
    ) {
      return;
    }
    // 发起后出现新编辑：旧保存已成功，但更新编辑仍受退出保护，不能被清掉。
    if (link.modelInteractionGeneration !== intent.interaction) return;

    if (intent.kind === 'bind_chat_usage') {
      // 绑定成功后这位伙伴不再使用内联端点：隐藏的内联表单直接回到新的配置基线，
      // 不让它在配置出现或变化时被误判为未保存编辑。用途表单归 useChatUsage。
      Object.assign(
        modelForm,
        modelFormFromSettings(displayModelSettings(current), current.activeBuddyPersona),
      );
      link.settleUsageCommit(current);
      return;
    }
    Object.assign(
      modelForm,
      modelFormAfterApply(displayModelSettings(current), current.activeBuddyPersona),
    );
    // 内联配置可能更新伙伴人设：隐藏的连接用途表单同步到新基线，避免在收口管理稿
    // 与离开能力页时被旧人设误判为未保存编辑。
    link.syncUsageBaseline(current);
    modelApplyNotice.value = '模型配置已应用。';
    settleManagementDraftAfterApply(current);
  }

  function onModelIdentityInput(): void {
    noteModelInteraction();
    if (requiresTransmissionReset(modelSettings.value, modelForm)) {
      modelForm.allowTransmission = false;
      modelForm.transmissionTouched = false;
      modelApplyNotice.value = '端点或模型已变化，发送许可已取消；请重新确认后再应用。';
    }
  }

  function onTransmissionChange(): void {
    noteModelInteraction();
    modelForm.transmissionTouched = true;
  }

  function noteModelInteraction(): void {
    link.modelInteractionGeneration += 1;
  }

  function resetModelForm(): void {
    link.modelInteractionGeneration += 1;
    Object.assign(modelForm, modelFormFromSettings(modelSettings.value, link.activeBuddyPersona.value));
    modelApplyNotice.value = null;
  }

  /**
   * presets 面板原子保存的提交骨架：先同步管理稿并等待确认，再逐项复验交互代际、
   * 作用域与伙伴上下文，最后派发一条命令。命令内容（含连接版本）在点击那一刻
   * 固定；等待期间出现新编辑就取消本次提交，不拿等待后取得的版本给旧正文签收。
   */
  async function commitPanelSave(request: {
    intent: Pick<PanelCommitIntent, 'kind' | 'operation'>;
    command: DispatchCommand;
    onAborted: (message: string) => void;
    /** 明确未执行时把宿主原因交回表单；输入一律保留，由用户决定修改、重试或放弃。 */
    onRejected?: (error: PrototypeError) => void;
  }): Promise<void> {
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    const capturedScopeGeneration = link.buddyScopeGeneration;
    link.panelBusy.value = true;
    link.modelInteractionGeneration += 1;
    const interaction = link.modelInteractionGeneration;
    link.clearError();
    let intent: PanelCommitIntent | null = null;
    try {
      // 提交前把当前表单对应的 dirty/种类精确同步到宿主，并等待确认；回执中的
      // managementVersion 才能与本次发起证据严格对上。显式点击保存即使表单
      // 没有新字符变化，也作为当前 context 下的新用户意图重新确认一次。
      const desired = link.managementDraftIntent.value;
      if (desired.dirty && (!link.managementDraftSync.dirty || link.managementDraftSync.kind !== desired.kind)) {
        if (!link.managementDraftSync.record(desired.dirty, desired.kind, link.buddyTarget)) {
          request.onAborted('管理编辑版本已达到上限，本次保存未派发。');
          return;
        }
        link.lastManagementDraftSignal = link.managementDraftSignal.value;
      }
      if (!(await link.managementDraftSync.flush())) {
        if (!link.disposed) request.onAborted('管理编辑状态尚未同步，本次保存未派发。');
        return;
      }
      if (link.disposed) return;
      if (
        link.modelInteractionGeneration !== interaction ||
        link.buddyScopeGeneration !== capturedScopeGeneration ||
        !buddyExpectationMatches(buddyExpectationOf(link.snapshots.current), capturedBuddy) ||
        link.activePanel.value !== 'presets'
      ) {
        request.onAborted('表单或伙伴上下文在准备保存期间发生变化；请重新点击保存。');
        return;
      }
      intent = {
        ...request.intent,
        fromBuddyId: capturedBuddy.expectedBuddyId,
        fromRevision: capturedBuddy.expectedBuddiesRevision,
        managementVersion: link.managementDraftSync.version,
        interaction,
        applied: false,
      };
      panelCommit = intent;
      const response = await dispatchPrototype(request.command, capturedBuddy);
      if (link.disposed) return;
      const update = link.applyResponse(response, request.intent.operation, null, capturedBuddy.expectedBuddyId);
      // 明确未执行/已结算的失败不可能再产生匹配成功回执；保留 Unknown 供重读收口。
      if (
        update.kind === 'failure' &&
        !update.stale &&
        update.error.disposition !== 'unknown' &&
        panelCommit === intent
      ) {
        panelCommit = null;
        request.onRejected?.(update.error);
      }
    } catch (error) {
      if (!link.disposed) {
        if (intent !== null && intent.applied) {
          // 事件或匹配回执已经证明本次保存完成；IPC 回复丢失不再是未知。
          return;
        }
        if (!link.revoked.value) {
          link.markCommandUnknown(
            request.intent.operation,
            'ipc_reply_lost',
            null,
            capturedBuddy.expectedBuddyId,
          );
          link.setError(describeThrownFailure(request.intent.operation, error), null);
        }
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
  }

  async function applyModelSettings(): Promise<void> {
    if (!link.canMutate.value) return;
    const built = buildConfigureModelCommand(modelSettings.value, modelForm);
    if (!built.ok) {
      modelApplyNotice.value = built.message;
      return;
    }
    modelApplyNotice.value = null;
    await commitPanelSave({
      intent: { kind: 'configure_model', operation: 'model' },
      command: built.command,
      onAborted: (message) => {
        if (!link.disposed) modelApplyNotice.value = message;
      },
    });
  }

  async function selectPreset(preset: PresetView): Promise<void> {
    if (!link.canMutate.value || preset.id === activePreset.value) return;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    const scopeGeneration = link.buddyScopeGeneration;
    const settingsBefore = modelSettings.value;
    link.panelBusy.value = true;
    const interaction = link.managementInteractionGeneration;
    link.panelNotice.value = null;
    link.clearError();
    try {
      const update = link.applyResponse(
        await dispatchPrototype(selectPresetCommand(preset.id), capturedBuddy),
        'preset',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (!isManagementInteractionCurrent(interaction, 'presets', scopeGeneration)) return;
      if (update.kind === 'success') {
        const followed = adoptPresetSwitch(settingsBefore);
        link.panelNotice.value = `已切换预设：${preset.label.length > 0 ? preset.label : preset.id}`;
        if (followed) {
          link.panelNotice.value += ' 连接字段已跟随新预设；发送许可已失效，请重新确认后再应用。';
        }
      }
    } catch (error) {
      if (isManagementInteractionCurrent(interaction, 'presets', scopeGeneration)) {
        link.markCommandUnknown(
          'preset',
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        link.setError(describeThrownFailure('preset', error), null);
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
  }

  /**
   * 换预设是一次显式的连接上下文替换：宿主按新预设重写端点/模型，并在目标
   * 变化时收回外传许可。表单的端点/模型/Key 跟上新预设，许可回到宿主基线，
   * 用户未保存的人设编辑保留（人设属于伙伴档案，不是预设内容）。
   */
  function adoptPresetSwitch(before: ModelSettingsView | null): boolean {
    const after = modelSettings.value;
    const connectionChanged =
      before === null ||
      after === null ||
      before.endpoint !== after.endpoint ||
      before.model !== after.model;
    const permissionGone = after === null || after.allowTransmission !== true;
    if (!connectionChanged && !permissionGone) return false;
    const baseline = modelFormFromSettings(after, link.activeBuddyPersona.value);
    modelForm.endpoint = baseline.endpoint;
    modelForm.model = baseline.model;
    modelForm.apiKeyInput = '';
    modelForm.clearApiKey = false;
    modelForm.allowTransmission = baseline.allowTransmission;
    modelForm.transmissionTouched = false;
    link.modelInteractionGeneration += 1;
    return true;
  }

  Object.assign(link, {
    modelForm,
    modelSettings,
    presets,
    activePreset,
    modelChangeHint,
    modelPanelDirty,
    modelApplyNotice,
    syncModelForm,
    consumeCommittedModelApply,
    settleManagementDraftAfterApply,
    setPanelCommit,
    panelCommitIs,
    clearPanelCommit,
    resetModelCommitIntent,
    commitPanelSave,
    applyModelSettings,
    selectPreset,
    onModelIdentityInput,
    onTransmissionChange,
    noteModelInteraction,
    resetModelForm,
    isManagementInteractionCurrent,
  });
}
