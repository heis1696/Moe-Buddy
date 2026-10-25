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

function buddyName(buddy: BuddyView): string {
  return buddyDisplayLabel(buddy);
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
        <h1 id="page-ability-title">能力与挂载</h1>
        <p>{{ activeBuddy ? buddyName(activeBuddy) : '当前伙伴' }}用哪个模型、能查什么、会什么。</p>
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
            <span>为 {{ activeBuddy ? buddyName(activeBuddy) : '当前伙伴' }} 修改连接</span>
            <span>{{ transmissionStatusText(externalTransmissionAllowed) }}</span>
            <span>{{ credentialStatusText(modelSettings) }}</span>
            <span v-if="!persistenceEnabled">本地保存不可用</span>
          </div>

          <section class="panel-block" aria-label="预设绑定">
            <h3>预设绑定</h3>
            <EmptyState v-if="presets.length === 0" title="还没有可用预设">
              <p>桌面宿主尚未返回预设；连接信息可在「设置 · API 预设」查看。</p>
            </EmptyState>
            <ul v-else class="preset-list">
              <li
                v-for="preset in presets"
                :key="preset.id"
                :class="{ selected: preset.id === activePreset }"
              >
                <div class="preset-text">
                  <strong>{{ preset.label || preset.id }}</strong>
                  <p class="panel-note">{{ presetTypeText(preset) }} · {{ preset.model }}</p>
                  <p class="panel-note preset-endpoint">{{ preset.endpoint }}</p>
                </div>
                <BaseButton
                  :disabled="!canMutate || preset.id === activePreset"
                  @click="selectPreset(preset)"
                >
                  {{ preset.id === activePreset ? '当前预设' : '使用此预设' }}
                </BaseButton>
              </li>
            </ul>
            <p class="panel-note">
              换预设后发送许可按规则失效，需要重新确认。绑定选择走既有 select_preset，连接编辑走
              configure_model 这一条原子命令；前端不会用多次调用拼出伪事务。
            </p>
            <div class="panel-actions">
              <BaseButton variant="quiet" @click="requestPage('presets')">查看设置 · API 预设</BaseButton>
            </div>
          </section>

          <p v-if="modelChangeHint" class="chat-warning">{{ modelChangeHint }}</p>
          <p v-if="modelApplyNotice" class="panel-message" role="status">{{ modelApplyNotice }}</p>

          <form class="panel-form" aria-label="连接与发送许可" @submit.prevent="applyModelSettings">
            <h3>连接与发送许可</h3>
            <BaseField label="端点">
              <input
                v-model="modelForm.endpoint"
                type="url"
                placeholder="https://…/v1/chat/completions"
                :disabled="!canMutate"
                @input="onModelIdentityInput"
              />
            </BaseField>
            <BaseField label="模型">
              <input
                v-model="modelForm.model"
                type="text"
                :disabled="!canMutate"
                @input="onModelIdentityInput"
              />
            </BaseField>
            <BaseField label="人设">
              <textarea
                v-model="modelForm.persona"
                rows="3"
                :disabled="!canMutate"
                @input="noteModelInteraction"
              />
            </BaseField>
            <label class="checkbox-row">
              <input
                v-model="modelForm.allowTransmission"
                type="checkbox"
                :disabled="!canMutate"
                @change="onTransmissionChange"
              />
              允许本次请求向端点发送人设、获准私密记忆和当前会话内容
            </label>
            <BaseField label="API Key">
              <input
                v-model="modelForm.apiKeyInput"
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
            <label class="checkbox-row">
              <input
                v-model="modelForm.clearApiKey"
                type="checkbox"
                :disabled="!canMutate || modelForm.apiKeyInput.length > 0"
                @change="noteModelInteraction"
              />
              本次不使用 / 清除 API Key（以空串显式替换）
            </label>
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
            <p class="panel-note">
              类型（协议）与高级参数属于宿主预设定义，configure_model 不接收这两项，因此本轮只读展示、不提交。
            </p>
            <p class="panel-note">API Key 只用于本次桌面宿主进程，不写入快照或本地存储；应用成功后密码框会清空。</p>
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
          </form>

          <section class="panel-block">
            <h3>知识库挂载</h3>
            <EmptyState title="尚未开放">
              <p>知识库维护与挂载属资源库后续阶段；此处不放置示例数据。</p>
            </EmptyState>
          </section>
          <section class="panel-block">
            <h3>Skill 挂载</h3>
            <EmptyState title="尚未开放">
              <p>Skill 加载尚未接入；此处不放置示例数据。</p>
            </EmptyState>
          </section>
          <section class="panel-block">
            <h3>工具挂载</h3>
            <EmptyState title="尚未开放">
              <p>工具执行属后续阶段；此处不放置示例数据。</p>
            </EmptyState>
          </section>
        </div>
      </section>
      <p v-else class="panel-closed-hint">
        能力页对应的面板尚未打开；从侧栏重新进入「能力」即可恢复。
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
