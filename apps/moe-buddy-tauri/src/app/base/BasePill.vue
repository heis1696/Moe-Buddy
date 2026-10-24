<script setup lang="ts">
withDefaults(
  defineProps<{
    /** neutral 为中性灰绿底；默认为品牌绿底。 */
    tone?: 'accent' | 'neutral';
  }>(),
  { tone: 'accent' },
);
</script>

<template>
  <span class="pill" :class="{ neutral: tone === 'neutral' }">
    <slot />
  </span>
</template>

<style scoped>
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: var(--radius-small);
  background: var(--moss-soft);
  color: var(--moss);
  font-size: var(--font-size-11);
  white-space: nowrap;
}

.pill.neutral {
  background: #f0f2ed;
  color: #69756b;
}
</style>
