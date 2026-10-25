<script setup lang="ts">
// 能力页：这位伙伴的预设绑定、外传许可与连接编辑都在这里；V2-3 起这里是唯一
// 编辑入口。端点/模型/人设/Key/许可全部经既有 configure_model 原子命令提交，
// 不做多次调用拼伪事务。类型与高级参数宿主命令不接收，只作只读说明。
// 「设置 › API 预设」只读展示同一份预设目录，两页共用 presets 面板。
import { computed } from 'vue';
import type { ModelFormState } from '../../core/modelConfig';
import { PRESET_ADVANCED_PARAMS_TEXT, presetTypeText } from '../../core/presetCatalog';
import {
  buddyLabel as buddyDisplayLabel,
  credentialStatusText,
  transmissionStatusText,
} from '../../core/projection';
import type {
  BuddyView,
  ManagementExitView,
  ModelSettingsView,
  PanelName,
  PresetView,
} from '../../core/types';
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
  /** 配置表单的本地编辑；由 MainView 持有，撤权清场语义不变。 */
  modelForm: ModelFormState;
  modelPanelDirty: boolean;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  selectPreset: [preset: PresetView];
  applyModelSettings: [];
  modelIdentityInput: [];
  transmissionChange: [];
  noteModelInteraction: [];
  resetModelForm: [];
}>();

/** 当前活动预设的只读定义（类型/高级参数说明）来自宿主预设目录。 */
const activePresetView = computed<PresetView | null>(
  () => props.presets.find((preset) => preset.id === props.activePreset) ?? null,
);
const activePresetType = computed(() =>
  activePresetView.value === null ? '尚未绑定预设' : presetTypeText(activePresetView.value),
);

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
        <p v-if="panelNotice" class="panel-message" role="status">{{ panelNotice }}</p>
        <div class="panel-body">
          <div class="panel-status">
            <span>为 {{ buddyLabel }} 修改连接</span>
            <span>{{ transmissionStatusText(externalTransmissionAllowed) }}</span>
            <span>{{ credentialStatusText(modelSettings) }}</span>
            <span v-if="!persistenceEnabled">本地保存不可用</span>
          </div>

          <section class="card" aria-label="对话模型">
            <div class="card-h">
              <h3>对话模型</h3>
              <span class="sp"></span>
              <BaseButton variant="quiet" @click="requestPage('presets')">管理预设 ›</BaseButton>
            </div>
            <div class="card-b form-grid">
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
            </div>
          </section>

          <p v-if="modelChangeHint" class="chat-warning">{{ modelChangeHint }}</p>
          <p v-if="modelApplyNotice" class="panel-message" role="status">{{ modelApplyNotice }}</p>

          <form class="card panel-form" aria-label="连接与发送许可" @submit.prevent="applyModelSettings">
            <div class="card-h"><h3>连接与发送许可</h3></div>
            <div class="card-b form-grid">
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
                  <dd>{{ PRESET_ADVANCED_PARAMS_TEXT }}</dd>
                </div>
              </dl>
              <p class="panel-note">类型与高级参数属于预设定义，本页只读展示、不提交。</p>
              <p class="panel-note">
                API Key 只用于本次桌面应用进程，不写入会话存档或本地存储；应用成功后密码框会清空。
              </p>
              <p class="panel-note">配置 API Key 不等于允许外传；许可仅覆盖上方列出的内容。</p>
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
        预设绑定与发送许可只属于当前伙伴本次进程；换预设或修改端点、模型后许可会失效。资源本身在设置与资源库里维护。
      </NoteText>
    </div>
  </section>
</template>
