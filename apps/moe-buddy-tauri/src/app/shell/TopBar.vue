<script setup lang="ts">
// v2 顶栏：收侧栏开关、页面标题与面包屑、在途与外传两个胶囊、命令面板入口、
// 窗口按钮（隐藏主窗、关闭聊天、退出应用）。纯呈现，不承载编排；
// 聊天状态与宠物播放状态归上下文侧栏的伙伴状态行。
import type { ScopeId } from '../pages/registry';

defineProps<{
  pageTitle: string;
  /** 面包屑后缀；伙伴作用域显示当前伙伴名。 */
  crumb: string;
  activeScope: ScopeId;
  connectionState: 'loading' | 'ready' | 'failed';
  revoked: boolean;
  externalTransmissionAllowed: boolean;
  busy: boolean;
  panelBusy: boolean;
  /** 关闭确认挂起时锁定关闭聊天；语义与原对话页头按钮一致。 */
  closeConfirmation: boolean;
  sidebarCollapsed: boolean;
  /** 宿主是否已签发快照；与既有退出按钮的可用语义一致。 */
  hasSnapshot: boolean;
  /** 关闭确认/撤权确认/在途命令期间锁定退出。 */
  interactionLocked: boolean;
}>();

const emit = defineEmits<{
  toggleSidebar: [];
  openPalette: [];
  gotoAbility: [];
  hideChat: [];
  closeChat: [];
  quit: [];
}>();
</script>

<template>
  <header class="topbar">
    <button
      type="button"
      class="icon-btn"
      data-testid="toggle-sidebar"
      :aria-label="sidebarCollapsed ? '展开侧栏' : '收起侧栏'"
      :aria-expanded="!sidebarCollapsed"
      title="收起/展开侧栏 · Ctrl B"
      @click="emit('toggleSidebar')"
    >
      <svg class="icon" aria-hidden="true"><use href="#mb-icon-sidebar" /></svg>
    </button>
    <div class="topbar-title">
      <h1 class="topbar-heading">{{ pageTitle }}</h1>
      <span v-if="crumb" class="crumb">· {{ crumb }}</span>
    </div>
    <div class="topbar-spacer" aria-hidden="true"></div>
    <div class="chat-meta">
      <span v-if="busy || panelBusy" class="pending-pill">等待桌面宿主确认…</span>
      <button
        v-if="activeScope === 'pet'"
        type="button"
        class="chip"
        :class="externalTransmissionAllowed ? 'out' : 'local'"
        data-testid="trust-chip"
        title="当前伙伴的外传状态；点击进入「能力」"
        @click="emit('gotoAbility')"
      >
        <svg class="icon" aria-hidden="true">
          <use :href="externalTransmissionAllowed ? '#mb-icon-globe' : '#mb-icon-lock'" />
        </svg>
        <span>{{ externalTransmissionAllowed ? '允许外传' : '仅本地' }}</span>
      </button>
    </div>
    <button
      type="button"
      class="search-btn"
      data-testid="open-palette"
      aria-label="打开命令面板"
      @click="emit('openPalette')"
    >
      <svg class="icon" aria-hidden="true"><use href="#mb-icon-search" /></svg>
      <span>搜索或执行…</span>
      <span class="kbd">Ctrl K</span>
    </button>
    <div class="winbar" role="group" aria-label="窗口操作">
      <button
        type="button"
        class="icon-btn"
        aria-label="隐藏主窗"
        title="隐藏主窗；宿主确认后才改变窗口可见性"
        :disabled="busy || connectionState !== 'ready'"
        @click="emit('hideChat')"
      >
        <svg class="icon" aria-hidden="true"><use href="#mb-icon-min" /></svg>
      </button>
      <button
        type="button"
        class="icon-btn"
        data-testid="close-chat"
        aria-label="关闭聊天"
        title="关闭聊天；未提交的草稿会先经关闭确认，不会静默丢弃"
        :disabled="busy || revoked || closeConfirmation"
        @click="emit('closeChat')"
      >
        <svg class="icon" aria-hidden="true"><use href="#mb-icon-close" /></svg>
      </button>
      <button
        type="button"
        class="icon-btn"
        data-testid="quit-application"
        aria-label="退出应用"
        title="退出主窗、宠物窗和后台；未保存内容会先提示"
        :disabled="!hasSnapshot || interactionLocked"
        @click="emit('quit')"
      >
        <svg class="icon" aria-hidden="true"><use href="#mb-icon-exit" /></svg>
      </button>
    </div>
  </header>
</template>
