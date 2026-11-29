<script setup lang="ts">
/**
 * 创作工作台外壳（workbench 窗口根视图）：两个常驻页面——「素材画布」以
 * 常驻本地 iframe 装入独立构建的 `workbench/index.html?desktop=1`（默认页），
 * 「动画编排」复用既有 Vue 编辑器及其全部编辑保护。切页与隐藏不卸载任何
 * 编辑器，iframe 不因切页重载。
 *
 * 父桥接线（docs/GATEWAY.md「W2a 桌面桥接施工契约」）：监听先于 iframe src
 * 安装；子页消息先复验 event.source 与本地同源 origin，再交给父桥校验
 * session/id/command。发送一律使用精确 origin。主题复用浮窗的事件/补拉
 * 接收代际，事件订阅与启动补拉都接入；默认主题（含撤权复位）仍按完整
 * 三字段转发，null 只表示尚未取得初值。项目状态事件按修订单调呈现，只
 * 转发四字段投影，不携带伙伴或聊天数据。
 *
 * W2c 助手与 MCP：各自沿用同一父桥模式，通知只有 { revision }；子页请求
 * 不得自填 documentRevision，由外壳从已 attach 的 W2b 生成状态注入，并在
 * 每次回包前复验 session、document 与单调版本。MCP 连接口令只在 start 或
 * 显式 connection 回包转给当前子页，状态推送与通知不含 token。
 *
 * 退出呈现：分别监听动画编辑器与素材画布的状态。退出受阻时自动切到唯一
 * 受阻的一页；两边都有稿时不自动切换，横幅提供逐页处置入口。清空或保存
 * 任何一个编辑器都不构成对另一个的丢弃授权。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import WorkbenchView from './WorkbenchView.vue';
import { PrototypeBoundaryError } from '../core/failure';
import { releaseListeners, type Unlisten } from '../core/listeners';
import { themeEventCssVars, type ThemeEventPayload } from '../core/theme';
import {
  childSourceAllowed,
  parseChildMessage,
  WorkbenchParentBridge,
  type ParentBridgeInvokeFailure,
  type ParentBridgeTheme,
} from '../core/workbenchParentBridge';
import type { WorkbenchHostState } from '../core/workbenchIpc';
import type { WorkbenchProjectState } from '../core/workbenchProjectIpc';
import type { GenerationState } from '../core/workbenchGenerationIpc';
import { WorkbenchGenerationParentBridge } from '../core/workbenchGenerationParentBridge';
import { WorkbenchToolsParentBridge } from '../core/workbenchToolsParentBridge';
import { WorkbenchAssistantParentBridge } from '../core/workbenchAssistantParentBridge';
import { WorkbenchMcpParentBridge } from '../core/workbenchMcpParentBridge';
import type { ToolsState } from '../core/workbenchToolsIpc';
import type { AssistantState } from '../core/workbenchAssistantIpc';
import type { McpState } from '../core/workbenchMcpIpc';
import {
  createThemeStateReceiver,
  dispatchWorkbenchProjectCommand,
  listenThemeEvents,
  listenWorkbenchEvents,
  listenWorkbenchProjectEvents,
  listenWorkbenchGenerationEvents,
  dispatchWorkbenchGenerationCommand,
  dispatchWorkbenchToolsCommand,
  listenWorkbenchToolsEvents,
  dispatchWorkbenchAssistantCommand,
  listenWorkbenchAssistantEvents,
  dispatchWorkbenchMcpCommand,
  listenWorkbenchMcpEvents,
} from '../platform/tauri';

type ShellPage = 'media' | 'animation';

/** iframe 的本地相对子路径；独立构建产物由构建链复制到 dist/workbench。 */
const WORKBENCH_FRAME_PATH = 'workbench/index.html?desktop=1';

const activePage = ref<ShellPage>('media');
/** 置空表示尚未装载；装载发生在 message 监听安装之后。 */
const frameSrc = ref('');
const frameRef = ref<HTMLIFrameElement | null>(null);
/** 父桥可见状态推进时递增，驱动连接展示重新求值。 */
const bridgeVersion = ref(0);
const mediaState = ref<WorkbenchProjectState | null>(null);
const generationState = ref<GenerationState | null>(null);
const toolsState = ref<ToolsState | null>(null);
const assistantState = ref<AssistantState | null>(null);
const mcpState = ref<McpState | null>(null);
const animationState = ref<WorkbenchHostState | null>(null);
const linkProblem = ref<string | null>(null);
/** 跨窗只读主题：映射到 `.themed` 容器的 --h/--cm，不写回主窗。 */
const themeVars = ref<Record<string, string>>({});

let disposed = false;
let messageListenerInstalled = false;
let sessionCounter = 0;
const unlisteners: Unlisten[] = [];
let generationBridge: WorkbenchGenerationParentBridge | null = null;
let toolsBridge: WorkbenchToolsParentBridge | null = null;
let assistantBridge: WorkbenchAssistantParentBridge | null = null;
let mcpBridge: WorkbenchMcpParentBridge | null = null;

function selfOrigin(): string {
  return window.location.origin;
}

function newSessionId(): string {
  sessionCounter += 1;
  const random = Math.floor(Math.random() * 0xffffffff).toString(36);
  return `wb-shell-${Date.now().toString(36)}-${sessionCounter.toString(36)}-${random}`;
}

const bridge = new WorkbenchParentBridge({
  post: (message) => {
    // 精确 origin 发送：iframe 与父页同源（本地构建产物），不用星号。
    const frame = frameRef.value;
    if (frame === null || frame.contentWindow === null) {
      throw new Error('workbench frame is not available');
    }
    frame.contentWindow.postMessage(message, selfOrigin());
  },
  invokeProject: async (command) => {
    try {
      return await dispatchWorkbenchProjectCommand(command);
    } catch (error) {
      // 回包形状无效与调用失败分开呈现；两者都按未知保留在父桥记录里。
      const failure: ParentBridgeInvokeFailure =
        error instanceof PrototypeBoundaryError && error.code === 'invalid_workbench_state'
          ? 'invalid_reply'
          : 'unavailable';
      throw failure;
    }
  },
  newSessionId,
  delay: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  onChange: () => {
    bridgeVersion.value += 1;
    generationBridge?.resumeAttach();
    toolsBridge?.resume();
    assistantBridge?.resume();
    mcpBridge?.resume();
  },
});

generationBridge = new WorkbenchGenerationParentBridge({
  post: (message) => {
    const frame = frameRef.value;
    if (frame?.contentWindow === null || frame === null) throw new Error('workbench frame is not available');
    frame.contentWindow.postMessage(message, selfOrigin());
  },
  invoke: dispatchWorkbenchGenerationCommand,
  readProjectState: async () => (await dispatchWorkbenchProjectCommand({ type: 'state' })).state,
  consumeProjectState: (state) => consumeMediaState(state as WorkbenchProjectState),
  session: () => bridge.currentSession,
  connected: () => bridge.isConnected,
  onState: (state) => {
    generationState.value = state;
    toolsBridge?.resume();
    assistantBridge?.resume();
    mcpBridge?.resume();
  },
});

toolsBridge = new WorkbenchToolsParentBridge({
  post: (message) => {
    const frame = frameRef.value;
    if (!frame?.contentWindow) throw new Error('workbench frame is not available');
    frame.contentWindow.postMessage(message, selfOrigin());
  },
  invoke: dispatchWorkbenchToolsCommand,
  session: () => bridge.currentSession,
  connected: () => bridge.isConnected,
  document: () => generationState.value,
  readProjectState: async () => (await dispatchWorkbenchProjectCommand({ type: 'state' })).state,
  consumeProjectState: (state) => consumeMediaState(state as WorkbenchProjectState),
  onState: (state) => { toolsState.value = state; },
});

assistantBridge = new WorkbenchAssistantParentBridge({
  post: (message) => {
    const frame = frameRef.value;
    if (!frame?.contentWindow) throw new Error('workbench frame is not available');
    frame.contentWindow.postMessage(message, selfOrigin());
  },
  invoke: dispatchWorkbenchAssistantCommand,
  session: () => bridge.currentSession,
  connected: () => bridge.isConnected,
  document: () => generationState.value,
  onState: (state) => { assistantState.value = state; },
});

mcpBridge = new WorkbenchMcpParentBridge({
  post: (message) => {
    const frame = frameRef.value;
    if (!frame?.contentWindow) throw new Error('workbench frame is not available');
    frame.contentWindow.postMessage(message, selfOrigin());
  },
  invoke: dispatchWorkbenchMcpCommand,
  session: () => bridge.currentSession,
  connected: () => bridge.isConnected,
  document: () => generationState.value,
  onState: (state) => { mcpState.value = state; },
});

// W2b attach/documentRevision is the single document fence for every control
// bridge. Re-evaluate whenever the generation projection advances, including
// projection updates that do not pass through the generation callback above.
watch(generationState, () => {
  toolsBridge?.resume();
  assistantBridge?.resume();
  mcpBridge?.resume();
}, { flush: 'sync' });

/**
 * 主题映射：null 只表示尚未取得初值；其余负载（含撤权复位的默认主题）
 * 一律按 { hue, chroma, mode } 三字段完整转发，不能用 null 代替复位通知。
 * 只接收，不上报。
 */
function childTheme(payload: ThemeEventPayload | null): ParentBridgeTheme | null {
  if (payload === null) return null;
  return { hue: payload.hue, chroma: payload.chroma, mode: payload.mode };
}

const themeReceiver = createThemeStateReceiver((payload) => {
  if (payload !== null) themeVars.value = themeEventCssVars(payload);
  bridge.pushTheme(childTheme(payload));
});

/** 事件按修订单调呈现：迟到或同修订事件不回退外壳与子页可见状态。 */
function consumeMediaState(state: WorkbenchProjectState | null): void {
  if (disposed || state === null) return;
  const known = mediaState.value;
  if (known !== null && state.revision <= known.revision) return;
  mediaState.value = state;
  bridge.pushHostState(state);
}

function consumeAnimationState(state: WorkbenchHostState | null): void {
  if (disposed || state === null) return;
  const known = animationState.value;
  if (known !== null && state.revision <= known.revision) return;
  animationState.value = state;
}

/** 子页消息入口：来源与同源校验先行，形状与 session 交父桥裁决。 */
function onMessage(event: MessageEvent): void {
  if (disposed) return;
  const frame = frameRef.value;
  if (frame === null) return;
  if (!childSourceAllowed(event.source, frame.contentWindow, event.origin, selfOrigin())) return;
  const message = parseChildMessage(event.data);
  if (message === null) {
    void toolsBridge?.handleMessage(event.source, frame.contentWindow, event.origin, selfOrigin(), event.data);
    if (generationBridge !== null) {
      void generationBridge.handleMessage(event.source, frame.contentWindow, event.origin, selfOrigin(), event.data);
    }
    void assistantBridge?.handleMessage(event.source, frame.contentWindow, event.origin, selfOrigin(), event.data);
    void mcpBridge?.handleMessage(event.source, frame.contentWindow, event.origin, selfOrigin(), event.data);
    return;
  }
  if (message.kind === 'ready') {
    bridge.handleReady();
    return;
  }
  bridge.handleRequest(message.session, message.id, message.command);
}

function onFrameLoad(): void {
  bridge.handleLoad();
  toolsBridge?.handleLoad(bridge.currentSession);
  void generationBridge?.handleLoad(bridge.currentSession);
  assistantBridge?.handleLoad(bridge.currentSession);
  mcpBridge?.handleLoad(bridge.currentSession);
}

function showMedia(): void {
  activePage.value = 'media';
}

function showAnimation(): void {
  activePage.value = 'animation';
}

onMounted(async () => {
  // 监听先于 src：先装 message 监听再赋 src，早到的 ready 才能被父桥缓存。
  if (typeof window !== 'undefined') {
    window.addEventListener('message', onMessage);
    messageListenerInstalled = true;
  }
  frameSrc.value = WORKBENCH_FRAME_PATH;
  try {
    unlisteners.push(await listenWorkbenchProjectEvents(consumeMediaState));
  } catch {
    if (!disposed) linkProblem.value = '无法监听素材画布状态，请从桌面重新打开创作工作台。';
  }
  try {
    unlisteners.push(await listenWorkbenchGenerationEvents((payload) => generationBridge?.handleInvalidation(payload)));
  } catch {
    if (!disposed) linkProblem.value = '无法监听生成任务状态，请从桌面重新打开创作工作台。';
  }
  try {
    const unlisten = await listenWorkbenchToolsEvents(payload => toolsBridge?.handleInvalidation(payload));
    if (disposed) await releaseListeners([unlisten]);
    else unlisteners.push(unlisten);
  } catch {
    if (!disposed) linkProblem.value = '无法监听画布助手状态，请重新打开创作工作台。';
  }
  try {
    const unlisten = await listenWorkbenchAssistantEvents(payload => assistantBridge?.handleInvalidation(payload));
    if (disposed) await releaseListeners([unlisten]);
    else unlisteners.push(unlisten);
  } catch {
    if (!disposed) linkProblem.value = '无法监听内置助手状态，请重新打开创作工作台。';
  }
  try {
    const unlisten = await listenWorkbenchMcpEvents(payload => mcpBridge?.handleInvalidation(payload));
    if (disposed) await releaseListeners([unlisten]);
    else unlisteners.push(unlisten);
  } catch {
    if (!disposed) linkProblem.value = '无法监听 MCP 控制状态，请重新打开创作工作台。';
  }
  if (disposed) return;
  try {
    unlisteners.push(await listenWorkbenchEvents(consumeAnimationState));
  } catch {
    if (!disposed) linkProblem.value = '无法监听动画编辑器状态，请从桌面重新打开创作工作台。';
  }
  if (disposed) return;
  // 旧工作台与素材画布同样只读跟随主窗主题：先订阅后续事件，再补拉纠正
  // 一次装载竞态；两者复用同一接收代际，事件先到使补拉结果作废。
  try {
    const unlistenTheme = await listenThemeEvents(themeReceiver.onEvent);
    if (disposed) {
      await releaseListeners([unlistenTheme]);
      return;
    }
    unlisteners.push(unlistenTheme);
  } catch {
    if (!disposed) linkProblem.value = '无法监听主题事件，请从桌面重新打开创作工作台。';
  }
  if (!disposed) await themeReceiver.pull();
});

onBeforeUnmount(() => {
  disposed = true;
  bridge.dispose();
  generationBridge?.dispose();
  toolsBridge?.dispose();
  assistantBridge?.dispose();
  mcpBridge?.dispose();
  themeReceiver.close();
  if (messageListenerInstalled && typeof window !== 'undefined') {
    window.removeEventListener('message', onMessage);
    messageListenerInstalled = false;
  }
  void releaseListeners(unlisteners);
});

const mediaExitBlocked = computed(() => mediaState.value?.exitBlocked === true);
const animationExitBlocked = computed(() => animationState.value?.exitBlocked === true);
const anyExitBlocked = computed(() => mediaExitBlocked.value || animationExitBlocked.value);
const generationExitBlocked = computed(() => generationState.value?.exitBlocked === true || (generationState.value?.activeResources ?? 0) > 0);
const toolsExitBlocked = computed(() => toolsState.value?.exitBlocked === true);

/** 退出阻断包含运行中资源，与「仅退出受阻」分开判断。 */
function controlStateBlocked(state: AssistantState | McpState | null): boolean {
  return state !== null && (state.exitBlocked === true || (state.activeResources ?? 0) > 0);
}

/**
 * 状态失联（null）时不能当作解除：只接受当前已 attach 的 W2b document 成功
 * 状态作为明确解除依据。旧代际状态即使非空也不得清除阻断。
 */
function controlStateMatchesDocument(state: AssistantState | McpState): boolean {
  const generation = generationState.value;
  if (generation === null) return false;
  return state.documentRevision === generation.documentRevision
    && state.documentSession === generation.documentSession;
}

/**
 * 最后一次确认的助手/MCP 退出阻断。failClosed 只把可见状态置空，不等于用户
 * 已处置；横幅与「前往素材画布」入口保留到当前 document 的成功状态明确解除。
 */
const assistantExitLatch = ref(false);
const mcpExitLatch = ref(false);

watch(assistantState, (state) => {
  if (state === null || !controlStateMatchesDocument(state)) return;
  if (controlStateBlocked(state)) assistantExitLatch.value = true;
  else if (controlStateMatchesDocument(state)) assistantExitLatch.value = false;
}, { flush: 'sync' });
watch(mcpState, (state) => {
  if (state === null || !controlStateMatchesDocument(state)) return;
  if (controlStateBlocked(state)) mcpExitLatch.value = true;
  else if (controlStateMatchesDocument(state)) mcpExitLatch.value = false;
}, { flush: 'sync' });

const assistantExitBlocked = computed(() => controlStateBlocked(assistantState.value) || assistantExitLatch.value);
const mcpExitBlocked = computed(() => controlStateBlocked(mcpState.value) || mcpExitLatch.value);
/** 「前往素材画布」入口与横幅同源：阻断未明确解除前不得消失。 */
const mediaDisposalAction = computed(() => mediaExitBlocked.value || toolsExitBlocked.value || assistantExitBlocked.value || mcpExitBlocked.value);
watch([toolsExitBlocked, assistantExitBlocked, mcpExitBlocked], ([tools, assistant, mcp]) => {
  if (tools || assistant || mcp) activePage.value = 'media';
});

const exitBannerText = computed(() => {
  if (generationExitBlocked.value) return '应用退出被暂缓：生成任务仍需处置或资源尚未释放。';
  if (toolsExitBlocked.value) return '应用退出被暂缓：画布助手的修改仍需确认，请前往素材画布处理。';
  if (assistantExitBlocked.value) return '应用退出被暂缓：内置助手仍有运行或待确认结果，请前往素材画布处理。';
  if (mcpExitBlocked.value) return '应用退出被暂缓：MCP 服务仍有连接或待处理资源，请前往素材画布处理。';
  return '应用退出被暂缓：工作台还有未处置的编辑，请逐页确认保留或清空。';
});

// 退出受阻期间跟随「对应页」：唯一受阻的一页获得呈现；两边都有稿时不自动
// 来回切换，交给横幅逐页处置；当前页解除后切到仍受阻的一页。
watch([mediaExitBlocked, animationExitBlocked], ([media, animation]) => {
  if (media && animation) return;
  if (media) activePage.value = 'media';
  else if (animation) activePage.value = 'animation';
});

const mediaStatusText = computed(() => {
  void bridgeVersion.value;
  if (linkProblem.value !== null) return linkProblem.value;
  if (!bridge.isConnected) return '正在连接素材画布…';
  const state = mediaState.value;
  if (state === null) return '素材画布已连接';
  if (state.busy) return '素材画布已连接 · 正在保存或处理项目操作';
  return state.dirty ? '素材画布已连接 · 有未保存的修改' : '素材画布已连接';
});
</script>

<template>
  <div class="wbs-root themed" :style="themeVars">
    <header class="wbs-top">
      <nav class="wbs-switch" aria-label="工作台页面" data-workbench-pages>
        <button
          type="button"
          class="wbs-tab"
          :class="{ 'wbs-tab-active': activePage === 'media' }"
          :aria-current="activePage === 'media' ? 'page' : undefined"
          data-workbench-page="media"
          @click="showMedia"
        >
          素材画布
        </button>
        <button
          type="button"
          class="wbs-tab"
          :class="{ 'wbs-tab-active': activePage === 'animation' }"
          :aria-current="activePage === 'animation' ? 'page' : undefined"
          data-workbench-page="animation"
          @click="showAnimation"
        >
          动画编排
        </button>
      </nav>
      <p class="wbs-status" data-workbench-media-status>{{ mediaStatusText }}</p>
    </header>

    <p v-if="anyExitBlocked || generationExitBlocked || toolsExitBlocked || assistantExitBlocked || mcpExitBlocked" class="wbs-banner" role="alert" data-workbench-exit-banner>
      <span class="wbs-banner-text">{{ exitBannerText }}</span>
      <button
        v-if="mediaDisposalAction"
        type="button"
        class="wbs-banner-action"
        data-workbench-goto-media
        @click="showMedia"
      >
        前往素材画布处置
      </button>
      <button
        v-if="animationExitBlocked"
        type="button"
        class="wbs-banner-action"
        data-workbench-goto-animation
        @click="showAnimation"
      >
        前往动画页处置
      </button>
    </p>

    <main class="wbs-body">
      <section
        v-show="activePage === 'media'"
        class="wbs-media"
        aria-label="素材画布"
        data-workbench-media-page
      >
        <iframe
          v-if="frameSrc !== ''"
          ref="frameRef"
          class="wbs-frame"
          title="素材画布"
          :src="frameSrc"
          @load="onFrameLoad"
        ></iframe>
      </section>
      <section
        v-show="activePage === 'animation'"
        class="wbs-animation"
        aria-label="动画编排"
        data-workbench-animation-page
      >
        <WorkbenchView />
      </section>
    </main>
  </div>
</template>

<style scoped>
.wbs-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg);
  color: var(--ink);
}

.wbs-top {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}

.wbs-switch {
  display: flex;
  gap: 6px;
}

.wbs-tab {
  padding: 6px 14px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: transparent;
  color: var(--ink);
  cursor: pointer;
}

.wbs-tab:hover {
  background: var(--hover);
}

.wbs-tab-active,
.wbs-tab-active:hover {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--ink);
  font-weight: 600;
}

.wbs-status {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
  color: var(--ink-3);
  font-size: 12px;
}

.wbs-banner {
  flex-shrink: 0;
  display: flex;
  gap: 10px;
  align-items: flex-start;
  margin: 0;
  padding: 8px 16px;
  border-bottom: 1px solid var(--line);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12.5px;
  line-height: 1.7;
}

.wbs-banner-text {
  flex: 1;
  min-width: 0;
}

.wbs-banner-action {
  flex: none;
  padding: 3px 10px;
  border: 1px solid currentColor;
  border-radius: 999px;
  background: none;
  color: inherit;
  cursor: pointer;
}

.wbs-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.wbs-media {
  flex: 1;
  min-height: 0;
  display: flex;
}

.wbs-frame {
  flex: 1;
  width: 100%;
  height: 100%;
  border: 0;
  background: var(--bg);
}

.wbs-animation {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
