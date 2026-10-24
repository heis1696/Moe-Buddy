<script setup lang="ts">
defineProps<{
  title: string;
}>();
</script>

<template>
  <div class="empty-state">
    <p class="empty-title">{{ title }}</p>
    <slot />
  </div>
</template>

<style scoped>
.empty-state {
  display: grid;
  gap: 6px;
  align-content: center;
  justify-items: center;
  text-align: center;
  padding: 30px 20px;
  color: var(--muted);
  font-size: var(--font-size-12);
  min-height: 160px;
}

.empty-title {
  font-size: var(--font-size-14);
  font-weight: 600;
  color: var(--ink);
  margin: 0;
}
</style>
