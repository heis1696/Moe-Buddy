<script setup lang="ts">
// 预览 .field 同款字段壳：label 行 + 控件 + 说明（.help）。控件样式由调用方
// 套 .input；本组件只负责栅格与文字层级。保持 <label> 包裹控件，
// 原生冒烟按 label 文本查找控件的选择器依赖这一点。
defineProps<{
  label: string;
  hint?: string;
}>();
</script>

<template>
  <label class="field">
    <span class="field-label">{{ label }}</span>
    <slot />
    <span v-if="hint" class="field-help">{{ hint }}</span>
  </label>
</template>

<style scoped>
.field {
  display: grid;
  gap: 6px;
  font-weight: 600;
}

.field-label {
  font-size: var(--font-size-12);
  font-weight: 600;
  color: var(--ink-2);
}

.field-help {
  font-size: var(--font-size-11);
  font-weight: 400;
  color: var(--ink-3);
  line-height: 1.7;
  overflow-wrap: anywhere;
}
</style>
