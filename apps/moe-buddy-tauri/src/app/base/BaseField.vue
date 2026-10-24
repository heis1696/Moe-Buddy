<script setup lang="ts">
defineProps<{
  label: string;
  hint?: string;
}>();
</script>

<template>
  <label class="field">
    <span class="field-label">{{ label }}</span>
    <slot />
    <span v-if="hint" class="field-hint">{{ hint }}</span>
  </label>
</template>

<style scoped>
.field {
  display: grid;
  gap: 7px;
  font-size: var(--font-size-12);
  font-weight: 600;
}

.field-hint {
  font-weight: 400;
  color: var(--muted);
}
</style>
