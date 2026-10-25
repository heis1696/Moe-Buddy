<script setup lang="ts">
// 伙伴主题提议 diff 卡片：V2-4 只交付组件本身，用测试夹具验证。
// 依赖模型受控输出的提议流属于后续阶段；生产界面没有发起提议的入口，
// 也不渲染本卡片（MainView 恒传 null）。接受只回传提议对象，真正的校验与
// 应用仍走 theme.ts 的唯一校验器。
import { computed } from 'vue';
import { formatThemeDiff, type BuddyTheme, type ThemeProposalPayload } from '../../core/theme';
import BaseButton from './BaseButton.vue';

const props = defineProps<{
  /** 当前伙伴显示名。 */
  buddyLabel: string;
  /** 当前生效主题，diff 的「-」侧。 */
  current: BuddyTheme;
  proposal: ThemeProposalPayload;
}>();

const emit = defineEmits<{
  accept: [theme: BuddyTheme];
  reject: [];
}>();

const lines = computed(() => formatThemeDiff(props.current, props.proposal.theme));

function accept(): void {
  emit('accept', props.proposal.theme);
}

function reject(): void {
  emit('reject');
}
</script>

<template>
  <section class="theme-proposal" aria-label="伙伴主题提议">
    <p class="theme-proposal-head">
      <strong>{{ buddyLabel }} 提议修改主题</strong>
      <span v-if="proposal.why !== null && proposal.why.length > 0" class="theme-proposal-why">
        「{{ proposal.why }}」
      </span>
    </p>
    <div class="theme-diff" data-testid="theme-proposal-diff">
      <p v-if="lines.length === 0" class="theme-diff-empty">提议与当前主题相同。</p>
      <div
        v-for="line in lines"
        :key="`${line.kind}:${line.path}:${line.value}`"
        class="theme-diff-line"
        :data-kind="line.kind"
      >
        <span aria-hidden="true">{{ line.kind === 'a' ? '+' : '-' }}</span>
        <span class="theme-diff-path">{{ line.path }}</span>
        <span class="theme-diff-value">{{ line.value }}</span>
      </div>
    </div>
    <p class="theme-proposal-note">
      主题只描述外观；接受不会改变身份、记忆、人设或权限。应用前仍会按
      moe-buddy/theme@1 重新校验。
    </p>
    <div class="theme-proposal-actions">
      <BaseButton variant="quiet" data-testid="theme-proposal-reject" @click="reject">拒绝</BaseButton>
      <BaseButton variant="primary" data-testid="theme-proposal-accept" @click="accept">
        接受并应用
      </BaseButton>
    </div>
  </section>
</template>

<style scoped>
.theme-proposal {
  display: grid;
  gap: 9px;
  padding: 14px;
  border: 1px solid var(--accent-line);
  border-radius: var(--radius-card);
  background: var(--accent-soft);
}

.theme-proposal-head {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
}

.theme-proposal-why {
  color: var(--muted);
}

.theme-diff {
  display: grid;
  gap: 2px;
  font-family: var(--mono);
  font-size: var(--font-size-11);
  padding: 10px;
  border-radius: var(--radius-control);
  background: var(--panel);
  border: 1px solid var(--line);
}

.theme-diff-empty {
  margin: 0;
  font-family: var(--font);
  color: var(--muted);
}

.theme-diff-line {
  display: flex;
  gap: 8px;
}

.theme-diff-line[data-kind='a'] {
  color: var(--ok);
}

.theme-diff-line[data-kind='b'] {
  color: var(--danger);
}

.theme-diff-path {
  flex: none;
}

.theme-diff-value {
  overflow-wrap: anywhere;
}

.theme-proposal-note {
  margin: 0;
  font-size: var(--font-size-11);
  color: var(--muted);
}

.theme-proposal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
