<script setup lang="ts">
// 动画工作台：一级入口与空态。画布、节点、检视器与小地图等 A3 获批后再实现。
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import EmptyState from '../base/EmptyState.vue';
import { ref } from 'vue';
import { dispatchWorkbenchCommand } from '../../platform/tauri';

defineProps<{
  activePage: PageId;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
}>();

const opening = ref(false);
const error = ref('');

async function openWorkbench(): Promise<void> {
  if (opening.value) return;
  opening.value = true;
  error.value = '';
  try {
    await dispatchWorkbenchCommand({ type: 'open' });
  } catch {
    error.value = '工作台暂时无法打开，请稍后重试。';
  } finally {
    opening.value = false;
  }
}
</script>

<template>
  <section
    class="page"
    data-page-view="studio"
    aria-labelledby="page-studio-title"
    :hidden="activePage !== 'studio'"
  >
    <!-- 工作台照预览无页头；保留 sr-only 标题供切页聚焦与读屏播报。 -->
    <h1 id="page-studio-title" class="sr-only">动画工作台</h1>
    <div class="page-content">
      <EmptyState title="动画工作台">
        <p>动画工作台在独立窗口中打开；主窗只提供入口，不在此编辑画布。</p>
        <div class="empty-actions">
          <BaseButton variant="primary" data-action="open-workbench" :disabled="opening" @click="openWorkbench">
            {{ opening ? '正在打开' : '打开独立工作台' }}
          </BaseButton>
        </div>
        <p v-if="error" role="alert">{{ error }}</p>
      </EmptyState>
    </div>
  </section>
</template>
