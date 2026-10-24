<script setup lang="ts">
withDefaults(
  defineProps<{
    /** aria-labelledby，指向调用方提供的有 id 元素。 */
    labelledby?: string;
    /** aria-describedby，指向调用方提供的有 id 元素。 */
    describedby?: string;
    /** 对话框角色；焦点与关闭行为留在调用方，本组件只收口背景与盒子样式。 */
    role?: string;
  }>(),
  { labelledby: undefined, describedby: undefined, role: 'dialog' },
);
</script>

<template>
  <div class="dialog-backdrop">
    <div
      class="dialog"
      :role="role"
      aria-modal="true"
      :aria-labelledby="labelledby"
      :aria-describedby="describedby"
    >
      <slot />
      <div v-if="$slots.actions" class="dialog-actions">
        <slot name="actions" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.dialog-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(38, 58, 43, 0.27);
  backdrop-filter: blur(3px);
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.dialog {
  background: var(--paper);
  border: 1px solid #fff;
  border-radius: 20px;
  padding: 29px;
  max-width: 440px;
  width: 100%;
  box-shadow: 0 20px 70px rgba(28, 56, 34, 0.17);
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 9px;
  margin-top: 22px;
}
</style>
