<script setup lang="ts">
import BaseCard from './base/BaseCard.vue';

defineProps<{
  title: string;
  message: string;
  hint?: string;
}>();
</script>

<template>
  <main class="notice">
    <BaseCard class="notice-card">
      <span class="mark" aria-hidden="true">苔</span>
      <h1>{{ title }}</h1>
      <p>{{ message }}</p>
      <p v-if="hint" class="hint">{{ hint }}</p>
    </BaseCard>
  </main>
</template>

<style scoped>
.notice {
  display: grid;
  place-items: center;
  min-height: 100%;
  padding: 24px;
  background: var(--paper);
}

/* 归位 16px 卡片体系：边框与圆角由 BaseCard 收口；背景与留白保留本页的提示卡氛围。 */
.card.notice-card {
  width: min(100%, 440px);
  padding: 32px 28px;
  text-align: center;
  background: var(--paper-raised);
  box-shadow: var(--shadow-soft);
}

.mark {
  display: inline-grid;
  place-items: center;
  width: 46px;
  height: 46px;
  margin-bottom: 14px;
  color: var(--paper);
  font-size: 20px;
  font-weight: 600;
  background: var(--moss);
  border-radius: 15px;
}

h1 {
  margin: 0 0 10px;
  font-size: 19px;
  font-weight: 600;
  letter-spacing: 0.3px;
}

p {
  margin: 0;
  color: var(--ink);
  font-size: var(--font-size-14);
  line-height: 1.8;
}

.hint {
  margin-top: 8px;
  color: var(--muted);
  font-size: var(--font-size-12);
}
</style>
