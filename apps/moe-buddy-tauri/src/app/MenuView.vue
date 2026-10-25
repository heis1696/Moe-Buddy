<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import type { MaterialState } from '../core/material';
import { parseMenuSnapshot, parseFloatEnvelope, type MenuSnapshot } from '../core/floaters';
import { buildMenuTree, type MenuAction, type MenuTreeNode } from '../core/menuTree';
import { releaseListeners, type Unlisten } from '../core/listeners';
import {
  dispatchMaterialCommand,
  invokeWindowCommand,
  listenMaterialEvents,
  listenMenuOpenEvents,
  listenMenuSnapshotEvents,
  requestMaterialState,
  requestRawSnapshot,
} from '../platform/tauri';

/**
 * V2-2 右键菜单：透明 WebView 浮窗，由一棵数据树驱动。方向在宿主打开时
 * 确定（dir 事件参数），本次展示期间级联只朝该方向展开、不再翻转；完整键盘
 * 支持（方向键/Enter/Space/Left/Esc）；灰显项带文字说明且不可执行。
 * 菜单没有任何业务派发命令：导航走 show_main，播放走仅 play 的素材命令。
 */

const open = ref(false);
const dir = ref<'left' | 'right'>('right');
const view = ref<MenuSnapshot | null>(null);
const material = ref<MaterialState | null>(null);
const statusHint = ref<string | null>(null);
/** 已展开的子菜单栈；级联只朝打开时确定的方向展开。 */
const expandedStack = ref<MenuTreeNode[]>([]);
let disposed = false;
let unlisteners: Unlisten[] = [];

const tree = computed(() => buildMenuTree(view.value, material.value));
const levels = computed<MenuTreeNode[][]>(() => [
  tree.value,
  ...expandedStack.value.map((node) => node.children),
]);

const headerBuddy = computed(() => view.value?.buddyLabel ?? null);
const headerPreset = computed(() => view.value?.activePreset ?? null);
const paused = computed(() => material.value?.status === 'paused');

function isDisabled(node: MenuTreeNode): boolean {
  return node.disabledReason !== null;
}

function focusableOfLevel(level: number): HTMLElement[] {
  if (typeof document === 'undefined') return [];
  const container = document.querySelector(`[data-menu-level="${level}"]`);
  if (container === null) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>('button[data-menu-id]:not([aria-disabled="true"])'),
  );
}

function focusNode(level: number, id: string): void {
  if (typeof document === 'undefined') return;
  const node = document.querySelector<HTMLElement>(
    `[data-menu-level="${level}"] button[data-menu-id="${CSS.escape(id)}"]`,
  );
  node?.focus();
}

async function expandSubmenu(level: number, node: MenuTreeNode, focusFirst: boolean): Promise<void> {
  // 焦点移动只收起更深层级，不自动展开兄弟分支。
  expandedStack.value = expandedStack.value.slice(0, level);
  if (expandedStack.value[level] === node) return;
  expandedStack.value = [...expandedStack.value.slice(0, level), node];
  await nextTick();
  // 级联按打开时确定的方向侧向展开，垂直顶部对齐父级并钳制进画布。
  if (typeof document !== 'undefined') {
    const root = document.querySelector('.osd')?.getBoundingClientRect() ?? null;
    const parent = document.querySelector(`[data-menu-level="${level}"]`)?.getBoundingClientRect() ?? null;
    const sub = document.querySelector(`[data-menu-level="${level + 1}"]`)?.getBoundingClientRect() ?? null;
    if (root !== null && parent !== null && sub !== null) {
      const element = document.querySelector<HTMLElement>(`[data-menu-level="${level + 1}"]`);
      if (element !== null) {
        const left =
          dir.value === 'right'
            ? parent.right - root.left - 4
            : parent.left - root.left - sub.width + 4;
        element.style.left = `${Math.max(4, Math.min(left, root.width - sub.width - 4))}px`;
        const top = parent.top - root.top - 5;
        element.style.top = `${Math.max(4, Math.min(top, root.height - sub.height - 4))}px`;
      }
    }
  }
  if (focusFirst) {
    const [first] = focusableOfLevel(level + 1);
    first?.focus();
  }
}

function collapseToLevel(level: number): void {
  expandedStack.value = expandedStack.value.slice(0, level);
}

async function runAction(node: MenuTreeNode): Promise<void> {
  const action = node.action;
  if (action === null || isDisabled(node)) return;
  try {
    await performAction(action);
    statusHint.value = null;
  } catch {
    // 动作失败只给出固定提示并收起，不循环重试。
    statusHint.value = '动作未能完成，请稍后重试。';
  }
  closeMenu();
}

async function performAction(action: MenuAction): Promise<void> {
  switch (action.type) {
    case 'open_bubble':
      await invokeWindowCommand('open_bubble');
      return;
    case 'show_chat':
      await invokeWindowCommand('show_chat');
      return;
    case 'show_main':
      await invokeWindowCommand('show_main', undefined, { page: action.page });
      return;
    case 'hide_pet':
      await invokeWindowCommand('hide_pet');
      return;
    case 'toggle_pause':
      await invokeWindowCommand('toggle_pause');
      return;
    case 'quit':
      // 退出的伙伴上下文由宿主取最新快照；菜单不携带、不自报。
      await invokeWindowCommand('quit');
      return;
    case 'play':
      await playAction(action.actionId);
      return;
  }
}

/** 菜单只发 play；与主窗素材命令共用宿主唯一队列，状态经素材事件同步回主窗。 */
async function playAction(actionId: string): Promise<void> {
  const snapshot = view.value;
  const current = material.value;
  if (snapshot === null || snapshot.revoked || current === null) {
    statusHint.value = '当前没有可播放的素材。';
    return;
  }
  const reply = await dispatchMaterialCommand(
    {
      type: 'play',
      actionId,
      expectedResourceGeneration: current.resourceGeneration,
      expectedPlaybackGeneration: current.playbackGeneration,
    },
    {
      expectedBuddyId: snapshot.activeBuddyId ?? '',
      expectedBuddiesRevision: snapshot.buddiesRevision,
    },
  );
  if (!reply.ok) {
    statusHint.value = reply.error?.message ?? '桌面宿主拒绝了本次素材命令。';
  }
}

function closeMenu(): void {
  open.value = false;
  expandedStack.value = [];
  void invokeWindowCommand('close_self').catch(() => {
    // 收起失败保持呈现，用户可再次关闭。
    if (!disposed) open.value = true;
  });
}

function onItemKeydown(event: KeyboardEvent, level: number, node: MenuTreeNode): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMenu();
    return;
  }
  const items = focusableOfLevel(level);
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    items[(index + 1 + items.length) % items.length]?.focus();
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    items[(index - 1 + items.length) % items.length]?.focus();
    return;
  }
  if (event.key === 'ArrowRight' && node.kind === 'submenu' && !isDisabled(node)) {
    event.preventDefault();
    void expandSubmenu(level, node, true);
    return;
  }
  if (event.key === 'ArrowLeft' && level > 0) {
    event.preventDefault();
    collapseToLevel(level);
    void nextTick(() => focusNode(level - 1, expandedStack.value[level - 1]?.id ?? ''));
    return;
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    if (node.kind === 'submenu' && !isDisabled(node)) {
      void expandSubmenu(level, node, true);
      return;
    }
    void runAction(node);
  }
}

function onItemEnter(level: number, node: MenuTreeNode): void {
  // 悬停只收起更深层级并展开当前子菜单（与预览一致），不执行动作。
  if (node.kind === 'submenu' && !isDisabled(node) && expandedStack.value[level] !== node) {
    void expandSubmenu(level, node, false);
    return;
  }
  if (node.kind === 'action') {
    collapseToLevel(level);
  }
}

function onCanvasPointerdown(event: PointerEvent): void {
  // 固定画布的透明空白区域视为「点击外部」：第一次点击即收起，不遮挡宠物。
  const target = event.target as HTMLElement | null;
  if (target?.closest('[data-menu-level]') !== null) return;
  closeMenu();
}

async function refreshState(): Promise<void> {
  try {
    const payload = await requestRawSnapshot();
    if (disposed) return;
    view.value = parseFloatEnvelope(payload, parseMenuSnapshot);
  } catch {
    if (!disposed) view.value = null;
  }
  try {
    const state = await requestMaterialState();
    if (!disposed) material.value = state;
  } catch {
    if (!disposed) material.value = null;
  }
}

function applyMaterial(state: MaterialState | null): void {
  if (state === null) return;
  material.value = state;
}

async function openMenu(direction: 'left' | 'right'): Promise<void> {
  if (disposed) return;
  dir.value = direction;
  open.value = true;
  expandedStack.value = [];
  statusHint.value = null;
  // 打开即补取最新状态，WebView 早于事件就绪也不丢首次打开。
  await refreshState();
  await nextTick();
  const [first] = focusableOfLevel(0);
  first?.focus();
}

onMounted(async () => {
  const unlistenOpen = await listenMenuOpenEvents((payload) => {
    if (disposed || payload === null) return;
    void openMenu(payload.dir);
  });
  if (disposed) {
    await releaseListeners([unlistenOpen]);
    return;
  }
  unlisteners.push(unlistenOpen);
  const unlistenSnapshot = await listenMenuSnapshotEvents((snapshot) => {
    if (snapshot === null) return;
    view.value = snapshot;
    if (snapshot.revoked) {
      // 撤权后收起所有级联；树只保留控制中心与退出两个可达项。
      expandedStack.value = [];
    }
  });
  if (disposed) {
    await releaseListeners([unlistenSnapshot]);
    return;
  }
  unlisteners.push(unlistenSnapshot);
  const unlistenMaterial = await listenMaterialEvents(applyMaterial);
  if (disposed) {
    await releaseListeners([unlistenMaterial]);
    return;
  }
  unlisteners.push(unlistenMaterial);
  await refreshState();
});

onBeforeUnmount(async () => {
  disposed = true;
  const attached = unlisteners;
  unlisteners = [];
  const outcome = await releaseListeners(attached);
  if (!outcome.ok) {
    document.documentElement.dataset.listenerRelease = 'failed';
  }
});
</script>

<template>
  <div v-if="open" class="osd themed" @pointerdown="onCanvasPointerdown">
    <div
      v-for="(items, level) in levels"
      :key="level"
      class="menu"
      :class="dir === 'left' ? 'to-left' : 'to-right'"
      role="menu"
      :data-menu-level="level"
      :aria-label="level === 0 ? '宠物菜单' : undefined"
    >
      <div v-if="level === 0" class="osd-head">
        <div class="r">
          <b>{{ headerBuddy ?? '未签发伙伴' }}</b>
          <span class="muted">{{ headerPreset }}</span>
        </div>
        <div class="muted small">
          {{ paused ? '动画已暂停' : '动画播放中' }}
        </div>
      </div>
      <template v-for="node in items" :key="node.id">
        <button
          class="mi"
          :class="{ danger: node.danger }"
          role="menuitem"
          :data-menu-id="node.id"
          :aria-disabled="isDisabled(node) ? 'true' : undefined"
          :aria-haspopup="node.kind === 'submenu' ? 'menu' : undefined"
          :aria-expanded="node.kind === 'submenu' && expandedStack[level] === node ? 'true' : 'false'"
          :title="node.disabledReason ?? undefined"
          @click="runAction(node)"
          @mouseenter="onItemEnter(level, node)"
          @keydown="onItemKeydown($event, level, node)"
        >
          <span v-if="node.checked" class="chk" aria-hidden="true">✓</span>
          <span class="lbl">{{ node.label }}</span>
          <span v-if="node.kind === 'submenu'" class="arr" aria-hidden="true">›</span>
          <span v-else-if="node.disabledReason !== null" class="why">{{ node.disabledReason }}</span>
          <span v-else-if="node.hint !== null" class="k">{{ node.hint }}</span>
        </button>
      </template>
    </div>
    <p v-if="statusHint" class="status" role="status">{{ statusHint }}</p>
  </div>
</template>

<style scoped>
.osd {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.menu {
  position: absolute;
  top: 12px;
  left: 12px;
  min-width: 196px;
  max-height: calc(100% - 24px);
  overflow: auto;
  padding: 5px;
  border-radius: 12px;
  background: color-mix(in oklch, var(--panel) 88%, transparent);
  backdrop-filter: blur(18px) saturate(1.3);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-2);
  color: var(--ink);
  font-size: 13px;
}
/* 级联按打开时确定的方向展开，展示期间不再翻转。 */
.menu.to-left .menu,
.menu + .menu.to-left {
  left: auto;
}


.osd-head {
  padding: 8px 9px 9px;
  border-bottom: 1px solid var(--line);
  margin: -5px -5px 5px;
  display: grid;
  gap: 6px;
}
.osd-head .r {
  display: flex;
  align-items: center;
  gap: 8px;
}
.osd-head b {
  font-size: 13.5px;
}
.osd-head .muted {
  margin-left: auto;
  color: var(--ink-3);
}
.small {
  font-size: 11px;
}

.mi {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border-radius: 7px;
  text-align: left;
  position: relative;
  white-space: nowrap;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.mi:hover:not([aria-disabled='true']),
.mi:focus-visible {
  background: var(--accent-soft);
  outline: none;
}
.mi .lbl {
  flex: 0 1 auto;
}
.mi .k {
  margin-left: auto;
  color: var(--ink-3);
  font-size: 11.5px;
  padding-left: 14px;
}
.mi .arr {
  margin-left: auto;
  color: var(--ink-3);
  padding-left: 14px;
}
.mi .why {
  margin-left: auto;
  color: var(--ink-3);
  font-size: 11px;
  padding-left: 14px;
}
.mi .chk {
  width: 14px;
  color: var(--accent);
}
.mi.danger {
  color: var(--danger);
}
.mi.danger:hover:not([aria-disabled='true']) {
  background: var(--danger-soft);
}
.mi[aria-disabled='true'] {
  color: var(--ink-3);
  cursor: default;
}
.mi[aria-disabled='true']:hover {
  background: none;
}

.status {
  position: absolute;
  left: 12px;
  bottom: 12px;
  margin: 0;
  padding: 4px 10px;
  border-radius: 8px;
  background: var(--panel);
  border: 1px solid var(--line);
  font-size: 11.5px;
  color: var(--danger);
}
</style>
