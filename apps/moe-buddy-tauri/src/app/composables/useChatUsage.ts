import { computed, reactive, ref, shallowRef } from 'vue';
import { encodeUsageTransfer, parseUsageTransfer } from '../../core/usageTransfer';
import {
  buildBindChatUsageCommand,
  emptyUsageForm,
  probedUsageReceipt,
  sameProbedUsage,
  usageConnectionState,
  usageFormDirty,
  usageFormFromSnapshot,
  usageFormIsProbed,
  usageParameterDrafts,
  usageParametersOf,
  usageSelectionHeld,
  usageTransmissionResetNeeded,
  type ChatUsageFormState,
  type ProbedUsage,
  type UsagePreviousTest,
} from '../../core/chatUsageForm';
import { isSafeModelName } from '../../core/usageParameters';
import {
  displayActiveBuddyPersona,
  displayChatUsage,
  displayConnections,
  displayConnectionTest,
  displayExternalTransmissionAllowed,
  parameterText,
} from '../../core/projection';
import type { SnapshotUpdate } from '../../core/snapshot';
import type {
  ConnectionTestView,
  ConnectionView,
  PrototypeSnapshot,
} from '../../core/types';
import type { MainViewLink } from './kernel';

/** 能力页「对话模型」的配置方式：应用连接，或尚未改用连接的伙伴保留的历史内联端点。 */
export type UsageEditorMode = 'connection' | 'inline';

/** 聊天用途层最近一次已受理的探测：实际探测的内容，加上发起它的伙伴。 */
interface UsageProbe extends ProbedUsage {
  /** 探测只属于发起它的伙伴；换伙伴后记录不再归属任何用途。 */
  buddyId: string;
}

/**
 * 聊天用途层：「伙伴 · 能力」里把当前伙伴绑定到一条应用级连接，并独立保存模型
 * 与受支持参数；另提供用途的复制粘贴与连接测试。
 *
 * 绑定携带用户选中连接那一刻捕获的 `expectedConnectionVersion`。它不随快照推进：
 * 未被引用的连接改址不会推进伙伴修订，只有这个字段能识别仍显示旧地址的表单。
 * 被拒绝时草稿原样保留，重新选择必须由用户显式完成。
 *
 * 连接测试的结论只按本层派发时记下的内容归属：宿主结论不带参数，也不区分发起
 * 的草稿。草稿在测试之后改过模型或参数，旧结论只作为「上一次测试」展示。
 */
export function useChatUsage(link: MainViewLink): void {
  const usageForm = reactive<ChatUsageFormState>(emptyUsageForm());
  const usageEditorMode = ref<UsageEditorMode>('connection');
  const usageNotice = ref<string | null>(null);
  /** 绑定被明确拒绝时紧挨表单的原因与下一步；草稿保留。 */
  const usageError = ref<string | null>(null);
  const usagePasteOpen = ref(false);
  const usagePasteText = ref('');
  const usagePasteError = ref<string | null>(null);
  const usageCopyOpen = ref(false);
  const usageCopyText = ref('');
  /** 剪贴板写入的结果；manual 表示系统剪贴板不可用，文本保持可见由用户手动复制。 */
  const usageCopyState = ref<'idle' | 'copied' | 'manual'>('idle');
  /**
   * 最近一次已受理的探测。宿主结论不带参数，也不记得是哪份草稿发起；结论能否算到
   * 当前草稿或已保存用途上，只能按这份记录逐项核对。
   */
  const usageProbe = shallowRef<UsageProbe | null>(null);

  const connections = computed(() => displayConnections(link.snapshot.value));
  const chatUsage = computed(() => displayChatUsage(link.snapshot.value));
  const connectionsRevision = computed(() => link.snapshot.value?.connectionsRevision ?? 0);
  /** 当前伙伴的聊天用途已绑定应用级连接；此后旧的内联配置被宿主拒绝。 */
  const usageBound = computed(() => chatUsage.value?.source === 'connection');
  const boundConnection = computed<ConnectionView | null>(() => {
    const usage = chatUsage.value;
    if (usage === null || usage.source !== 'connection' || usage.connectionId === null) return null;
    return connections.value.find((connection) => connection.id === usage.connectionId) ?? null;
  });

  /** 聊天页展示的已保存用途摘要；未绑定连接时为 null。 */
  const boundUsageSummary = computed(() => {
    const usage = chatUsage.value;
    if (usage === null || usage.source !== 'connection') return null;
    return {
      connectionName: boundConnection.value?.name ?? usage.connectionId ?? '',
      model: usage.model,
      parametersText: parameterText(usage.parameters),
    };
  });

  function usageBaseline(): ChatUsageFormState {
    const current = link.snapshot.value;
    return usageFormFromSnapshot(
      chatUsage.value,
      connections.value,
      displayExternalTransmissionAllowed(current),
      displayActiveBuddyPersona(current),
    );
  }

  const usagePanelDirty = computed(() => usageFormDirty(usageForm, usageBaseline()));
  /** 表单所选连接相对当前目录的状态；版本以选中时捕获的值为准。 */
  const usageConnection = computed(() => usageConnectionState(usageForm, connections.value));

  /** 最近一次探测的回执：不是它的回执（别处发起的探测、连接版本已变）或没有记录时为 null。 */
  const probedReceipt = computed<ConnectionTestView | null>(() => {
    const probe = usageProbe.value;
    if (probe === null) return null;
    return probedUsageReceipt(probe, displayConnectionTest(link.snapshot.value), connections.value);
  });
  /**
   * 表单这份用途的测试结论：连接、版本、模型与参数都与探测时相同，才算当前草稿的
   * 结果。只比较连接与模型是不够的——宿主结论不带参数。
   */
  const usageFormTest = computed<ConnectionTestView | null>(() => {
    const probe = usageProbe.value;
    const view = probedReceipt.value;
    return probe !== null && view !== null && usageFormIsProbed(usageForm, probe) ? view : null;
  });
  /**
   * 同一条连接的草稿在测试之后改过模型、参数或所选版本：结论只作为「上一次测试」
   * 展示，并写明测试时的模型与参数，不呈现为当前草稿已通过。
   */
  const usagePreviousTest = computed<UsagePreviousTest | null>(() => {
    const probe = usageProbe.value;
    const view = probedReceipt.value;
    if (probe === null || view === null || probe.connectionId !== usageForm.connectionId) return null;
    if (usageFormIsProbed(usageForm, probe)) return null;
    return {
      view,
      connectionName:
        connections.value.find((connection) => connection.id === probe.connectionId)?.name ??
        probe.connectionId,
      model: probe.model,
      parameters: probe.parameters,
    };
  });
  /** 当前伙伴已保存用途的测试结论：连接、版本、模型与参数都与探测时相同才算这份用途的结果。 */
  const boundUsageTest = computed<ConnectionTestView | null>(() => {
    const usage = chatUsage.value;
    const connection = boundConnection.value;
    const probe = usageProbe.value;
    const view = probedReceipt.value;
    if (
      usage === null ||
      usage.source !== 'connection' ||
      connection === null ||
      probe === null ||
      view === null
    ) {
      return null;
    }
    return sameProbedUsage(
      {
        // boundConnection 就是按 usage.connectionId 找到的那条连接，取它的 ID 即这份用途引用的连接。
        connectionId: connection.id,
        connectionVersion: connection.version,
        model: usage.model,
        parameters: usage.parameters,
      },
      probe,
    )
      ? view
      : null;
  });

  /**
   * 与内联表单的同步规则相同：有未保存编辑时保留草稿，否则跟随宿主基线。
   * 例外是用户显式选中、之后被更新的连接：即使其余字段与已保存用途相同，也保留
   * 捕获的版本，直到用户显式重选或放弃，不让改址后的连接借这份表单取得许可。
   * 处于内联端点编辑方式时，这份隐藏的用途表单始终跟随基线，避免内联配置改了
   * 人设后把它误判为未保存编辑。
   */
  function syncUsageForm(force: boolean): void {
    const hidden = !force && usageEditorMode.value === 'inline';
    if (!force && !hidden && usagePanelDirty.value) return;
    if (force) {
      usageEditorMode.value = chatUsage.value?.source === 'inline' ? 'inline' : 'connection';
      // 探测记录只属于发起它的伙伴：上一位伙伴的结论不归属新伙伴的任何用途。
      if (usageProbe.value !== null && usageProbe.value.buddyId !== (link.activeBuddyId.value ?? '')) {
        usageProbe.value = null;
      }
    } else if (!hidden && usageSelectionHeld(usageForm, connections.value)) {
      return;
    }
    Object.assign(usageForm, usageBaseline());
  }

  /** 内联配置提交后同步隐藏的用途表单基线，不切换当前编辑方式或探测记录。 */
  function syncUsageBaseline(current: PrototypeSnapshot): void {
    Object.assign(
      usageForm,
      usageFormFromSnapshot(
        displayChatUsage(current),
        displayConnections(current),
        displayExternalTransmissionAllowed(current),
        current.activeBuddyPersona,
      ),
    );
  }

  /** 显式丢弃、作用域切换与撤权清场：回到当前伙伴自己的基线，并关掉粘贴与复制框。 */
  function resetUsageDrafts(): void {
    Object.assign(usageForm, usageBaseline());
    usageNotice.value = null;
    usageError.value = null;
    cancelUsagePaste();
    cancelUsageCopy();
  }

  /** 用户点击「放弃修改」：草稿回到当前伙伴自己的基线。 */
  function resetUsageForm(): void {
    link.modelInteractionGeneration += 1;
    // 为这份草稿做过的测试一并作废：之后到达的回执不再出现，即使基线与被测内容相同。
    usageProbe.value = null;
    resetUsageDrafts();
  }

  function setUsageEditorMode(mode: UsageEditorMode): void {
    if (mode === usageEditorMode.value) return;
    // 已引用连接的伙伴不能再改回内联端点：宿主会拒绝覆盖连接用途。
    if (mode === 'inline' && usageBound.value) return;
    if (usagePanelDirty.value || link.modelPanelDirty.value) {
      usageNotice.value = '请先保存或放弃当前修改，再切换配置方式。';
      return;
    }
    usageEditorMode.value = mode;
    usageNotice.value = null;
    usageError.value = null;
  }

  function noteUsageInteraction(): void {
    link.modelInteractionGeneration += 1;
  }

  /**
   * 选中一条连接：版本在这一刻捕获，之后的目录变化不会悄悄改写这份表单——
   * 哪怕选回的是已绑定的那条连接、表单看起来没有任何改动。
   * 任何重新选择都会清掉草稿里的发送许可——旧的许可只对当时确认的目标有效。
   */
  function selectUsageConnection(connectionId: string): void {
    const connection = connections.value.find((item) => item.id === connectionId);
    if (connection === undefined) return;
    noteUsageInteraction();
    usageForm.connectionId = connection.id;
    usageForm.expectedConnectionVersion = connection.version;
    usageForm.connectionTouched = true;
    usageForm.allowTransmission = false;
    usageForm.transmissionTouched = false;
    usageError.value = null;
    usageNotice.value = null;
  }

  /** 连接在选中之后被更新：由用户显式确认当前地址并重新捕获版本，其余草稿保留。 */
  function reselectUsageConnection(): void {
    const current = usageConnection.value;
    if (current.kind === 'none') return;
    selectUsageConnection(usageForm.connectionId);
  }

  function onUsageModelInput(): void {
    noteUsageInteraction();
    if (usageTransmissionResetNeeded(usageForm, usageBaseline())) {
      usageForm.allowTransmission = false;
      usageForm.transmissionTouched = false;
      usageNotice.value = '模型已变化，发送许可已取消；请重新确认后再保存。';
    }
  }

  function toggleUsageTransmission(): void {
    noteUsageInteraction();
    usageForm.allowTransmission = !usageForm.allowTransmission;
    usageForm.transmissionTouched = true;
  }

  /** 成功回执已对齐：表单回到新的宿主基线，并退出退出保护。 */
  function settleUsageCommit(current: PrototypeSnapshot): void {
    Object.assign(
      usageForm,
      usageFormFromSnapshot(
        displayChatUsage(current),
        displayConnections(current),
        displayExternalTransmissionAllowed(current),
        current.activeBuddyPersona,
      ),
    );
    usageNotice.value = '聊天用途已保存；发送许可仅在本次进程有效。';
    usageError.value = null;
    link.settleManagementDraftAfterApply(current);
    // 已保存的用途不是被探测的那份时，旧回执不再有归属对象；与它一致的那份保留。
    if (usageProbe.value !== null && !usageFormIsProbed(usageForm, usageProbe.value)) {
      usageProbe.value = null;
    }
  }

  async function applyChatUsage(): Promise<void> {
    if (!link.canMutate.value || usageEditorMode.value !== 'connection') return;
    const built = buildBindChatUsageCommand(usageForm);
    if (!built.ok) {
      usageNotice.value = built.message;
      return;
    }
    usageNotice.value = null;
    usageError.value = null;
    await link.commitPanelSave({
      intent: { kind: 'bind_chat_usage', operation: 'usage' },
      command: built.command,
      onAborted: (message) => {
        if (!link.disposed) usageNotice.value = message;
      },
      onRejected: (error) => {
        if (error.code === 'connection_stale') {
          usageError.value =
            '所选连接在你选中之后被修改，本次绑定未执行，草稿已保留。请核对连接的当前地址后点击「按当前连接重新选择」。';
        } else if (error.code === 'connection_not_found') {
          usageError.value = '所选连接已不在连接目录中，本次绑定未执行，草稿已保留。请重新选择连接。';
        } else if (error.code === 'connection_protocol_unsupported') {
          usageError.value = '这条连接的协议尚不能用于聊天，本次绑定未执行，草稿已保留。请换一条连接。';
        } else if (error.code === 'api_key_required') {
          usageError.value =
            '启用发送许可前，需要先为这条连接的当前地址提供本次进程的 API Key；可到「设置 · API 预设」为该连接填写。草稿已保留。';
        }
      },
    });
  }

  function openUsagePaste(): void {
    if (!link.canMutate.value || usageEditorMode.value !== 'connection') return;
    if (usagePanelDirty.value) {
      usageNotice.value = '请先保存或放弃当前修改，再粘贴用途。';
      return;
    }
    usagePasteText.value = '';
    usagePasteError.value = null;
    usagePasteOpen.value = true;
  }

  function cancelUsagePaste(): void {
    usagePasteOpen.value = false;
    usagePasteText.value = '';
    usagePasteError.value = null;
  }

  /**
   * 粘贴只载入连接、模型与参数：连接版本取此刻目录里的值，人设与发送许可保持
   * 这位伙伴自己的设置。文本里出现 Key、人设、许可或未知字段都整体拒绝。
   */
  function loadUsagePaste(): void {
    if (!usagePasteOpen.value || !link.canMutate.value) return;
    const parsed = parseUsageTransfer(usagePasteText.value);
    if (!parsed.ok) {
      usagePasteError.value = parsed.message;
      return;
    }
    const connection = connections.value.find((item) => item.id === parsed.usage.connectionId);
    if (connection === undefined) {
      usagePasteError.value = '这段用途引用的连接不在当前连接目录中，未载入。';
      return;
    }
    noteUsageInteraction();
    usageForm.connectionId = connection.id;
    usageForm.expectedConnectionVersion = connection.version;
    usageForm.connectionTouched = true;
    usageForm.model = parsed.usage.model;
    usageForm.parameters = usageParameterDrafts(parsed.usage.parameters);
    usageForm.allowTransmission = false;
    usageForm.transmissionTouched = false;
    usageError.value = null;
    usageNotice.value = `已载入用途：${connection.name} · ${parsed.usage.model}。请核对后保存；发送许可需要重新确认。`;
    usagePasteOpen.value = false;
    usagePasteText.value = '';
    usagePasteError.value = null;
  }

  /** 复制的是当前伙伴已保存的用途；尚未绑定连接时没有可复制的内容。 */
  function openUsageCopy(): void {
    const usage = chatUsage.value;
    if (usage === null || usage.source !== 'connection' || usage.connectionId === null) return;
    usageCopyText.value = encodeUsageTransfer({
      connectionId: usage.connectionId,
      model: usage.model,
      parameters: usage.parameters,
    });
    usageCopyState.value = 'idle';
    usageCopyOpen.value = true;
  }

  function cancelUsageCopy(): void {
    usageCopyOpen.value = false;
    usageCopyText.value = '';
    usageCopyState.value = 'idle';
  }

  async function copyUsageText(): Promise<void> {
    const text = usageCopyText.value;
    if (text.length === 0) return;
    const clipboard: Clipboard | undefined =
      typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    try {
      if (clipboard === undefined) throw new Error('clipboard unavailable');
      await clipboard.writeText(text);
      if (usageCopyOpen.value && usageCopyText.value === text) usageCopyState.value = 'copied';
    } catch {
      // 剪贴板不可用时不假装成功：文本保持可见可选，由用户手动复制。
      if (usageCopyOpen.value && usageCopyText.value === text) usageCopyState.value = 'manual';
    }
  }

  /**
   * 派发一次探测并记下它实际使用的内容。只有受理成功才留下记录：被跳过、被拒绝
   * 或回包丢失时恢复上一份，上一份的结论不会借新记录算到未经测试的内容上。
   */
  async function sendUsageProbe(probe: UsageProbe): Promise<SnapshotUpdate | null> {
    const previous = usageProbe.value;
    usageProbe.value = { ...probe, parameters: probe.parameters.map((item) => ({ ...item })) };
    const update = await link.testConnection(
      {
        id: probe.connectionId,
        expectedVersion: probe.connectionVersion,
        expectedConnectionsRevision: connectionsRevision.value,
      },
      { model: probe.model, parameters: probe.parameters },
    );
    if (update === null || update.kind !== 'success') usageProbe.value = previous;
    return update;
  }

  /** 测试表单里这份尚未保存的用途：连接 + 模型 + 参数，凭据仍由连接提供。 */
  async function testUsageForm(): Promise<void> {
    if (usageForm.connectionId.length === 0) {
      usageNotice.value = '请先选择一条连接，再测试。';
      return;
    }
    const parameters = usageParametersOf(usageForm.parameters);
    if (!parameters.ok) {
      usageNotice.value = parameters.message;
      return;
    }
    const model = usageForm.model.trim();
    if (!isSafeModelName(model)) {
      usageNotice.value = '请先填写模型名称，再测试这份用途。';
      return;
    }
    const update = await sendUsageProbe({
      connectionId: usageForm.connectionId,
      connectionVersion: usageForm.expectedConnectionVersion,
      model,
      parameters: parameters.parameters,
      buddyId: link.activeBuddyId.value ?? '',
    });
    if (update?.kind === 'failure' && update.error.code === 'connection_stale') {
      usageError.value = '所选连接在你选中之后被修改，未执行测试。请核对后点击「按当前连接重新选择」。';
    }
  }

  /** 测试当前伙伴已保存的用途：连接、模型与参数都取已绑定的值。 */
  async function testBoundUsage(): Promise<void> {
    const usage = chatUsage.value;
    const connection = boundConnection.value;
    if (usage === null || usage.source !== 'connection' || connection === null) return;
    await sendUsageProbe({
      connectionId: connection.id,
      connectionVersion: connection.version,
      model: usage.model,
      parameters: usage.parameters,
      buddyId: link.activeBuddyId.value ?? '',
    });
  }

  Object.assign(link, {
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
    connections,
    chatUsage,
    connectionsRevision,
    usageBound,
    boundConnection,
    boundUsageSummary,
    usagePanelDirty,
    usageConnection,
    usageFormTest,
    usagePreviousTest,
    boundUsageTest,
    syncUsageForm,
    syncUsageBaseline,
    resetUsageDrafts,
    resetUsageForm,
    setUsageEditorMode,
    selectUsageConnection,
    reselectUsageConnection,
    onUsageModelInput,
    toggleUsageTransmission,
    noteUsageInteraction,
    applyChatUsage,
    settleUsageCommit,
    openUsagePaste,
    cancelUsagePaste,
    loadUsagePaste,
    openUsageCopy,
    cancelUsageCopy,
    copyUsageText,
    testUsageForm,
    testBoundUsage,
  });
}
