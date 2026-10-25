<script setup lang="ts">
// 设置 · 隐私与授权：撤回授权入口与本地保存状态展示。默认全部关闭；
// 开关类设置尚未开放，用统一空态说明，不放示例开关。
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import EmptyState from '../base/EmptyState.vue';
import NoteText from '../base/NoteText.vue';

defineProps<{
  activePage: PageId;
  revoked: boolean;
  canRequestRevoke: boolean;
  /** 本地原文保存是否启用（宿主状态，只读展示）。 */
  persistenceEnabled: boolean;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  revoke: [];
}>();
</script>

<template>
  <section
    class="page"
    data-page-view="privacy"
    aria-labelledby="page-privacy-title"
    :hidden="activePage !== 'privacy'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-privacy-title">隐私与授权</h1>
        <p>默认全部关闭；每一项都要你显式打开。</p>
      </div>
    </header>
    <div class="page-content">
      <section class="card">
        <div class="card-h"><h3>当前状态</h3></div>
        <div class="card-b form-grid">
          <ul class="privacy-status">
            <li>
              <span>本地保存会话原文</span>
              <span class="privacy-value">{{ persistenceEnabled ? '已启用' : '不可用' }}</span>
            </li>
            <li>
              <span>伙伴外传许可</span>
              <span class="privacy-value">按伙伴单独授予，见「能力」页</span>
            </li>
          </ul>
          <p class="panel-note">保存与诊断状态由应用管理，界面暂不提供开关；此处不放置示例开关。</p>
        </div>
      </section>
      <section class="card">
        <div class="card-h"><h3>授权</h3></div>
        <div class="card-b form-grid">
          <div class="panel-actions panel-actions-start">
            <BaseButton
              v-if="!revoked"
              variant="danger"
              data-testid="revoke-authorization-privacy"
              :disabled="!canRequestRevoke"
              @click="emit('revoke')"
            >
              撤回本次授权
            </BaseButton>
            <span v-else class="panel-note">授权已撤回；此处不提供重新授权。</span>
          </div>
          <NoteText>
            <template #icon>
              <svg class="icon" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
            </template>
            撤回后清空界面上的聊天、草稿、配置与记忆展示，且不能在此重新授权。
          </NoteText>
        </div>
      </section>
      <section class="card">
        <div class="card-h"><h3>尚未开放的设置</h3></div>
        <div class="card-b">
          <EmptyState title="尚未开放">
            <p>伙伴互发消息等多宠协作能力尚未实现；此处不放置示例开关。</p>
          </EmptyState>
        </div>
      </section>
    </div>
  </section>
</template>
