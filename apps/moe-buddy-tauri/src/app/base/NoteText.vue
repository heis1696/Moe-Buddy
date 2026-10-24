<script setup lang="ts">
// 图标 + 说明行的纯呈现组件；图标由调用方经 #icon 提供，尺寸随调用方作用域的 .icon 规则。
</script>

<template>
  <p class="note">
    <slot name="icon" />
    <span class="note-text"><slot /></span>
  </p>
</template>

<style scoped>
.note {
  color: var(--muted);
  font-size: var(--font-size-11);
  display: flex;
  align-items: flex-start;
  gap: 8px;
  line-height: 1.8;
}
</style>
