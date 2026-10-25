<script setup lang="ts">
// 动画工作台：一级入口与空态。画布、节点、检视器与小地图等 A3 获批后再实现。
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import EmptyState from '../base/EmptyState.vue';

defineProps<{
  activePage: PageId;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
}>();
</script>

<template>
  <section
    class="page"
    data-page-view="studio"
    aria-labelledby="page-studio-title"
    :hidden="activePage !== 'studio'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-studio-title">动画工作台</h1>
        <p>在这里编排动作图：只编辑草稿，不改在途播放。</p>
      </div>
    </header>
    <div class="page-content">
      <EmptyState title="尚未开放">
        <p>动作图画布编辑需要 A3 阶段获批后开放；本阶段只提供入口与说明，不放置示例节点。</p>
        <p>素材的动作选择与播放控制暂在「外观与主题」页。</p>
        <div class="empty-actions">
          <BaseButton variant="quiet" @click="emit('navigate', 'appearance')">
            去外观与主题
          </BaseButton>
          <BaseButton variant="quiet" @click="emit('navigate', 'motion')">去动作页</BaseButton>
        </div>
      </EmptyState>
    </div>
  </section>
</template>
