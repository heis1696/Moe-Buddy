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
import { selectPresetCommand } from '../../core/protocol';
import {
  buildPresetCatalog,
  recordPresetBinding,
  type PresetBindingObservation,
  type PresetCatalog,
} from '../../core/presetCatalog';
import {
  displayActivePreset,
  displayModelSettings,
  displayPresets,
} from '../../core/projection';
import { dispatchPrototype } from '../../platform/tauri';
import type {
  ModelSettingsView,
  PresetView,
  PrototypeSnapshot,
} from '../../core/types';
import type { MainViewLink } from './kernel';

/**
 * 模型配置层：端点/模型/人设/外传/Key 的原子表单、保存意图与回执消费。
 * configure_model 仍是单条原子命令；表单交互代际与管理版本对齐语义不变。
 * 表单只在「伙伴 · 能力」页编辑；「设置 › API 预设」只读展示预设目录与绑定。
 */
export function useModelConfig(link: MainViewLink): void {
  const modelForm = reactive<ModelFormState>(modelFormFromSettings(null));
  const modelApplyNotice = ref<string | null>(null);

  const modelSettings = computed(() => displayModelSettings(link.snapshot.value));
  const presets = computed(() => displayPresets(link.snapshot.value));
  const activePreset = computed(() => displayActivePreset(link.snapshot.value));

  /**
   * 本次进程观察到的其他伙伴绑定：宿主只返回活动伙伴的 activePreset，切换过的
   * 伙伴由快照观察累积；撤权重读时清空，不让旧缓存冒充权威。
   */
  const presetBindingObservations = ref<PresetBindingObservation>({});
  const presetCatalog = computed<PresetCatalog>(() =>
    buildPresetCatalog(
      presets.value,
      link.buddies.value,
      link.activeBuddyId.value,
      activePreset.value,
      modelSettings.value,
      presetBindingObservations.value,
    ),
  );

  function observePresetBindings(current: PrototypeSnapshot | null): void {
    if (current === null || current.revoked) return;
    const next = recordPresetBinding(
      presetBindingObservations.value,
      current.activeBuddyId,
      current.activePreset,
    );
    if (next !== presetBindingObservations.value) presetBindingObservations.value = next;
  }

  function clearPresetBindings(): void {
    presetBindingObservations.value = {};
  }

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

  /**
   * 本次显式模型保存发起时捕获的完整证据。只有匹配的 buddyCommit 才能消费它：
   * 事件先到、回复先到或回复丢失后重读都走同一份证据；新编辑或无关迟到结果
   * 只结束本次意图，不清当前表单。
   */
  interface ModelCommitIntent {
    kind: 'configure_model';
    fromBuddyId: string;
    fromRevision: number;
    managementVersion: number;
    interaction: number;
    applied: boolean;
  }
  let modelCommitIntent: ModelCommitIntent | null = null;

  /** 撤权清场时丢弃未结算的模型保存意图；不改变当前表单内容。 */
  function resetModelCommitIntent(): void {
    modelCommitIntent = null;
  }

  function syncModelForm(force: boolean): void {
    const settings = modelSettings.value;
    if (!force && modelFormDirty(settings, modelForm, link.activeBuddyPersona.value)) return;
    if (force) link.modelInteractionGeneration += 1;
    Object.assign(modelForm, modelFormFromSettings(settings, link.activeBuddyPersona.value));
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
   * 消费与本次显式模型保存精确匹配的成功回执：
   * - 动作、发起伙伴/修订与管理版本必须完全一致；
   * - 当前快照必须已经处于回执指定的新 context（同一伙伴、buddiesRevision 到达
   *   toRevision），避免无关迟到回执或后续动作被当成这次保存；
   * - 本地模型交互代际仍须符合发起值；期间有新编辑时只确认旧保存已结算，
   *   不清新编辑，也不回填旧配置；
   * - 密码输入和已提交表单基线正常清除并退出 dirty；丢失回包后由事件或重读
   *   带来的同一回执也能收口 Unknown。
   */
  function consumeCommittedModelApply(current: PrototypeSnapshot | null): void {
    const intent = modelCommitIntent;
    if (intent === null || intent.applied || current === null || current.revoked) return;
    const receipt = current.buddyCommit;
    if (!buddyCommitMatchesIntent(intent, receipt)) return;
    // 证据只消费一次；即使当前编辑已更新，也不能让同一回执以后再次清稿。
    intent.applied = true;
    modelCommitIntent = null;

    // 该回执证明本次保存已完成，先按发起伙伴收口对应 Unknown。
    if (link.unconfirmedOperation === 'model') {
      link.commandLock.confirmScoped('model', intent.fromBuddyId, null);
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

    Object.assign(
      modelForm,
      modelFormAfterApply(displayModelSettings(current), current.activeBuddyPersona),
    );
    modelApplyNotice.value = '模型配置已应用到桌面宿主。';
    // 表单回到宿主基线不是新编辑；先在本地基线中消费已提交版本，再同步 clean。
    link.lastManagementDraftSignal = link.managementDraftSignal.value;
    if (current.managementDraft.dirty || link.managementDraftSync.dirty) {
      link.managementDraftSync.record(false, 'none', link.buddyTarget);
    }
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

  async function applyModelSettings(): Promise<void> {
    if (!link.canMutate.value) return;
    const built = buildConfigureModelCommand(modelSettings.value, modelForm);
    if (!built.ok) {
      modelApplyNotice.value = built.message;
      return;
    }
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    const capturedScopeGeneration = link.buddyScopeGeneration;
    link.panelBusy.value = true;
    link.modelInteractionGeneration += 1;
    const interaction = link.modelInteractionGeneration;
    modelApplyNotice.value = null;
    link.clearError();
    let commit: ModelCommitIntent | null = null;
    try {
      // 提交前把当前表单对应的 dirty/种类精确同步到宿主，并等待确认；回执中的
      // managementVersion 才能与本次发起证据严格对上。显式点击保存即使表单
      // 没有新字符变化，也作为当前 context 下的新用户意图重新确认一次。
      const desired = link.managementDraftIntent.value;
      if (desired.dirty && (!link.managementDraftSync.dirty || link.managementDraftSync.kind !== desired.kind)) {
        if (!link.managementDraftSync.record(desired.dirty, desired.kind, link.buddyTarget)) {
          modelApplyNotice.value = '管理编辑版本已达到上限，本次保存未派发。';
          return;
        }
        link.lastManagementDraftSignal = link.managementDraftSignal.value;
      }
      if (!(await link.managementDraftSync.flush())) {
        if (!link.disposed) {
          modelApplyNotice.value = '管理编辑状态尚未同步到桌面宿主，本次保存未派发。';
        }
        return;
      }
      if (link.disposed) return;
      if (
        link.modelInteractionGeneration !== interaction ||
        link.buddyScopeGeneration !== capturedScopeGeneration ||
        !buddyExpectationMatches(buddyExpectationOf(link.snapshots.current), capturedBuddy) ||
        link.activePanel.value !== 'presets'
      ) {
        modelApplyNotice.value = '表单或伙伴上下文在准备保存期间发生变化；请重新点击应用配置。';
        return;
      }
      commit = {
        kind: 'configure_model',
        fromBuddyId: capturedBuddy.expectedBuddyId,
        fromRevision: capturedBuddy.expectedBuddiesRevision,
        managementVersion: link.managementDraftSync.version,
        interaction,
        applied: false,
      };
      modelCommitIntent = commit;
      const response = await dispatchPrototype(built.command, capturedBuddy);
      if (link.disposed) return;
      const update = link.applyResponse(response, 'model', null, capturedBuddy.expectedBuddyId);
      // 明确未执行/已结算的失败不可能再产生匹配成功回执；保留 Unknown 供重读收口。
      if (
        update.kind === 'failure' &&
        !update.stale &&
        update.error.disposition !== 'unknown' &&
        modelCommitIntent === commit
      ) {
        modelCommitIntent = null;
      }
    } catch (error) {
      if (!link.disposed) {
        if (commit !== null && commit.applied) {
          // 事件或匹配回执已经证明本次保存完成；IPC 回复丢失不再是未知。
          return;
        }
        if (!link.revoked.value) {
          link.markCommandUnknown(
            'model',
            'ipc_reply_lost',
            null,
            capturedBuddy.expectedBuddyId,
          );
          link.setError(describeThrownFailure('model', error), null);
        }
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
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
    presetCatalog,
    presetBindingObservations,
    observePresetBindings,
    clearPresetBindings,
    modelChangeHint,
    modelPanelDirty,
    modelApplyNotice,
    syncModelForm,
    consumeCommittedModelApply,
    resetModelCommitIntent,
    applyModelSettings,
    selectPreset,
    onModelIdentityInput,
    onTransmissionChange,
    noteModelInteraction,
    resetModelForm,
    isManagementInteractionCurrent,
  });
}
