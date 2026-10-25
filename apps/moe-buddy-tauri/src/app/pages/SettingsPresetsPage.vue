<script setup lang="ts">
// 设置 · API 预设（V2-3 下沉后的只读形态）：按宿主预设目录列出端点、模型、
// Key 状态（不回显正文）、类型、高级参数与绑定该预设的伙伴。
// 编辑统一在「伙伴 · 能力」页用既有 configure_model 原子命令完成；本页零 IPC。
import type { PresetCatalog } from '../../core/presetCatalog';
import { PRESET_ADVANCED_PARAMS_TEXT } from '../../core/presetCatalog';
import { buddyLabel as buddyDisplayLabel, transmissionStatusText } from '../../core/projection';
import type {
  BuddyView,
  ManagementExitView,
  PanelName,
} from '../../core/types';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import BasePill from '../base/BasePill.vue';
import EmptyState from '../base/EmptyState.vue';

defineProps<{
  activePage: PageId;
  activeBuddy: BuddyView | null;
  panelBusy: boolean;
  managementExitConfirmation: ManagementExitView | null;
  activePanel: PanelName | null;
  panelNotice: string | null;
  externalTransmissionAllowed: boolean;
  persistenceEnabled: boolean;
  presetCatalog: PresetCatalog;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
}>();

function requestPage(page: PageId): void {
  emit('navigate', page);
}

function buddyName(buddy: BuddyView): string {
  return buddyDisplayLabel(buddy);
}
</script>

<template>
  <section
    class="page"
    data-page-view="presets"
    aria-labelledby="page-presets-title"
    :hidden="activePage !== 'presets'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-presets-title">API 预设</h1>
        <p>连接信息集中在这里；伙伴只绑定预设，发送许可仍由每位伙伴单独给。</p>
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
      <section v-if="activePanel === 'presets'" class="panel-shell" aria-label="API 预设">
        <p v-if="panelNotice" class="panel-message" role="status">{{ panelNotice }}</p>
        <div class="panel-body">
          <div class="panel-status">
            <span>设置级预设目录 · 只读</span>
            <span>当前伙伴：{{ activeBuddy ? buddyName(activeBuddy) : '待新建' }}</span>
            <span>{{ transmissionStatusText(externalTransmissionAllowed) }}</span>
            <span v-if="!persistenceEnabled">本地保存不可用</span>
          </div>
          <p class="panel-note" data-testid="presets-readonly-notice">
            连接修改暂在伙伴能力页：端点、模型、人设、Key 与发送许可都在「伙伴 · 能力」的同一张连接表单里提交，本页只读展示，不派发任何命令。
          </p>

          <EmptyState v-if="presetCatalog.rows.length === 0" title="还没有可用预设">
            <p>桌面应用尚未返回预设；此处不放置示例数据。</p>
          </EmptyState>
          <template v-else>
            <section
              v-for="row in presetCatalog.rows"
              :key="row.preset.id"
              class="card preset-card"
              :data-testid="`preset-card-${row.preset.id}`"
              :aria-label="`预设 ${row.preset.label || row.preset.id}`"
            >
              <div class="card-h">
                <div class="preset-text">
                  <strong>{{ row.preset.label || row.preset.id }}</strong>
                  <p class="panel-note">{{ row.typeText }} · {{ row.preset.model }}</p>
                </div>
                <span class="sp"></span>
                <BasePill v-if="row.isActive" tone="neutral">当前伙伴在用</BasePill>
              </div>
              <div class="card-b">
                <dl class="preset-facts">
                  <div class="buddy-detail-line">
                    <dt>类型</dt>
                    <dd>{{ row.typeText }}</dd>
                  </div>
                  <div class="buddy-detail-line">
                    <dt>端点</dt>
                    <dd>{{ row.preset.endpoint }}</dd>
                  </div>
                  <div class="buddy-detail-line">
                    <dt>模型</dt>
                    <dd>{{ row.preset.model }}</dd>
                  </div>
                  <div class="buddy-detail-line">
                    <dt>API Key</dt>
                    <dd>{{ row.credentialText }}</dd>
                  </div>
                  <div class="buddy-detail-line">
                    <dt>高级参数</dt>
                    <dd>{{ PRESET_ADVANCED_PARAMS_TEXT }}</dd>
                  </div>
                </dl>
                <div class="preset-bindings">
                  <span class="panel-note">绑定此预设的伙伴</span>
                  <template v-if="row.boundBuddies.length > 0">
                    <BasePill
                      v-for="binding in row.boundBuddies"
                      :key="binding.buddy.id"
                      tone="neutral"
                    >
                      {{ buddyName(binding.buddy) }}
                      <template v-if="binding.source === 'observed'"> · 本次进程观察到</template>
                    </BasePill>
                  </template>
                  <span v-else class="panel-note">本次进程尚未观察到绑定。</span>
                </div>
              </div>
            </section>
            <p v-if="presetCatalog.unobservedBuddyCount > 0" class="panel-note">
              另有 {{ presetCatalog.unobservedBuddyCount }} 位伙伴的绑定尚未确认：应用只返回当前伙伴的绑定，切换伙伴后本页才补充显示。
            </p>
          </template>
          <p class="panel-note">
            修改端点或模型后，已绑定伙伴的发送许可会失效，需要在各自的「能力」里重新允许；配置 API Key 不等于允许外传。
          </p>
          <div class="panel-actions">
            <BaseButton variant="quiet" @click="requestPage('ability')">前往伙伴 · 能力修改</BaseButton>
          </div>
        </div>
      </section>
      <p v-else class="panel-closed-hint">
        API 预设面板未打开；从侧栏重新进入「API 预设」即可恢复。
      </p>
    </div>
  </section>
</template>
