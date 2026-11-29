<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import type { MaterialState } from '../core/material';
import { parseMenuSnapshot, parseFloatEnvelope, type MenuSnapshot } from '../core/floaters';
import { buildMenuTree, type MenuAction, type MenuTreeNode } from '../core/menuTree';
import { releaseListeners, type Unlisten } from '../core/listeners';
import { themeEventCssVars } from '../core/theme';
import {
  dispatchMaterialCommand,
  createThemeStateReceiver,
  invokeWindowCommand,
  listenMaterialEvents,
  listenMenuOpenEvents,
  listenMenuSnapshotInvalidations,
  listenThemeEvents,
  requestMaterialState,
  requestRawSnapshot,
} from '../platform/tauri';

/**
 * V2-2 右键菜单：透明 WebView 浮窗，由一棵数据树驱动。方向在打开时确定
 * （dir 事件参数），本次展示期间级联只朝该方向展开、不再翻转；完整键盘
 * 支持（方向键/Enter/Space/Left/Esc）；灰显项带文字说明且不可执行。
 * 菜单没有任何业务派发命令：导航走 show_main，播放走仅 play 的素材命令。
 */

const open = ref(false);
const dir = ref<'left' | 'right'>('right');
const view = ref<MenuSnapshot | null>(null);
const material = ref<MaterialState | null>(null);
const statusHint = ref<string | null>(null);
/** 跨窗主题事件映射到本窗 `.themed` 容器的内联变量；复位值为空对象。 */
const themeVars = ref<Record<string, string>>({});
const themeReceiver = createThemeStateReceiver((payload) => {
  if (payload !== null) themeVars.value = themeEventCssVars(payload);
});
/** 已展开的子菜单栈；级联只朝打开时确定的方向展开。 */
const expandedStack = ref<MenuTreeNode[]>([]);
let disposed = false;
let unlisteners: Unlisten[] = [];
/** 刷新序号：只允许最新一次请求的回包落到视图。 */
let stateSeq = 0;
let refreshAgain = false;
let refreshLoop: Promise<void> | null = null;
/** 撤权代际：收到撤权事件或回包即递增，旧代际的在途回包一律丢弃。 */
let revokeGeneration = 0;
/** 最新已接受的跨伙伴呈现修订：查询回包与事件共用同一排序。 */
let latestPresentationRevision = -1;

const tree = computed(() => buildMenuTree(view.value, material.value));
const levels = computed<MenuTreeNode[][]>(() => [
  tree.value,
  ...expandedStack.value.map((node) => node.children),
]);

const headerBuddy = computed(() => view.value?.buddyLabel ?? null);
const headerPreset = computed(() => view.value?.activePreset ?? null);
const paused = computed(() => material.value?.status === 'paused');

/**
 * 每个菜单项的 `svg.i` 图标符号：顶层项用预览同名图标，子项沿用所属分组；
 * 勾选态用尾部 ✓ 表达，不被图标替换。
 */
function iconFor(node: MenuTreeNode): string {
  if (node.id === 'materials.toggle-pause') return paused.value ? 'menu-i-play' : 'menu-i-pause';
  if (node.id === 'materials.studio') return 'menu-i-edit';
  if (node.id.startsWith('materials.')) return 'menu-i-play';
  switch (node.id.split('.')[0]) {
    case 'chat':
      return 'menu-i-chat';
    case 'ask':
      return 'menu-i-sparkle';
    case 'interact':
      return 'menu-i-hand';
    case 'assist':
      return 'menu-i-sparkle';
    case 'preset':
      return 'menu-i-key';
    case 'memory':
      return 'menu-i-mem';
    case 'ability':
      return 'menu-i-skill';
    case 'control':
      return 'menu-i-window';
    case 'pin':
      return 'menu-i-pin';
    case 'hide':
      return 'menu-i-eye';
    case 'quit':
      return 'menu-i-exit';
    default:
      return 'menu-i-sparkle';
  }
}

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
      // 退出的伙伴上下文由桌面端取最新状态；菜单不携带、不自报。
      await invokeWindowCommand('quit');
      return;
    case 'play':
      await playAction(action.actionId);
      return;
  }
}

/** 菜单只发 play；与主窗素材命令共用唯一队列，状态经素材事件同步回主窗。 */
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
    statusHint.value = reply.error?.message ?? '本次素材命令未能完成。';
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
  stateSeq += 1;
  refreshAgain = true;
  if (refreshLoop !== null) return refreshLoop;
  const loop = (async () => {
    while (refreshAgain && !disposed) {
      refreshAgain = false;
      await refreshStateOnce(stateSeq);
    }
  })();
  refreshLoop = loop;
  try {
    await loop;
  } finally {
    if (refreshLoop === loop) refreshLoop = null;
  }
}

async function refreshStateOnce(seq: number): Promise<void> {
  const generation = revokeGeneration;
  const revisionAtRequest = latestPresentationRevision;
  try {
    const payload = await requestRawSnapshot();
    // 序号不是最新或期间已撤权：整条丢弃，不回填伙伴名与菜单项。
    if (disposed || seq !== stateSeq || generation !== revokeGeneration) return;
    const snapshot = parseFloatEnvelope(payload, parseMenuSnapshot);
    // 回包与事件统一走 applyMenuSnapshot：撤权锁存与呈现排序都在同一入口判定。
    if (snapshot === null) {
      // 解析失败按旧行为清空视图，但不得抹掉期间已落地的新事件。
      if (latestPresentationRevision === revisionAtRequest) view.value = null;
    } else {
      // 回包只接收严格更新的呈现修订。
      applyMenuSnapshot(snapshot, true);
    }
  } catch {
    // 旧请求失败不得抹掉期间已落地的新事件：没有更新修订时才回到空视图。
    if (
      !disposed &&
      seq === stateSeq &&
      generation === revokeGeneration &&
      latestPresentationRevision === revisionAtRequest
    ) {
      view.value = null;
    }
  }
  // 已撤权：素材缓存保持清空，不再读取新的素材状态。
  if (disposed || revokeGeneration > 0) return;
  const materialAtRequest = material.value;
  try {
    const state = await requestMaterialState();
    // 素材回包与事件共用 applyMaterial：按资源/播放代际排序，旧回包不得覆盖新事件。
    if (!disposed && seq === stateSeq && generation === revokeGeneration) applyMaterial(state);
  } catch {
    // 读取失败不吞掉期间已落地的素材事件；素材未变时才回到空态。
    if (
      !disposed &&
      seq === stateSeq &&
      generation === revokeGeneration &&
      material.value === materialAtRequest
    ) {
      material.value = null;
    }
  }
}

/** 撤权清场：递增代际、清空素材缓存与级联；旧回包因此全部失效。 */
function enterMenuRevocation(): void {
  revokeGeneration += 1;
  material.value = null;
  expandedStack.value = [];
  statusHint.value = null;
}

/**
 * 快照统一入口：事件与刷新回包都经此落地，撤权锁存一律在这里判定。
 * 事件和查询共用跨伙伴呈现修订，允许业务修订相同或回退。
 */
function applyMenuSnapshot(snapshot: MenuSnapshot | null, _fromRefresh = false): void {
  if (snapshot === null) return;
  // 撤权是单调锁存：撤权快照无论修订高低都落地，并递增代际让在途回包失效。
  if (snapshot.revoked) {
    latestPresentationRevision = Math.max(latestPresentationRevision, snapshot.presentationRevision);
    view.value = snapshot;
    enterMenuRevocation();
    return;
  }
  // 撤权之后任何非撤权事件或回包都不能复活伙伴名或素材。
  if (revokeGeneration > 0) return;
  // 修订单调：迟到的旧回包不得覆盖较新的事件。
  if (snapshot.presentationRevision <= latestPresentationRevision) return;
  latestPresentationRevision = snapshot.presentationRevision;
  view.value = snapshot;
}

/** 素材新旧按资源代际与播放代际排序：较旧的查询回包不得覆盖较新的事件。 */
function isNewerMaterial(state: MaterialState, current: MaterialState): boolean {
  if (state.resourceGeneration !== current.resourceGeneration) {
    return state.resourceGeneration > current.resourceGeneration;
  }
  return state.playbackGeneration > current.playbackGeneration;
}

function applyMaterial(state: MaterialState | null): void {
  // 撤权后素材事件同样不能回填缓存：菜单只保留控制中心与退出两项。
  if (state === null || revokeGeneration > 0) return;
  const current = material.value;
  if (current !== null && !isNewerMaterial(state, current)) return;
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
  const unlistenSnapshot = await listenMenuSnapshotInvalidations(() => void refreshState());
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
  const unlistenTheme = await listenThemeEvents(themeReceiver.onEvent);
  if (disposed) {
    await releaseListeners([unlistenTheme]);
    return;
  }
  unlisteners.push(unlistenTheme);
  // 装载晚于主窗首份上报时补拉宿主缓存的当前主题，消除订阅竞态。
  if (!disposed) await themeReceiver.pull();
  await refreshState();
});

onBeforeUnmount(async () => {
  disposed = true;
  themeReceiver.close();
  const attached = unlisteners;
  unlisteners = [];
  const outcome = await releaseListeners(attached);
  if (!outcome.ok) {
    document.documentElement.dataset.listenerRelease = 'failed';
  }
});
</script>

<template>
  <div v-if="open" class="osd themed" :style="themeVars" @pointerdown="onCanvasPointerdown">
    <!-- 本地图标符号集：只作界面图标，不代表素材或业务状态。 -->
    <svg class="menu-defs" aria-hidden="true" focusable="false">
      <defs>
        <symbol id="menu-i-chat" viewBox="0 0 24 24"><path d="M20 11.5a8 8 0 0 1-11.6 7.1L4 20l1.4-4.2A8 8 0 1 1 20 11.5Z"/></symbol>
        <symbol id="menu-i-sparkle" viewBox="0 0 24 24"><path d="m12 3 2.2 6.3L20.5 12l-6.3 2.2L12 20.5l-2.2-6.3L3.5 12l6.3-2.7Z"/></symbol>
        <symbol id="menu-i-hand" viewBox="0 0 24 24"><path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12m0-1V4.5a1.5 1.5 0 0 1 3 0V12m0-6.5a1.5 1.5 0 0 1 3 0V13m0-4a1.5 1.5 0 0 1 3 0v5a7 7 0 0 1-12.5 4.3L5 15.5a1.6 1.6 0 0 1 2.5-2Z"/></symbol>
        <symbol id="menu-i-play" viewBox="0 0 24 24"><path d="M7 5v14l12-7Z"/></symbol>
        <symbol id="menu-i-pause" viewBox="0 0 24 24"><path d="M8 5v14m8-14v14"/></symbol>
        <symbol id="menu-i-edit" viewBox="0 0 24 24"><path d="m4 20 4-1 11-11-3-3L5 16Z"/></symbol>
        <symbol id="menu-i-key" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9m-4 4 3 3"/></symbol>
        <symbol id="menu-i-mem" viewBox="0 0 24 24"><path d="M12 6c-2-2-6-2-8 0v13c2-2 6-2 8 0 2-2 6-2 8 0V6c-2-2-6-2-8 0Zm0 0v13"/></symbol>
        <symbol id="menu-i-skill" viewBox="0 0 24 24"><path d="M10 3h4v3a2 2 0 1 0 4 0V3h3v7h-3a2 2 0 1 0 0 4h3v7h-7v-3a2 2 0 1 0-4 0v3H3v-7h3a2 2 0 1 0 0-4H3V3h7Z"/></symbol>
        <symbol id="menu-i-window" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></symbol>
        <symbol id="menu-i-pin" viewBox="0 0 24 24"><path d="M9 4h6l-1 6 4 3v2H6v-2l4-3ZM12 15v6"/></symbol>
        <symbol id="menu-i-eye" viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></symbol>
        <symbol id="menu-i-exit" viewBox="0 0 24 24"><path d="M10 4H5v16h5m0-8h11m-4-4 4 4-4 4"/></symbol>
        <symbol id="menu-pet-cat" viewBox="0 0 64 64">
          <path d="M14 26 13 9c0-2 2-2.6 3.4-1.4L25 15c4.6-1 9.4-1 14 0l8.6-7.4C49 6.4 51 7 51 9l-1 17c6 12 0 26-18 26S8 38 14 26Z"/>
          <path d="M22 33q3-3 6 0m8 0q3-3 6 0" fill="none"/>
          <path d="M30 38q2 2 4 0" fill="none"/>
        </symbol>
      </defs>
    </svg>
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
          <span class="osd-avatar" aria-hidden="true">
            <svg viewBox="0 0 64 64"><use href="#menu-pet-cat" /></svg>
          </span>
          <b>{{ headerBuddy ?? '未选择伙伴' }}</b>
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
          <svg class="i" aria-hidden="true"><use :href="`#${iconFor(node)}`" /></svg>
          <span class="lbl">{{ node.label }}</span>
          <span v-if="node.checked" class="chk" aria-hidden="true">✓</span>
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
/* 26px 伙伴头像：本体与描边都用宠物令牌，跟随当前伙伴主题。 */
.osd-avatar {
  width: 26px;
  height: 26px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--pet-body);
}
.osd-avatar svg {
  width: 22px;
  height: 22px;
  fill: var(--pet-body);
  stroke: var(--pet-line);
  stroke-width: 3;
  stroke-linejoin: round;
}
.small {
  font-size: 11px;
}
/* 图标符号集本体不占布局。 */
.menu-defs {
  position: absolute;
  width: 0;
  height: 0;
  overflow: hidden;
}
/* 预览 svg.i：16px 线性图标，颜色跟随文字。 */
svg.i {
  width: 16px;
  height: 16px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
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
  margin-left: auto;
  padding-left: 14px;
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

<style>
/* 菜单窗整窗透明：html、body 与 #app 都不留底色，真实窗口才看得见桌面。 */
html[data-window='menu'],
html[data-window='menu'] body,
html[data-window='menu'] #app {
  background: transparent !important;
}
</style>
