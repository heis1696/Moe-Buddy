<script setup lang="ts">
// v2 预览平铺卡：head 插槽渲染 card-h 头部（标题行），默认插槽渲染 card-b 主体。
// 头部缺省时不渲染 card-h，整卡只剩体。
withDefaults(
  defineProps<{
    /** 选中态：描边加深并叠加内描边，与伙伴卡既有高亮一致。 */
    selected?: boolean;
    /** 根元素标签；调用方用它保持原有语义（article/section 等）。 */
    as?: string;
  }>(),
  { selected: false, as: 'div' },
);
</script>

<template>
  <component :is="as" class="card" :class="{ selected }">
    <div v-if="$slots.head" class="card-h">
      <slot name="head" />
    </div>
    <div class="card-b">
      <slot />
    </div>
  </component>
</template>

<style scoped>
.card {
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--surface);
}

.card.selected {
  border-color: var(--accent-line);
  box-shadow: inset 0 0 0 1px var(--accent-line);
}
</style>
