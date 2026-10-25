<script setup lang="ts">
// v2 上下文侧栏：当前作用域的导航树、伙伴状态行、对话页的会话列表与撤权入口。
// 只做呈现与事件转发；导航前置、会话生命周期、撤权与退出编排留在 MainView。
// 撤权入口常驻所有作用域；会话列表只在伙伴作用域的对话页出现。
import { PAGE_ICONS, PAGES, SCOPE_PAGES, SCOPES, type PageId, type ScopeId } from '../pages/registry';
import { buddyLabel as buddyDisplayLabel, statusText } from '../../core/projection';
import type { BuddyView, SessionView } from '../../core/types';

const props = defineProps<{
  /** 已提交的当前页面；导航按钮据此标 aria-current。 */
  activePage: PageId;
  /** 当前作用域；侧栏展示该作用域的页面集合。 */
  activeScope: ScopeId;
  /** 导航前置说明；与 MainView 编排共用同一函数，保持既有禁用与提示语义。 */
  pageNavBlockReason: (page: PageId) => string | null;
  revoked: boolean;
  /** 宿主是否已签发快照；决定撤权入口的可见/可用。 */
  hasSnapshot: boolean;
  canRequestRevoke: boolean;
  activeBuddy: BuddyView | null;
  /** 当前伙伴宠物窗的暂停状态；null 表示尚未从宿主取得。 */
  paused: boolean | null;
  /** 当前聊天状态文案；与撤权状态合并进伙伴状态行。 */
  statusLabel: string;
  /** ---- 会话列表（仅伙伴作用域的对话页）：数据与禁用语义与原页内会话栏一致 ---- */
  sessions: SessionView[];
  activeSessionId: string | null;
  sessionCatalogAvailable: boolean;
  sessionDirectoryRevision: number | null;
  newSessionBlockReason: string | null;
  switchSessionBlockReason: string | null;
  archiveBlockReason: string | null;
  activeSession: SessionView | null;
  activeSessionArchived: boolean;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  revoke: [];
  newSession: [];
  switchSession: [id: string];
  requestArchive: [];
}>();

function requestPage(page: PageId): void {
  emit('navigate', page);
}

function requestRevoke(): void {
  emit('revoke');
}

function requestNewSession(): void {
  emit('newSession');
}

function switchToSession(id: string): void {
  emit('switchSession', id);
}

function requestArchiveSession(): void {
  emit('requestArchive');
}

function buddyName(buddy: BuddyView): string {
  return buddyDisplayLabel(buddy);
}

function scopeTitle(scope: ScopeId): string {
  if (scope !== 'pet') return SCOPES[scope].name;
  return props.activeBuddy !== null ? buddyName(props.activeBuddy) : '待新建伙伴';
}

/** 伙伴状态行：聊天状态与宠物播放状态都收在这里，顶栏不再重复。 */
function scopeSub(scope: ScopeId): string {
  if (scope !== 'pet') return SCOPES[scope].sub;
  if (props.activeBuddy === null) return '尚未连接伙伴';
  const petState =
    props.paused === true ? '宠物已暂停' : props.paused === false ? '宠物播放中' : '宠物状态待确认';
  return `状态：${props.statusLabel} · ${petState}`;
}

/** 会话列表只在伙伴作用域的对话页展示；其余作用域保持原导航布局。 */
function showSessions(scope: ScopeId, page: PageId): boolean {
  return scope === 'pet' && page === 'chat';
}

function sessionLabel(session: SessionView): string {
  const label = session.label.trim();
  return label.length > 0 ? label : session.id;
}

function sessionTone(session: SessionView): string {
  if (session.archived) return 'tone-muted';
  if (session.status === 'unknown') return 'tone-warn';
  if (session.status === 'failed') return 'tone-danger';
  if (session.status === 'sending') return 'tone-busy';
  return 'tone-ok';
}
</script>

<template>
  <aside class="context-sidebar" aria-label="当前作用域导航">
    <div class="who">
      <span v-if="activeScope === 'pet'" class="who-avatar" aria-hidden="true">
        <svg class="who-avatar-art"><use href="#mb-cat" /></svg>
      </span>
      <span v-else class="who-avatar" aria-hidden="true">{{
        SCOPES[activeScope].name.slice(0, 1)
      }}</span>
      <div class="who-text">
        <strong class="who-name">{{ scopeTitle(activeScope) }}</strong>
        <small class="who-sub" data-testid="buddy-status-line">{{ scopeSub(activeScope) }}</small>
      </div>
    </div>
    <nav class="navigation" aria-label="页面">
      <button
        v-for="page in SCOPE_PAGES[activeScope]"
        :key="page"
        type="button"
        class="nav-item"
        :data-page="page"
        :aria-current="activePage === page ? 'page' : undefined"
        :disabled="pageNavBlockReason(page) !== null"
        :title="pageNavBlockReason(page) ?? PAGES[page].name"
        @click="requestPage(page)"
      >
        <svg class="icon" aria-hidden="true"><use :href="`#mb-icon-${PAGE_ICONS[page]}`" /></svg>
        <span class="nav-text">{{ PAGES[page].nav }}</span>
      </button>
    </nav>
    <template v-if="showSessions(activeScope, activePage)">
      <div class="side-label">
        <span>对话</span>
        <button
          type="button"
          class="icon-btn side-label-action"
          data-testid="sidebar-new-session"
          aria-label="新建会话"
          :disabled="newSessionBlockReason !== null"
          :title="newSessionBlockReason ?? '新建会话'"
          @click="requestNewSession"
        >
          <svg class="icon" aria-hidden="true"><use href="#mb-icon-plus" /></svg>
        </button>
      </div>
      <div
        class="sessions"
        aria-label="会话列表"
        :title="sessionDirectoryRevision !== null ? `目录版本 ${sessionDirectoryRevision}` : undefined"
      >
        <span v-if="!sessionCatalogAvailable" class="session-empty">
          桌面应用尚未提供会话目录；新建、切换与归档暂不可用。
        </span>
        <template v-else>
          <span v-if="sessions.length === 0" class="session-empty">还没有任何会话。</span>
          <button
            v-for="item in sessions"
            :key="item.id"
            type="button"
            class="session-chip"
            :class="{ active: item.id === activeSessionId, archived: item.archived }"
            :data-session-id="item.id"
            :aria-current="item.id === activeSessionId ? 'true' : undefined"
            :disabled="switchSessionBlockReason !== null"
            :title="
              switchSessionBlockReason ??
              (item.archived ? '已归档：可只读查看，不能发送' : undefined)
            "
            @click="switchToSession(item.id)"
          >
            <svg class="icon" aria-hidden="true"><use href="#mb-icon-chat" /></svg>
            <span class="session-text">
              <span class="session-name">{{ sessionLabel(item) }}</span>
              <span class="session-sub">
                <span v-if="item.archived" class="session-flag">归档</span>
                <span class="session-status" :class="sessionTone(item)">{{ statusText(item.status) }}</span>
              </span>
            </span>
          </button>
        </template>
      </div>
      <p class="session-bottom">每一段对话各自保存；归档只读，不会删除原文。</p>
      <button
        v-if="activeSession !== null && !activeSessionArchived"
        type="button"
        class="sidebar-archive"
        data-testid="sidebar-archive-session"
        :disabled="archiveBlockReason !== null"
        :title="archiveBlockReason ?? '归档当前会话'"
        @click="requestArchiveSession"
      >
        <svg class="icon" aria-hidden="true"><use href="#mb-icon-archive" /></svg>
        <span>归档当前会话</span>
      </button>
    </template>
    <div v-else class="context-grow" aria-hidden="true"></div>
    <p v-if="activeScope === 'pet'" class="context-note">
      <svg class="icon" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
      <span>私密记忆只属于这位伙伴</span>
    </p>
    <p v-else-if="activeScope === 'library'" class="context-note">
      <svg class="icon" aria-hidden="true"><use href="#mb-icon-info" /></svg>
      <span>资源在这里维护；每位伙伴在「能力」里决定挂载哪些。</span>
    </p>
    <p v-else-if="activeScope === 'studio'" class="context-note">
      <svg class="icon" aria-hidden="true"><use href="#mb-icon-info" /></svg>
      <span>动作图编辑将在后续版本开放；现在只有入口与说明。</span>
    </p>
    <button
      v-if="hasSnapshot && !revoked"
      type="button"
      class="sidebar-revoke"
      data-testid="revoke-authorization"
      aria-label="撤回授权"
      title="撤回本次授权；确认后清空当前展示与草稿"
      :disabled="!canRequestRevoke"
      @click="requestRevoke"
    >
      <svg class="icon" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
      <span>撤回授权</span>
    </button>
  </aside>
</template>
