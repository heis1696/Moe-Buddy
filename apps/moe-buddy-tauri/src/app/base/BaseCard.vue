<script setup lang="ts">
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
    <slot />
  </component>
</template>

<style scoped>
.card {
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--surface);
  padding: 24px;
}

.card.selected {
  border-color: #9cb48c;
  box-shadow: inset 0 0 0 1px #bed0af;
}
</style>
