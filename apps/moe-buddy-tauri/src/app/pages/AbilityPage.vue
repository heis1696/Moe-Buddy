<script setup lang="ts">
// 能力页：这位伙伴的对话模型、外传许可与连接编辑都在这里。
// - 应用连接（常规）：选择一条应用级连接，独立保存模型与受支持参数，经
//   bind_chat_usage 一次提交；版本取用户选中连接那一刻看到的值。
// - 内联端点（历史）：尚未改用连接的伙伴沿用既有 configure_model 原子表单，
//   不做多次调用拼凑。已引用连接后不能再改回内联端点。
// 「设置 › API 预设」维护连接本身；两页共用 presets 面板。
import { computed } from 'vue';
import type {
  ChatUsageFormState,
  UsageConnectionState,
  UsagePreviousTest,
} from '../../core/chatUsageForm';
import { CHAT_COMPLETIONS_PATH, CHAT_PROTOCOL } from '../../core/connectionForm';
import type { ModelFormState } from '../../core/modelConfig';
import {
  buddyLabel as buddyDisplayLabel,
  connectionCredentialText,
  connectionTestLabel,
  connectionTestSubject,
  credentialStatusText,
  endpointKindText,
  parameterText,
  transmissionStatusText,
} from '../../core/projection';
import type {
  BuddyView,
  ConnectionTestView,
  ConnectionView,
  ManagementExitView,
  ModelSettingsView,
  PanelName,
  PresetView,
} from '../../core/types';
import { USAGE_PARAMETERS } from '../../core/usageParameters';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import BaseField from '../base/BaseField.vue';
import BasePill from '../base/BasePill.vue';
import EmptyState from '../base/EmptyState.vue';
import NoteText from '../base/NoteText.vue';

const props = defineProps<{
  activePage: PageId;
  activeBuddy: BuddyView | null;
  panelBusy: boolean;
  managementExitConfirmation: ManagementExitView | null;
  activePanel: PanelName | null;
  panelNotice: string | null;
  externalTransmissionAllowed: boolean;
  persistenceEnabled: boolean;
  activePreset: string;
  presets: PresetView[];
  modelSettings: ModelSettingsView | null;
  modelChangeHint: string | null;
  modelApplyNotice: string | null;
  canMutate: boolean;
  /** 历史内联配置表单的本地编辑；由 MainView 持有，撤权清场语义不变。 */
  modelForm: ModelFormState;
  modelPanelDirty: boolean;
  /** 应用级连接目录与这位伙伴的连接用途草稿。 */
  connections: ConnectionView[];
  usageForm: ChatUsageFormState;
  usageEditorMode: 'connection' | 'inline';
  /** 当前伙伴的聊天用途已绑定连接；此时只提供连接用途表单。 */
  usageBound: boolean;
  usagePanelDirty: boolean;
  /** 当前伙伴已保存一份连接用途，可以复制给其他伙伴。 */
  canCopyUsage: boolean;
  usageConnection: UsageConnectionState;
  /** 表单这份用途（连接 + 模型 + 参数）的测试结论。 */
  usageFormTest: ConnectionTestView | null;
  /** 草稿在测试之后改过：最近一次探测只作为「上一次测试」展示，写明测试时的模型与参数。 */
  usagePreviousTest: UsagePreviousTest | null;
  connectionTestPending: boolean;
  usageNotice: string | null;
  usageError: string | null;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  selectPreset: [preset: PresetView];
  applyModelSettings: [];
  modelIdentityInput: [];
  transmissionChange: [];
  noteModelInteraction: [];
  resetModelForm: [];
  setUsageMode: [mode: 'connection' | 'inline'];
  selectUsageConnection: [connectionId: string];
  reselectUsageConnection: [];
  /** 模型改动后需复验发送许可；其余编辑只推进交互代际。 */
  usageModelInput: [];
  usageInteraction: [];
  toggleUsageTransmission: [];
  applyUsage: [];
  resetUsage: [];
  openUsagePaste: [];
  openUsageCopy: [];
  testUsage: [];
}>();

/** 当前活动预设的只读定义（类型说明）来自宿主预设目录。 */
const activePresetView = computed<PresetView | null>(
  () => props.presets.find((preset) => preset.id === props.activePreset) ?? null,
);
const activePresetType = computed(() =>
  activePresetView.value === null ? '尚未绑定预设' : presetTypeText(activePresetView.value),
);

/** 内联预设的类型只做只读说明：取宿主 provider，空串不虚构。 */
function presetTypeText(preset: PresetView): string {
  const provider = preset.provider.trim();
  return provider.length > 0 ? provider : '类型未提供';
}

function requestPage(page: PageId): void {
  emit('navigate', page);
}

function selectPreset(preset: PresetView): void {
  emit('selectPreset', preset);
}

function applyModelSettings(): void {
  emit('applyModelSettings');
}

function onModelIdentityInput(): void {
  emit('modelIdentityInput');
}

function onTransmissionChange(): void {
  emit('transmissionChange');
}

function noteModelInteraction(): void {
  emit('noteModelInteraction');
}

function resetModelForm(): void {
  emit('resetModelForm');
}

/** 预设绑定改为 select.input：change 时按 id 找回预设对象再走既有 selectPreset 编排。 */
function onPresetSelect(event: Event): void {
  const id = String((event.target as HTMLSelectElement).value);
  const preset = props.presets.find((item) => item.id === id);
  if (preset) selectPreset(preset);
}

/** 外传许可开关：等价于原复选框的 v-model 切换，再沿用既有 interaction 编排。 */
function toggleTransmission(): void {
  props.modelForm.allowTransmission = !props.modelForm.allowTransmission;
  onTransmissionChange();
}

/** 清除 Key 小开关：语义与原复选框一致（Key 输入非空时禁用）。 */
function toggleClearKey(): void {
  props.modelForm.clearApiKey = !props.modelForm.clearApiKey;
  noteModelInteraction();
}

function buddyName(buddy: BuddyView): string {
  return buddyDisplayLabel(buddy);
}

const buddyLabel = computed(() => (props.activeBuddy ? buddyName(props.activeBuddy) : '当前伙伴'));
const boundPresetLabel = computed(
  () => activePresetView.value?.label || activePresetView.value?.id || '当前预设',
);
const boundPresetHelp = computed(() =>
  activePresetView.value === null ? null : activePresetView.value.endpoint,
);

/** 表单选中的连接条目，不区分版本是否过期；用于展示名称与地址。 */
const selectedConnection = computed<ConnectionView | null>(() => {
  const state = props.usageConnection;
  if (state.kind === 'current') return state.connection;
  if (state.kind === 'stale') return state.current;
  return null;
});

/** 所选连接当前解析出的聊天请求地址；实际解析在宿主，这里只作提示。 */
const chatEndpointPreview = computed<string | null>(() => {
  const connection = selectedConnection.value;
  if (connection === null || connection.protocol !== CHAT_PROTOCOL) return null;
  if (connection.endpointKind === 'complete') return connection.endpoint;
  return `${connection.endpoint.replace(/\/+$/, '')}${CHAT_COMPLETIONS_PATH}`;
});

const connectionHint = computed(() => {
  const connection = selectedConnection.value;
  if (connection === null) return '连接由「设置 · API 预设」维护；这里只选择，不修改它的地址与 Key。';
  return `${connection.endpoint} · ${endpointKindText(connection.endpointKind)}`;
});

const targetName = computed(() => selectedConnection.value?.name ?? '所选连接');

/** 发送许可以所选连接当前有可用 Key 为前提；连接过期时先重新选择。 */
const transmissionAvailable = computed(
  () => props.usageConnection.kind === 'current' && props.usageConnection.connection.hasApiKey,
);

/** 上一次测试时的参数一行文本；当时没有启用参数就如实写明。 */
const previousParametersText = computed(() => {
  const text = parameterText(props.usagePreviousTest?.parameters ?? []);
  return text.length > 0 ? text : '未启用参数';
});

const transmissionHelp = computed(() => {
  if (props.usageConnection.kind === 'current' && !props.usageConnection.connection.hasApiKey) {
    return '这条连接本次进程没有可用的 API Key，暂时不能允许外传；请先在「设置 · API 预设」为它填写。';
  }
  return '许可只属于这位伙伴的本次进程；换连接、改模型或连接地址变化后需重新允许。';
});

/** 连接用途表单是受控值：页面只把输入写回草稿，许可复验与交互代际由编排层处理。 */
function onUsageModelInput(event: Event): void {
  const target = event.target as HTMLInputElement;
  props.usageForm.model = target.value;
  emit('usageModelInput');
}

function onUsagePersonaInput(event: Event): void {
  const target = event.target as HTMLTextAreaElement;
  props.usageForm.persona = target.value;
  emit('usageInteraction');
}

function onUsageConnectionSelect(event: Event): void {
  const id = String((event.target as HTMLSelectElement).value);
  emit('selectUsageConnection', id);
}

function onUsageParameterInput(index: number, event: Event): void {
  const target = event.target as HTMLInputElement | HTMLSelectElement;
  const draft = props.usageForm.parameters[index];
  if (draft !== undefined) draft.text = target.value;
  emit('usageInteraction');
}

function toggleUsageParameter(index: number): void {
  const draft = props.usageForm.parameters[index];
  if (draft !== undefined) draft.enabled = !draft.enabled;
  emit('usageInteraction');
}

function setUsageMode(mode: 'connection' | 'inline'): void {
  emit('setUsageMode', mode);
}

/** 参数规格与显示名都来自允许集合；不在集合里的名称不会被渲染。 */
function parameterSpec(name: string) {
  return USAGE_PARAMETERS.find((item) => item.name === name);
}

function parameterLabel(name: string): string {
  return parameterSpec(name)?.label ?? name;
}
</script>

<template>
  <section
    class="page"
    data-page-view="ability"
    aria-labelledby="page-ability-title"
    :hidden="activePage !== 'ability'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-ability-title">能力</h1>
        <p>{{ buddyLabel }}用哪个模型、能查什么、会什么、能动什么。资源本身在设置与资源库里维护。</p>
      </div>
      <div class="heading-actions">
        <BasePill tone="neutral">
          <svg class="icon icon-sm" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
          {{ externalTransmissionAllowed ? '已允许发送' : '尚未允许发送' }}
        </BasePill>
        <BaseButton
          variant="quiet"
          :disabled="panelBusy || managementExitConfirmation !== null"
          @click="requestPage('chat')"
        >
          返回对话
        </BaseButton>
      </div>
    </header>
    <div class="page-content">
      <section v-if="activePanel === 'presets'" class="panel-shell" aria-label="能力">
        <div class="panel-body">
          <div class="panel-status">
            <span>为 {{ buddyLabel }} 配置对话模型</span>
            <span>{{ transmissionStatusText(externalTransmissionAllowed) }}</span>
            <span>{{ credentialStatusText(modelSettings) }}</span>
            <span v-if="!persistenceEnabled">本地保存不可用</span>
          </div>
          <p v-if="panelNotice" class="panel-message" role="status">{{ panelNotice }}</p>

          <section class="card" aria-label="对话模型" data-testid="usage-editor">
            <div class="card-h">
              <h3>对话模型</h3>
              <span class="sp"></span>
              <BaseButton variant="quiet" @click="requestPage('presets')">管理连接 ›</BaseButton>
            </div>
            <div class="card-b form-grid">
              <div v-if="!usageBound" class="mode-switch" role="group" aria-label="配置方式">
                <button
                  type="button"
                  class="mode-tab"
                  data-testid="usage-mode-connection"
                  :aria-pressed="usageEditorMode === 'connection'"
                  :disabled="!canMutate"
                  @click="setUsageMode('connection')"
                >
                  应用连接
                </button>
                <button
                  type="button"
                  class="mode-tab"
                  data-testid="usage-mode-inline"
                  :aria-pressed="usageEditorMode === 'inline'"
                  :disabled="!canMutate"
                  @click="setUsageMode('inline')"
                >
                  内联端点
                </button>
              </div>

              <template v-if="usageEditorMode === 'connection'">
                <EmptyState
                  v-if="connections.length === 0"
                  title="还没有可用连接"
                  data-testid="usage-no-connections"
                >
                  <p>先在「设置 · API 预设」新建一条连接，再回来选择它并设置模型与参数。</p>
                  <BaseButton variant="quiet" @click="requestPage('presets')">前往设置新建连接</BaseButton>
                </EmptyState>
                <form
                  v-else
                  class="panel-form"
                  aria-label="连接与发送许可"
                  data-testid="usage-form"
                  @submit.prevent="$emit('applyUsage')"
                >
                  <div class="form-grid">
                    <BaseField label="连接" :hint="connectionHint">
                      <select
                        class="input"
                        data-testid="usage-connection-select"
                        :value="usageForm.connectionId"
                        :disabled="!canMutate"
                        @change="onUsageConnectionSelect"
                      >
                        <option value="" disabled>请选择连接</option>
                        <option
                          v-for="connection in connections"
                          :key="connection.id"
                          :value="connection.id"
                        >
                          {{ connection.name }} · {{ connection.protocol }}
                        </option>
                      </select>
                    </BaseField>
                    <p
                      v-if="usageConnection.kind === 'stale'"
                      class="chat-warning usage-stale"
                      role="status"
                      data-testid="usage-connection-stale"
                    >
                      所选连接在你选中之后被更新，当前服务地址是 {{ usageConnection.current.endpoint }}。请核对后重新选择；在那之前保存会被拒绝，草稿会保留。
                      <BaseButton
                        variant="quiet"
                        :disabled="!canMutate"
                        data-testid="usage-connection-reselect"
                        @click="$emit('reselectUsageConnection')"
                      >
                        按当前连接重新选择
                      </BaseButton>
                    </p>
                    <p
                      v-else-if="usageConnection.kind === 'missing'"
                      class="chat-warning"
                      role="status"
                      data-testid="usage-connection-missing"
                    >
                      所选连接已不在连接目录中，请重新选择。
                    </p>
                    <dl
                      v-if="selectedConnection !== null"
                      class="preset-facts"
                    >
                      <div class="buddy-detail-line">
                        <dt>聊天请求地址</dt>
                        <dd>{{ chatEndpointPreview ?? '该协议暂不用于聊天' }}</dd>
                      </div>
                      <div class="buddy-detail-line">
                        <dt>API Key</dt>
                        <dd>{{ connectionCredentialText(selectedConnection.hasApiKey) }}</dd>
                      </div>
                    </dl>
                    <BaseField label="模型" hint="模型名称由服务商提供；参数只属于这位伙伴，不随连接共享。">
                      <input
                        class="input"
                        type="text"
                        data-testid="usage-model"
                        :value="usageForm.model"
                        :disabled="!canMutate"
                        placeholder="例如：deepseek-chat"
                        @input="onUsageModelInput"
                      />
                    </BaseField>
                    <fieldset class="param-set" aria-label="参数">
                      <legend class="param-legend">参数</legend>
                      <div
                        v-for="(draft, index) in usageForm.parameters"
                        :key="draft.name"
                        class="param-row"
                        :class="{ 'has-value': draft.enabled }"
                        :data-parameter="draft.name"
                      >
                        <button
                          type="button"
                          class="mini-switch"
                          role="switch"
                          :aria-label="`启用${parameterLabel(draft.name)}`"
                          :aria-checked="draft.enabled"
                          :disabled="!canMutate"
                          @click="toggleUsageParameter(index)"
                        ></button>
                        <span class="param-name">{{ parameterLabel(draft.name) }}</span>
                        <select
                          v-if="draft.enabled && parameterSpec(draft.name)?.kind === 'text'"
                          class="input param-input"
                          :aria-label="`${parameterLabel(draft.name)} 取值`"
                          :disabled="!canMutate"
                          :value="draft.text"
                          @change="onUsageParameterInput(index, $event)"
                        >
                          <option
                            v-for="option in parameterSpec(draft.name)?.options ?? []"
                            :key="option"
                            :value="option"
                          >
                            {{ option }}
                          </option>
                        </select>
                        <input
                          v-else-if="draft.enabled"
                          class="input param-input"
                          :type="parameterSpec(draft.name)?.kind === 'integer' ? 'text' : 'number'"
                          step="any"
                          :aria-label="`${parameterLabel(draft.name)} 取值`"
                          :disabled="!canMutate"
                          :value="draft.text"
                          @input="onUsageParameterInput(index, $event)"
                        />
                      </div>
                    </fieldset>
                    <BaseField label="人设">
                      <textarea
                        class="input"
                        rows="3"
                        data-testid="usage-persona"
                        :value="usageForm.persona"
                        :disabled="!canMutate"
                        @input="onUsagePersonaInput"
                      ></textarea>
                    </BaseField>
                    <div
                      class="consent"
                      :class="{ on: usageForm.allowTransmission }"
                      data-testid="consent-transmission-usage"
                    >
                      <button
                        type="button"
                        class="switch"
                        role="switch"
                        aria-label="允许外传"
                        :aria-checked="usageForm.allowTransmission"
                        :disabled="!canMutate || !transmissionAvailable"
                        @click="$emit('toggleUsageTransmission')"
                      ></button>
                      <div>
                        <strong>允许{{ buddyLabel }}把以下内容发往「{{ targetName }}」</strong>
                        <ul>
                          <li>伙伴人设</li>
                          <li>获准注入的私密记忆</li>
                          <li>当前会话内容</li>
                        </ul>
                        <p class="panel-note">{{ transmissionHelp }}</p>
                      </div>
                    </div>
                    <p v-if="usageError" class="chat-failure" role="alert" data-testid="usage-error">
                      {{ usageError }}
                    </p>
                    <p v-if="usageNotice" class="panel-message" role="status">{{ usageNotice }}</p>
                    <div
                      v-if="usageFormTest !== null"
                      class="connection-test"
                      :data-status="usageFormTest.status"
                      role="status"
                      data-testid="usage-test-result"
                    >
                      <BasePill tone="neutral">
                        连接测试 · {{ connectionTestLabel(usageFormTest.status) }}
                      </BasePill>
                      <span class="connection-test-text">
                        {{ connectionTestSubject(usageFormTest) }}：{{ usageFormTest.message }}
                      </span>
                      <span v-if="usageFormTest.httpStatus !== null" class="panel-note">
                        HTTP {{ usageFormTest.httpStatus }} · {{ usageFormTest.elapsedMs }} ms
                      </span>
                    </div>
                    <div
                      v-else-if="usagePreviousTest !== null"
                      class="connection-test is-previous"
                      :data-status="usagePreviousTest.view.status"
                      role="status"
                      data-testid="usage-test-previous"
                    >
                      <BasePill tone="neutral">
                        上一次测试 · {{ connectionTestLabel(usagePreviousTest.view.status) }}
                      </BasePill>
                      <span class="connection-test-text">
                        测试时的用途：{{ usagePreviousTest.connectionName }} · 模型 {{ usagePreviousTest.model }}（{{ previousParametersText }}）：{{ usagePreviousTest.view.message }}
                      </span>
                      <span v-if="usagePreviousTest.view.httpStatus !== null" class="panel-note">
                        HTTP {{ usagePreviousTest.view.httpStatus }} · {{ usagePreviousTest.view.elapsedMs }} ms
                      </span>
                      <span class="panel-note">
                        模型或参数在这之后改动过；这份结论只对应测试时的内容，不代表当前草稿已通过，请重新测试。
                      </span>
                    </div>
                    <p class="panel-note">
                      API Key 归连接所有，只在本次桌面应用进程内使用；这里不输入也不回显 Key。
                    </p>
                    <p class="panel-note">
                      配置 API Key 不等于允许外传；许可仅覆盖上方列出的内容，且只属于这位伙伴。
                    </p>
                    <div class="panel-actions panel-actions-start">
                      <BaseButton
                        variant="quiet"
                        :disabled="!canMutate || usagePanelDirty"
                        data-testid="usage-paste"
                        @click="$emit('openUsagePaste')"
                      >
                        粘贴用途
                      </BaseButton>
                      <BaseButton
                        v-if="canCopyUsage"
                        variant="quiet"
                        :disabled="!canMutate"
                        data-testid="usage-copy"
                        @click="$emit('openUsageCopy')"
                      >
                        复制当前用途
                      </BaseButton>
                      <BaseButton
                        variant="quiet"
                        :disabled="!canMutate || connectionTestPending || usageForm.connectionId === ''"
                        data-testid="usage-test"
                        @click="$emit('testUsage')"
                      >
                        {{ connectionTestPending ? '测试中…' : '测试连接' }}
                      </BaseButton>
                    </div>
                    <p class="panel-note">
                      连接测试只向所选连接发送这条用途的模型、参数和一条固定的短消息，不带人设、记忆或聊天记录；结论与聊天回复分别显示，也不会允许外传。
                    </p>
                    <div class="panel-actions">
                      <BaseButton
                        variant="quiet"
                        :disabled="!canMutate || !usagePanelDirty"
                        @click="$emit('resetUsage')"
                      >
                        放弃修改
                      </BaseButton>
                      <BaseButton variant="primary" type="submit" :disabled="!canMutate">
                        保存用途
                      </BaseButton>
                    </div>
                  </div>
                </form>
              </template>

              <form
                v-else
                class="panel-form"
                aria-label="内联端点与发送许可"
                data-testid="inline-form"
                @submit.prevent="applyModelSettings"
              >
                <div class="form-grid">
                  <p class="panel-note">
                    内联端点是历史配置方式：地址与模型只属于这位伙伴，不支持参数。改用应用连接后，同一条连接可供多位伙伴共用。
                  </p>
                  <EmptyState v-if="presets.length === 0" title="还没有可用预设">
                    <p>桌面应用尚未返回预设；连接信息可在「设置 · API 预设」查看。</p>
                  </EmptyState>
                  <template v-else>
                    <BaseField label="绑定的 API 预设" :hint="boundPresetHelp ?? undefined">
                      <select
                        class="input"
                        data-testid="ability-preset-select"
                        :value="activePreset"
                        :disabled="!canMutate"
                        @change="onPresetSelect"
                      >
                        <option v-for="preset in presets" :key="preset.id" :value="preset.id">
                          {{ preset.label || preset.id }} · {{ preset.model }}
                        </option>
                      </select>
                    </BaseField>
                    <p class="panel-note">
                      换预设后发送许可按规则失效，需要重新允许；连接修改是单次提交，没有中间态。
                    </p>
                  </template>
                  <BaseField label="端点">
                    <input
                      v-model="modelForm.endpoint"
                      class="input"
                      type="url"
                      placeholder="https://…/v1/chat/completions"
                      :disabled="!canMutate"
                      @input="onModelIdentityInput"
                    />
                  </BaseField>
                  <BaseField label="模型">
                    <input
                      v-model="modelForm.model"
                      class="input"
                      type="text"
                      :disabled="!canMutate"
                      @input="onModelIdentityInput"
                    />
                  </BaseField>
                  <BaseField label="人设">
                    <textarea
                      v-model="modelForm.persona"
                      class="input"
                      rows="3"
                      :disabled="!canMutate"
                      @input="noteModelInteraction"
                    />
                  </BaseField>
                  <BaseField label="API Key">
                    <input
                      v-model="modelForm.apiKeyInput"
                      class="input"
                      type="password"
                      autocomplete="off"
                      :disabled="!canMutate"
                      @input="noteModelInteraction"
                      :placeholder="
                        modelSettings?.hasApiKey
                          ? '已保存本次进程凭据；留空表示保留'
                          : '未配置；留空表示不使用'
                      "
                    />
                  </BaseField>
                  <div class="mini-row">
                    <button
                      type="button"
                      class="mini-switch"
                      role="switch"
                      aria-label="清除 API Key"
                      :aria-checked="modelForm.clearApiKey"
                      :disabled="!canMutate || modelForm.apiKeyInput.length > 0"
                      @click="toggleClearKey"
                    ></button>
                    <span>本次不使用 / 清除 API Key（以空串显式替换）</span>
                  </div>
                  <div
                    class="consent"
                    :class="{ on: modelForm.allowTransmission }"
                    data-testid="consent-transmission"
                  >
                    <button
                      type="button"
                      class="switch"
                      role="switch"
                      aria-label="允许外传"
                      :aria-checked="modelForm.allowTransmission"
                      :disabled="!canMutate"
                      @click="toggleTransmission"
                    ></button>
                    <div>
                      <strong>允许{{ buddyLabel }}把以下内容发往「{{ boundPresetLabel }}」</strong>
                      <ul>
                        <li>伙伴人设</li>
                        <li>获准注入的私密记忆</li>
                        <li>当前会话内容</li>
                      </ul>
                      <p class="panel-note">许可只属于这位伙伴的本次进程；换预设或重启后需重新允许。</p>
                    </div>
                  </div>
                  <dl class="preset-facts">
                    <div class="buddy-detail-line">
                      <dt>类型</dt>
                      <dd>{{ activePresetType }}</dd>
                    </div>
                    <div class="buddy-detail-line">
                      <dt>高级参数</dt>
                      <dd>内联端点不支持参数；改用应用连接后可设置</dd>
                    </div>
                  </dl>
                  <p class="panel-note">类型与高级参数属于预设定义，本页只读展示、不提交。</p>
                  <p class="panel-note">
                    API Key 只用于本次桌面应用进程，不写入会话存档或本地存储；应用成功后密码框会清空。
                  </p>
                  <p class="panel-note">配置 API Key 不等于允许外传；许可仅覆盖上方列出的内容。</p>
                  <p v-if="modelChangeHint" class="chat-warning" data-testid="model-change-hint">
                    {{ modelChangeHint }}
                  </p>
                  <p v-if="modelApplyNotice" class="panel-message" role="status" data-testid="model-apply-notice">
                    {{ modelApplyNotice }}
                  </p>
                  <div class="panel-actions">
                    <BaseButton
                      variant="quiet"
                      :disabled="!canMutate || !modelPanelDirty"
                      @click="resetModelForm"
                    >
                      放弃修改
                    </BaseButton>
                    <BaseButton variant="primary" type="submit" :disabled="!canMutate">应用配置</BaseButton>
                  </div>
                </div>
              </form>
            </div>
          </section>

          <section class="card">
            <div class="card-h"><h3>知识库</h3><span class="sp"></span><span class="panel-note">可查阅，不可写入</span></div>
            <div class="card-b">
              <EmptyState title="尚未开放">
                <p>知识库维护与挂载将在资源库开放；此处不放置示例数据。</p>
              </EmptyState>
            </div>
          </section>
          <section class="card">
            <div class="card-h"><h3>Skill</h3></div>
            <div class="card-b">
              <EmptyState title="尚未开放">
                <p>Skill 加载尚未接入；此处不放置示例数据。</p>
              </EmptyState>
            </div>
          </section>
          <section class="card">
            <div class="card-h"><h3>工具权限</h3><span class="sp"></span><span class="panel-note">模型只能提议，执行由应用裁决并留回执</span></div>
            <div class="card-b">
              <EmptyState title="尚未开放">
                <p>工具执行将在后续版本开放；此处不放置示例数据。</p>
              </EmptyState>
            </div>
          </section>
        </div>
      </section>
      <p v-else class="panel-closed-hint">
        能力页对应的面板未打开；从侧栏重新进入「能力」即可恢复。
      </p>
      <NoteText class="ability-note">
        <template #icon>
          <svg class="icon" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
        </template>
        连接绑定与发送许可只属于当前伙伴本次进程；换连接、修改模型或连接地址变化后许可会失效。连接本身在设置里维护。
      </NoteText>
    </div>
  </section>
</template>
