<script setup lang="ts">
// v2 伙伴轨：伙伴头像一级切换、新建入口、资源库/工作台/设置/诊断作用域入口
// 与深浅色切换。只做呈现与事件转发；切换与新建编排留在 MainView。
// 状态点只反映当前伙伴宠物窗的真实暂停状态；其他伙伴一律中性「未在桌面」，
// 不虚构在线状态。
import { RAIL_SCOPE_ICONS, type ScopeId } from '../pages/registry';
import type { BuddyView } from '../../core/types';

const props = defineProps<{
  revoked: boolean;
  buddies: BuddyView[];
  activeBuddyId: string | null;
  /** 当前作用域；决定作用域入口的 aria-current。 */
  activeScope: ScopeId;
  /** 当前伙伴宠物窗的暂停状态；null 表示尚未从宿主取得。 */
  paused: boolean | null;
  /** 新建伙伴当前不可行的原因；为 null 才可点。 */
  createBlockReason: string | null;
  /** 伙伴轨是否随侧栏一起折叠（窄窗自动收起或 Ctrl B 手动收起）。 */
  collapsed: boolean;
  themeDark: boolean;
}>();

const emit = defineEmits<{
  switchBuddy: [id: string];
  createBuddy: [];
  openScope: [scope: ScopeId];
  toggleTheme: [];
}>();

const SCOPES: ReadonlyArray<{ id: Exclude<ScopeId, 'pet'>; label: string }> = [
  { id: 'library', label: '资源库 · 知识库 / Skill / 工具' },
  { id: 'studio', label: '动画工作台' },
  { id: 'settings', label: '设置' },
  { id: 'diag', label: '运行诊断' },
];

function buddyInitial(buddy: BuddyView): string {
  const label = buddy.label.trim();
  return label.length > 0 ? label.slice(0, 1) : '伴';
}

function buddyTip(buddy: BuddyView, isActive: boolean): string {
  if (!isActive) return `${buddy.label} · 未在桌面`;
  if (buddy.label.trim().length === 0) return '当前伙伴';
  return `${buddy.label} · ${props.paused === true ? '已暂停' : '在桌面上'}`;
}
</script>

<template>
  <nav class="rail" aria-label="伙伴与全局" :class="{ collapsed }">
    <span class="rail-mark" aria-hidden="true">
      <svg class="icon"><use href="#mb-icon-shield" /></svg>
    </span>
    <div class="rail-pets" role="group" aria-label="切换伙伴">
      <button
        v-for="buddy in buddies"
        :key="buddy.id"
        type="button"
        class="rail-pet"
        :data-buddy-id="buddy.id"
        :aria-current="buddy.id === activeBuddyId && activeScope === 'pet' ? 'true' : undefined"
        :aria-label="`切换到 ${buddy.label}`"
        :title="buddyTip(buddy, buddy.id === activeBuddyId)"
        :disabled="revoked"
        @click="emit('switchBuddy', buddy.id)"
      >
        <span class="rail-pet-avatar" aria-hidden="true">{{ buddyInitial(buddy) }}</span>
        <span
          v-if="buddy.id === activeBuddyId"
          class="rail-pet-state"
          :class="{ paused: paused === true }"
          aria-hidden="true"
        ></span>
      </button>
    </div>
    <button
      type="button"
      class="rail-btn rail-add"
      data-testid="rail-create-buddy"
      aria-label="新建伙伴"
      title="新建伙伴（成功后进入档案）"
      :disabled="revoked || createBlockReason !== null"
      @click="emit('createBuddy')"
    >
      <svg class="icon" aria-hidden="true"><use href="#mb-icon-plus" /></svg>
    </button>
    <div class="rail-grow" aria-hidden="true"></div>
    <button
      v-for="scope in SCOPES"
      :key="scope.id"
      type="button"
      class="rail-btn"
      :data-scope="scope.id"
      :aria-current="activeScope === scope.id ? 'true' : undefined"
      :aria-label="scope.label.split(' ')[0]"
      :title="scope.label"
      @click="emit('openScope', scope.id)"
    >
      <svg class="icon" aria-hidden="true"><use :href="`#mb-icon-${RAIL_SCOPE_ICONS[scope.id]}`" /></svg>
    </button>
    <div class="rail-sep" aria-hidden="true"></div>
    <button
      type="button"
      class="rail-btn"
      data-testid="theme-toggle"
      :aria-label="themeDark ? '切换到浅色' : '切换到深色'"
      :title="themeDark ? '切换到浅色' : '切换到深色'"
      @click="emit('toggleTheme')"
    >
      <svg class="icon" aria-hidden="true">
        <use :href="themeDark ? '#mb-icon-sun' : '#mb-icon-moon'" />
      </svg>
    </button>
  </nav>
</template>
