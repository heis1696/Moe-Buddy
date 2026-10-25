<script setup lang="ts">
// 设置 · 通用：界面深浅色偏好与退出应用。其余应用级开关尚未开放，
// 用统一空态说明，不放示例开关。
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import EmptyState from '../base/EmptyState.vue';

defineProps<{
  activePage: PageId;
  /** 深浅色偏好：system 跟随系统；由 MainView 持有（应用级前端偏好）。 */
  themePreference: 'system' | 'light' | 'dark';
  /** 退出是否可用；与顶栏退出按钮同一语义。 */
  canQuit: boolean;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  setThemePreference: [preference: 'system' | 'light' | 'dark'];
  quit: [];
}>();

const OPTIONS = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
] as const;

</script>

<template>
  <section
    class="page"
    data-page-view="general"
    aria-labelledby="page-general-title"
    :hidden="activePage !== 'general'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-general-title">通用</h1>
        <p>应用级行为。</p>
      </div>
    </header>
    <div class="page-content">
      <section class="card">
        <div class="card-h"><h3>界面外观</h3></div>
        <div class="card-b form-grid">
          <div class="seg" role="group" aria-label="深浅色偏好">
            <button
              v-for="option in OPTIONS"
              :key="option.value"
              type="button"
              :data-testid="`theme-preference-${option.value}`"
              :aria-pressed="themePreference === option.value"
              @click="emit('setThemePreference', option.value)"
            >
              {{ option.label }}
            </button>
          </div>
          <p class="panel-note">深浅色是应用级前端偏好，本次运行内生效；默认跟随系统。</p>
        </div>
      </section>
      <section class="card">
        <div class="card-h"><h3>退出应用</h3></div>
        <div class="card-b">
          <div class="panel-actions panel-actions-start">
            <BaseButton :disabled="!canQuit" data-testid="quit-application-general" @click="emit('quit')">
              退出 Moe Buddy
            </BaseButton>
            <span class="panel-note">未保存的编辑会先提示；控制中心、所有桌宠与后台都会结束。</span>
          </div>
        </div>
      </section>
      <section class="card">
        <div class="card-h"><h3>其他应用级设置</h3></div>
        <div class="card-b">
          <EmptyState title="尚未开放">
            <p>开机自启、关闭行为、桌宠置顶等设置尚未开放；此处不放置示例开关。</p>
          </EmptyState>
        </div>
      </section>
    </div>
  </section>
</template>
