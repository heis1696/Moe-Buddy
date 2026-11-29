<script setup lang="ts">
/**
 * 创作工作台（独立 workbench 窗口）：动画编排与素材生成两类有界草稿画布。
 * 所有编辑都通过 core 的编辑命令；与宿主的开始编辑/清空/继续编辑握手按冻结
 * IPC 契约执行：首次编辑前确认开始；清空在途与结果未确认期间锁定编辑并记录
 * 期望版本，只有 discard 成功回执或证明其已完成的新版本权威 clean 状态才清空
 * 两类草稿；同版本/旧版本的 dirty 重读不能证明旧 discard 未执行，必须保持
 * 锁定，由用户显式「继续编辑」恢复（宿主推进版本并保留编辑，使旧 discard
 * 失效），不自动重发 discard。执行、保存、导出、播放全部禁用并说明原因；
 * API Key 不采集。
 *
 * 画布空白处右键（或画布焦点下 Shift+F10/菜单键）打开菜单：第一层「添加节点」
 * 展开当前图适用的分类/节点，节点落在触发点换算出的画布坐标上。菜单开关不构
 * 成编辑；锁定期间经菜单添加同样被闸门拒绝；切图、宿主清空、失焦、Esc、点
 * 外部与卸载都会关闭菜单并清理监听，旧意图不串图。左侧节点库默认收起，顶栏
 * 按钮与模板入口保留。
 */
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import WorkbenchCanvas from './workbench/WorkbenchCanvas.vue';
import { portOptions } from './workbench/flowAdapter';
import { clampMenuPosition, type CanvasMenuAnchor } from './workbench/menuPosition';
import { releaseListeners, type Unlisten } from '../core/listeners';
import { themeEventCssVars } from '../core/theme';
import {
  WORKBENCH_CANVAS_LABELS,
  WORKBENCH_CONDITION_LABELS,
  WORKBENCH_NODE_SPECS,
  WORKBENCH_PENDING_CAPABILITIES,
  WORKBENCH_PREEMPT_LABELS,
  WORKBENCH_TEMPLATES,
  WorkbenchEditor,
  workbenchHints,
  workbenchLockProblem,
  workbenchNodesOfCanvas,
  workbenchSameCondition,
  type WorkbenchActionPatch,
  type WorkbenchCanvasKind,
  type WorkbenchEdgeCondition,
  type WorkbenchEdgeConditionKind,
  type WorkbenchEditCommand,
  type WorkbenchEditLock,
  type WorkbenchNodeSnapshot,
  type WorkbenchNodeSpec,
  type WorkbenchParamSpec,
  type WorkbenchPreemptStrategy,
  type WorkbenchTemplateSpec,
} from '../core/workbench';
import {
  workbenchBeginEditCommand,
  workbenchContinueEditingCommand,
  workbenchDiscardCommand,
  workbenchStateCommand,
  type WorkbenchHostState,
} from '../core/workbenchIpc';
import {
  dispatchWorkbenchCommand,
  createThemeStateReceiver,
  listenThemeEvents,
  listenWorkbenchEvents,
} from '../platform/tauri';

const editor = new WorkbenchEditor();
/** 编辑器不是响应式对象；文档版本与闸门版本推进驱动界面重新求值。 */
const docVersion = ref(0);
const lockVersion = ref(0);
/** 参数提交后强制重建输入框，拒绝时 DOM 与模型回到一致。 */
const inputEpoch = ref(0);
/** 编辑被拒绝后推进，驱动两个画布按草稿快照复原画面。 */
const restoreEpoch = ref(0);
const activeCanvas = ref<WorkbenchCanvasKind>('animation');
const hostState = ref<WorkbenchHostState | null>(null);
/** 跨窗只读主题：只映射到本窗 `.themed` 容器的 --h/--cm，不写回主窗。 */
const themeVars = ref<Record<string, string>>({});
const themeReceiver = createThemeStateReceiver((payload) => {
  if (payload !== null) themeVars.value = themeEventCssVars(payload);
});
/** 各类 IPC 的在途标记；state 查询可并发，命令各自防重。 */
const stateInFlight = ref(0);
const discardInFlight = ref(false);
const continueInFlight = ref(false);
let beginInFlight: Promise<string | null> | null = null;
/** 固定安全的工作台 IPC 错误或未确认提示。 */
const hostProblem = ref<string | null>(null);
/** 最近一次被拒绝的画布编辑（端口、容量或闸门）。 */
const canvasProblem = ref<string | null>(null);
const libraryQuery = ref('');
const connectFrom = ref('');
const connectTo = ref('');
/** 节点库默认收起；添加节点的首选拾取路径是画布右键菜单，顶栏按钮保留开合。 */
const libraryOpen = ref(false);
const propertiesOpen = ref(true);
const selection = reactive<Record<WorkbenchCanvasKind, { nodeId: string | null; edgeId: string | null }>>({
  animation: { nodeId: null, edgeId: null },
  generation: { nodeId: null, edgeId: null },
});
const animationCanvasRef = ref<InstanceType<typeof WorkbenchCanvas> | null>(null);
const generationCanvasRef = ref<InstanceType<typeof WorkbenchCanvas> | null>(null);

/**
 * 画布右键菜单：打开时捕获来源画布、屏幕点与画布点；菜单开关本身不构成
 * 编辑（不发命令、不改 dirty），实际添加经 addFromMenu 走 runEdit 原有闸门。
 * 切图、宿主清空与卸载都会使旧菜单/未完成意图失效，不向另一张图串用。
 */
const contextMenu = ref<{ canvas: WorkbenchCanvasKind; anchor: CanvasMenuAnchor } | null>(null);
const menuSubOpen = ref(false);
const menuPosition = ref({ left: 0, top: 0 });
const menuRoot = ref<HTMLElement | null>(null);
const menuExpandButton = ref<HTMLButtonElement | null>(null);
let menuReturnFocus: HTMLElement | null = null;
let menuIntentEpoch = 0;

let disposed = false;
const unlisteners: Unlisten[] = [];
/** 本地操作代际：显式继续编辑裁决旧清空后推进；旧一代命令的迟到回包不再改写新一轮状态。 */
let opRound = 0;

function syncEditor(): void {
  docVersion.value = editor.documentVersion;
  lockVersion.value += 1;
}

const animationDraft = computed(() => {
  void docVersion.value;
  return editor.canvas('animation');
});
const generationDraft = computed(() => {
  void docVersion.value;
  return editor.canvas('generation');
});
const activeDraft = computed(() =>
  activeCanvas.value === 'animation' ? animationDraft.value : generationDraft.value,
);
const editLock = computed<WorkbenchEditLock | null>(() => {
  void lockVersion.value;
  return editor.editLock;
});
/** 清空结果未确认时的显式恢复入口；由用户决定，不自动重发 discard。 */
const showContinueRecovery = computed(() => {
  void lockVersion.value;
  return editor.editLock === 'unconfirmed' && editor.pendingDiscardRevision !== null;
});
const canUndo = computed(() => {
  void docVersion.value;
  void lockVersion.value;
  return editor.canUndo(activeCanvas.value);
});
const canRedo = computed(() => {
  void docVersion.value;
  void lockVersion.value;
  return editor.canRedo(activeCanvas.value);
});
const dirty = computed(() => hostState.value?.dirty === true);
const exitBlocked = computed(() => hostState.value?.exitBlocked === true);
/** 默认文案只讲用户可理解的动作；版本等细节收进“详情”。 */
const hostStatusText = computed(() => {
  if (hostState.value === null) return '尚未读取工作台状态';
  return `${dirty.value ? '有未清空的编辑' : '没有未清空的编辑'} · ${exitBlocked.value ? '应用退出被暂缓' : '应用退出正常'}`;
});
const hostDetailsText = computed(() => {
  const state = hostState.value;
  if (state === null) return '尚未从桌面应用读取到工作台状态。';
  return `状态版本 ${state.revision} · dirty=${state.dirty} · exitBlocked=${state.exitBlocked}`;
});
const selectedNode = computed(() => {
  void docVersion.value;
  const sel = selection[activeCanvas.value];
  return sel.nodeId === null ? null : editor.nodeAt(activeCanvas.value, sel.nodeId);
});
const selectedSpec = computed<WorkbenchNodeSpec | null>(() =>
  selectedNode.value === null ? null : WORKBENCH_NODE_SPECS[selectedNode.value.type],
);
/** 属性面板与条件表单共用的边选择信息；flow 表示动画时序边（可编辑条件）。 */
interface EdgeSelectionInfo {
  id: string;
  from: string;
  to: string;
  condition: WorkbenchEdgeCondition | null;
  priority: number;
  flow: boolean;
}

function edgeSelectionInfo(canvas: WorkbenchCanvasKind, edgeId: string): EdgeSelectionInfo | null {
  const edge = editor.canvas(canvas).edges.find((item) => item.id === edgeId);
  if (edge === undefined) return null;
  const from = editor.nodeAt(canvas, edge.fromNodeId);
  const to = editor.nodeAt(canvas, edge.toNodeId);
  const portKind = (node: WorkbenchNodeSnapshot | null, portId: string): string | null => {
    if (node === null) return null;
    const port = WORKBENCH_NODE_SPECS[node.type].ports.find((item) => item.id === portId);
    return port?.kind ?? null;
  };
  return {
    id: edge.id,
    from: from === null ? '未知节点' : WORKBENCH_NODE_SPECS[from.type].label,
    to: to === null ? '未知节点' : WORKBENCH_NODE_SPECS[to.type].label,
    condition: edge.condition,
    priority: edge.priority,
    flow: portKind(from, edge.fromPortId) === 'flow' && portKind(to, edge.toPortId) === 'flow',
  };
}

const selectedEdgeInfo = computed<EdgeSelectionInfo | null>(() => {
  void docVersion.value;
  const sel = selection[activeCanvas.value];
  return sel.edgeId === null ? null : edgeSelectionInfo(activeCanvas.value, sel.edgeId);
});
/** 动作级配置（动画编排画布）：优先级、抢占策略、入口与可选收尾入口。 */
const actionConfig = computed(() => {
  void docVersion.value;
  return editor.actionConfig();
});
const actionNodeOptions = computed(() =>
  animationDraft.value.nodes.map((node) => ({
    value: node.id,
    label: `${WORKBENCH_NODE_SPECS[node.type].label}（${shortNodeId(node.id)}）`,
  })),
);

function shortNodeId(nodeId: string): string {
  const index = nodeId.lastIndexOf('-');
  return index >= 0 ? nodeId.slice(index + 1) : nodeId;
}

interface ParamGroup {
  label: string;
  params: WorkbenchParamSpec[];
}

const selectedParamGroups = computed<ParamGroup[]>(() => {
  const spec = selectedSpec.value;
  if (spec === null) return [];
  const groups: ParamGroup[] = [];
  for (const param of spec.params) {
    let group = groups.find((item) => item.label === param.group);
    if (group === undefined) {
      group = { label: param.group, params: [] };
      groups.push(group);
    }
    group.params.push(param);
  }
  return groups;
});

/** 按画布（和可选搜索词）分组的节点清单；节点库与右键菜单共用同一来源。 */
function groupsForCanvas(
  canvas: WorkbenchCanvasKind,
  query: string,
): Array<{ category: string; items: WorkbenchNodeSpec[] }> {
  const groups: Array<{ category: string; items: WorkbenchNodeSpec[] }> = [];
  for (const type of workbenchNodesOfCanvas(canvas)) {
    const spec = WORKBENCH_NODE_SPECS[type];
    if (query.length > 0 && !spec.label.includes(query) && !spec.category.includes(query)
      && !spec.summary.includes(query)) {
      continue;
    }
    let group = groups.find((item) => item.category === spec.category);
    if (group === undefined) {
      group = { category: spec.category, items: [] };
      groups.push(group);
    }
    group.items.push(spec);
  }
  return groups;
}

const libraryGroups = computed(() => groupsForCanvas(activeCanvas.value, libraryQuery.value.trim()));

/** 菜单分组跟随打开时捕获的画布，不用“当前页”，避免迟开/迟选串图。 */
const menuGroups = computed(() =>
  contextMenu.value === null ? [] : groupsForCanvas(contextMenu.value.canvas, ''),
);

const activeTemplates = computed(() =>
  WORKBENCH_TEMPLATES.filter((template) => template.canvas === activeCanvas.value),
);

const connectPortOptions = computed(() => ({
  from: portOptions(activeDraft.value, 'out'),
  to: portOptions(activeDraft.value, 'in'),
}));

const hints = computed(() => {
  void docVersion.value;
  return workbenchHints(editor.document);
});

function consumeHostState(state: WorkbenchHostState | null): void {
  if (disposed) return;
  if (state === null) {
    hostProblem.value = '收到无法识别的工作台状态，已忽略；请重新读取工作台状态。';
    return;
  }
  if (hostState.value !== null && state.revision < hostState.value.revision) return;
  hostState.value = state;
  hostProblem.value = null;
  // 宿主权威状态按修订统一收口：dirty 通常解锁，但未确认的清空例外（保持
  // 锁定等待显式恢复或更新版本裁决）；只有比清空期望版本更新的 clean 才清空。
  editor.confirmFromHostState(state.revision, state.dirty);
  syncEditor();
  // 宿主回到 clean 说明两类草稿已被清空：旧菜单与未完成意图随之失效。
  if (!state.dirty) closeCanvasMenu({ restoreFocus: false });
}

/** 状态查询幂等且可并发；版本单调守卫丢弃过期回包，不做在途互斥。 */
async function refreshState(): Promise<void> {
  if (disposed) return;
  stateInFlight.value += 1;
  try {
    consumeHostState(await dispatchWorkbenchCommand(workbenchStateCommand()));
  } catch {
    if (!disposed) hostProblem.value = '无法读取工作台状态；请稍后重试。';
  } finally {
    if (!disposed) stateInFlight.value = Math.max(0, stateInFlight.value - 1);
  }
}

/**
 * 首次编辑前向宿主确认开始编辑。pending_begin 之外只放行等待中的确认；
 * 确认已经在途时并发编辑复用同一个结果，不重复发起。
 */
function ensureEditing(): Promise<string | null> {
  if (editor.editUnlocked) return Promise.resolve(null);
  if (beginInFlight !== null) return beginInFlight;
  const lock = editor.editLock;
  if (lock === null) return Promise.resolve(null);
  if (lock !== 'pending_begin') return Promise.resolve(workbenchLockProblem(lock));
  const expected = hostState.value;
  if (expected === null) {
    void refreshState();
    return Promise.resolve('工作台状态尚未读取，暂不能开始编辑。');
  }
  editor.markConfirming();
  syncEditor();
  const attempt = (async (): Promise<string | null> => {
    try {
      const state = await dispatchWorkbenchCommand(workbenchBeginEditCommand(expected.revision));
      consumeHostState(state);
      if (!editor.editUnlocked) return '尚未确认可以开始编辑；请重新读取状态。';
      return null;
    } catch {
      if (!disposed) {
        editor.markUnconfirmed();
        syncEditor();
        hostProblem.value = '开始编辑的结果未确认，编辑暂被锁定；正在重新读取工作台状态。';
      }
      await refreshState();
      return '开始编辑的结果未确认，编辑暂被锁定。';
    } finally {
      beginInFlight = null;
    }
  })();
  beginInFlight = attempt;
  return attempt;
}

async function runEdit(command: WorkbenchEditCommand, stillCurrent?: () => boolean): Promise<void> {
  const gateProblem = await ensureEditing();
  if (disposed || (stillCurrent !== undefined && !stillCurrent())) return;
  if (gateProblem !== null) {
    canvasProblem.value = gateProblem;
    inputEpoch.value += 1;
    restoreEpoch.value += 1;
    return;
  }
  const outcome = editor.apply(command);
  if (!outcome.ok) {
    canvasProblem.value = outcome.problem;
    restoreEpoch.value += 1;
  } else {
    canvasProblem.value = null;
    syncEditor();
  }
  inputEpoch.value += 1;
}

async function undo(): Promise<void> {
  const gateProblem = await ensureEditing();
  if (gateProblem !== null) {
    canvasProblem.value = gateProblem;
    restoreEpoch.value += 1;
    return;
  }
  if (!editor.undo(activeCanvas.value)) {
    canvasProblem.value = '当前画布没有可撤销的编辑。';
    return;
  }
  canvasProblem.value = null;
  syncEditor();
}

async function redo(): Promise<void> {
  const gateProblem = await ensureEditing();
  if (gateProblem !== null) {
    canvasProblem.value = gateProblem;
    restoreEpoch.value += 1;
    return;
  }
  if (!editor.redo(activeCanvas.value)) {
    canvasProblem.value = '当前画布没有可重做的编辑。';
    return;
  }
  canvasProblem.value = null;
  syncEditor();
}

/**
 * 清空必须由宿主 discard 成功回执或证明其已完成的新版本权威 clean 状态驱动。
 * 结果未知时不重发 discard、不本地清空：两类草稿保留，编辑保持锁定并记录
 * 期望版本，等对应终态、更新版本裁决或用户显式「继续编辑」。
 */
async function requestDiscard(): Promise<void> {
  if (discardInFlight.value) return;
  const expected = hostState.value;
  if (expected === null) {
    hostProblem.value = '工作台状态尚未读取，暂不能清空。';
    return;
  }
  discardInFlight.value = true;
  editor.markResetting(expected.revision);
  syncEditor();
  const round = opRound;
  try {
    const state = await dispatchWorkbenchCommand(workbenchDiscardCommand(expected.revision));
    if (disposed || round !== opRound) return;
    consumeHostState(state);
    canvasProblem.value = null;
  } catch {
    if (!disposed && round === opRound) {
      editor.markUnconfirmed();
      syncEditor();
      hostProblem.value = '清空结果未确认：两类画布草稿已保留，编辑暂时锁定；可用「继续编辑」保留草稿恢复编辑，或重新读取工作台状态。';
    }
    if (!disposed && round === opRound) await refreshState();
  } finally {
    discardInFlight.value = false;
  }
}

/**
 * 继续编辑是显式恢复动作：把最新已知版本交给宿主复验。宿主在 dirty 下受理
 * 即推进 revision 并保留编辑，使未执行的旧版本 discard 失效；旧 discard 已
 * 先执行时版本被拒绝，改由随后重读的权威状态收口。本函数不重发 discard。
 */
async function requestContinueEditing(): Promise<void> {
  if (continueInFlight.value) return;
  const expected = hostState.value;
  if (expected === null) {
    hostProblem.value = '工作台状态尚未读取，暂不能继续编辑。';
    return;
  }
  continueInFlight.value = true;
  const round = opRound;
  try {
    const state = await dispatchWorkbenchCommand(workbenchContinueEditingCommand(expected.revision));
    if (disposed) return;
    consumeHostState(state);
    if (editor.confirmContinueEditing(state.revision)) {
      opRound += 1;
      syncEditor();
    }
  } catch {
    if (!disposed) {
      if (round === opRound) {
        hostProblem.value = '继续编辑未获受理，正在重新读取工作台状态；以最新状态为准。';
      }
      await refreshState();
    }
  } finally {
    continueInFlight.value = false;
  }
}

function switchCanvas(kind: string): void {
  if (kind !== 'animation' && kind !== 'generation') return;
  if (activeCanvas.value === kind) return;
  // 切图先失效旧菜单与未完成意图，防止向另一张图添加节点。
  closeCanvasMenu({ restoreFocus: false });
  activeCanvas.value = kind;
  connectFrom.value = '';
  connectTo.value = '';
}

function addFromLibrary(nodeType: WorkbenchNodeSpec['type']): void {
  // 留出节点及端口标签的空间，不将新节点叠在已有节点上；布局仍由可撤销命令提交。
  const nodes = activeDraft.value.nodes;
  let slot = 0;
  while (nodes.some((node) => Math.abs(node.x - (80 + (slot % 3) * 300)) < 280
    && Math.abs(node.y - (80 + Math.floor(slot / 3) * 180)) < 150)) slot += 1;
  void runEdit({
    type: 'add_node',
    canvas: activeCanvas.value,
    nodeType,
    x: 80 + (slot % 3) * 300,
    y: 80 + Math.floor(slot / 3) * 180,
  });
}

/** 画布发来的菜单锚点（右键或 Shift+F10）：只接受活动画布，打开即捕获。 */
function onCanvasContext(canvas: WorkbenchCanvasKind, anchor: CanvasMenuAnchor): void {
  if (canvas !== activeCanvas.value) return;
  openCanvasMenu(canvas, anchor);
}

function openCanvasMenu(canvas: WorkbenchCanvasKind, anchor: CanvasMenuAnchor): void {
  menuIntentEpoch += 1;
  menuReturnFocus = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
  menuPosition.value = { left: anchor.screen.x, top: anchor.screen.y };
  contextMenu.value = { canvas, anchor: { screen: { ...anchor.screen }, flow: { ...anchor.flow } } };
}

function closeCanvasMenu(options: { restoreFocus: boolean }): void {
  // 选定菜单项后可能仍在等待首次编辑确认；关闭/切图同样失效这份在途意图。
  menuIntentEpoch += 1;
  if (contextMenu.value === null) return;
  contextMenu.value = null;
  menuSubOpen.value = false;
  if (options.restoreFocus && menuReturnFocus !== null) {
    menuReturnFocus.focus({ preventScroll: true });
  }
}

/** 打开/展开后测量真实尺寸，把菜单钳制在窗口可视范围内（含窗口缩放重算）。 */
async function syncMenuLayout(): Promise<void> {
  await nextTick();
  const root = menuRoot.value;
  const menu = contextMenu.value;
  if (root === null || menu === null || typeof window === 'undefined') return;
  menuPosition.value = clampMenuPosition(
    menu.anchor.screen,
    { width: root.offsetWidth, height: root.offsetHeight },
    { width: window.innerWidth, height: window.innerHeight },
  );
}

watch(contextMenu, (menu) => {
  if (menu === null) return;
  menuSubOpen.value = false;
  void syncMenuLayout().then(() => menuExpandButton.value?.focus({ preventScroll: true }));
});

function toggleMenuSub(open?: boolean): void {
  const next = open ?? !menuSubOpen.value;
  menuSubOpen.value = next;
  void syncMenuLayout().then(() => {
    if (!next) {
      menuExpandButton.value?.focus({ preventScroll: true });
      return;
    }
    menuRoot.value?.querySelector<HTMLButtonElement>('.wb-ctx-sub .wb-ctx-item')
      ?.focus({ preventScroll: true });
  });
}

/** 菜单项间移动焦点；分类标题不可聚焦，在可聚焦按钮之间循环。 */
function focusMenuItem(offset: number): void {
  if (typeof document === 'undefined') return;
  const items = Array.from(menuRoot.value?.querySelectorAll<HTMLButtonElement>('.wb-ctx-item') ?? []);
  if (items.length === 0) return;
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = index < 0 ? 0 : (index + offset + items.length) % items.length;
  items[next]?.focus({ preventScroll: true });
}

function onMenuKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    if (menuSubOpen.value) {
      toggleMenuSub(false);
      void syncMenuLayout().then(() => menuExpandButton.value?.focus({ preventScroll: true }));
    } else {
      closeCanvasMenu({ restoreFocus: true });
    }
    return;
  }
  if ((event.key === 'ArrowRight' || event.key === 'Enter') && !menuSubOpen.value
    && typeof document !== 'undefined' && document.activeElement === menuExpandButton.value) {
    event.preventDefault();
    toggleMenuSub(true);
    return;
  }
  if (event.key === 'ArrowLeft' && menuSubOpen.value) {
    event.preventDefault();
    toggleMenuSub(false);
    return;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    focusMenuItem(event.key === 'ArrowDown' ? 1 : -1);
  }
}

/** 菜单选择：使用打开时捕获的画布与坐标；真正添加仍走 runEdit 的全部规则。 */
function addFromMenu(nodeType: WorkbenchNodeSpec['type']): void {
  const menu = contextMenu.value;
  if (menu === null) return;
  closeCanvasMenu({ restoreFocus: true });
  const epoch = menuIntentEpoch;
  void runEdit({
    type: 'add_node',
    canvas: menu.canvas,
    nodeType,
    x: menu.anchor.flow.x,
    y: menu.anchor.flow.y,
  }, () => epoch === menuIntentEpoch && activeCanvas.value === menu.canvas);
}

function onGlobalPointerDown(event: PointerEvent): void {
  if (contextMenu.value === null) return;
  const root = menuRoot.value;
  if (root !== null && event.target instanceof Node && root.contains(event.target)) return;
  closeCanvasMenu({ restoreFocus: false });
}

function onWindowBlur(): void {
  // 失焦只关闭菜单；焦点归属交还系统，不抢回画布。
  closeCanvasMenu({ restoreFocus: false });
}

function onWindowResize(): void {
  if (contextMenu.value === null) return;
  void syncMenuLayout();
}

function insertTemplate(template: WorkbenchTemplateSpec): void {
  void runEdit({ type: 'insert_template', canvas: activeCanvas.value, template: template.id });
}

function copySelection(): void {
  const sel = selection[activeCanvas.value];
  void runEdit({
    type: 'duplicate_nodes',
    canvas: activeCanvas.value,
    nodeIds: sel.nodeId === null ? [] : [sel.nodeId],
  });
}

function deleteSelectionAction(): void {
  const sel = selection[activeCanvas.value];
  void runEdit({
    type: 'delete_selection',
    canvas: activeCanvas.value,
    nodeIds: sel.nodeId === null ? [] : [sel.nodeId],
    edgeIds: sel.edgeId === null ? [] : [sel.edgeId],
  });
}

function clearActiveCanvas(): void {
  void runEdit({ type: 'clear_canvas', canvas: activeCanvas.value });
}

function fitActive(): void {
  const target = activeCanvas.value === 'animation' ? animationCanvasRef.value : generationCanvasRef.value;
  target?.fit();
}

/** 事件一律携带来源画布；不异步改读“当前页”。 */
function onSelectNode(canvas: WorkbenchCanvasKind, nodeId: string | null): void {
  const sel = selection[canvas];
  sel.nodeId = nodeId;
  if (nodeId !== null) sel.edgeId = null;
}

function onSelectEdge(canvas: WorkbenchCanvasKind, edgeId: string | null): void {
  const sel = selection[canvas];
  sel.edgeId = edgeId;
  if (edgeId !== null) sel.nodeId = null;
}

function onMoveNode(canvas: WorkbenchCanvasKind, nodeId: string, x: number, y: number): void {
  void runEdit({ type: 'move_node', canvas, nodeId, x, y });
}

/** 拖放连线默认条件与起点片段的播放方式匹配；之后可在属性面板修改。 */
function defaultLinkCondition(canvas: WorkbenchCanvasKind, fromNodeId: string, fromPortId: string): WorkbenchEdgeCondition | null {
  const from = editor.nodeAt(canvas, fromNodeId);
  if (from === null) return null;
  const port = WORKBENCH_NODE_SPECS[from.type].ports.find((item) => item.id === fromPortId);
  if (port === undefined || port.kind !== 'flow') return null;
  return from.params['playMode'] === '循环' ? { kind: 'loop_boundary' } : { kind: 'completed' };
}

function onCanvasConnect(canvas: WorkbenchCanvasKind, link: {
  fromNodeId: string;
  fromPortId: string;
  toNodeId: string;
  toPortId: string;
}): void {
  void runEdit({
    type: 'connect',
    canvas,
    ...link,
    condition: defaultLinkCondition(canvas, link.fromNodeId, link.fromPortId),
    priority: 0,
  });
}

function onCanvasConnectRejected(canvas: WorkbenchCanvasKind): void {
  void canvas;
  canvasProblem.value = '无法识别的连线端点；请从输出端口拖到另一个节点的输入端口。';
  restoreEpoch.value += 1;
}

function submitConnect(): void {
  const [fromNodeId, fromPortId] = connectFrom.value.split('|');
  const [toNodeId, toPortId] = connectTo.value.split('|');
  if (fromNodeId === undefined || fromPortId === undefined || toNodeId === undefined || toPortId === undefined
    || fromNodeId.length === 0 || toNodeId.length === 0) {
    canvasProblem.value = '请先选择起点与终点端口，再执行连接。';
    return;
  }
  void runEdit({
    type: 'connect',
    canvas: activeCanvas.value,
    fromNodeId,
    fromPortId,
    toNodeId,
    toPortId,
    condition: defaultLinkCondition(activeCanvas.value, fromNodeId, fromPortId),
    priority: 0,
  });
  connectFrom.value = '';
  connectTo.value = '';
}

function paramText(spec: WorkbenchParamSpec): string {
  const node = selectedNode.value;
  if (node === null) return '';
  const value = node.params[spec.key];
  return typeof value === 'string' ? value : '';
}

function paramNumber(spec: WorkbenchParamSpec): number {
  const node = selectedNode.value;
  if (node === null) return spec.min ?? 0;
  const value = node.params[spec.key];
  return typeof value === 'number' ? value : spec.default as number;
}

function paramBool(spec: WorkbenchParamSpec): boolean {
  const node = selectedNode.value;
  if (node === null) return false;
  const value = node.params[spec.key];
  return typeof value === 'boolean' ? value : false;
}

function commitText(spec: WorkbenchParamSpec, event: Event): void {
  const node = selectedNode.value;
  if (node === null) return;
  void runEdit({
    type: 'set_param',
    canvas: activeCanvas.value,
    nodeId: node.id,
    paramKey: spec.key,
    value: (event.target as HTMLInputElement).value,
  });
}

function parseIntegerInput(raw: string): number | null {
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function commitNumber(spec: WorkbenchParamSpec, event: Event): void {
  const node = selectedNode.value;
  if (node === null) return;
  const parsed = parseIntegerInput((event.target as HTMLInputElement).value);
  if (parsed === null) {
    canvasProblem.value = `「${spec.label}」必须是整数。`;
    inputEpoch.value += 1;
    return;
  }
  void runEdit({
    type: 'set_param',
    canvas: activeCanvas.value,
    nodeId: node.id,
    paramKey: spec.key,
    value: parsed,
  });
}

function commitBool(spec: WorkbenchParamSpec, event: Event): void {
  const node = selectedNode.value;
  if (node === null) return;
  void runEdit({
    type: 'set_param',
    canvas: activeCanvas.value,
    nodeId: node.id,
    paramKey: spec.key,
    value: (event.target as HTMLInputElement).checked,
  });
}

function commitSelect(spec: WorkbenchParamSpec, event: Event): void {
  const node = selectedNode.value;
  if (node === null) return;
  void runEdit({
    type: 'set_param',
    canvas: activeCanvas.value,
    nodeId: node.id,
    paramKey: spec.key,
    value: (event.target as HTMLSelectElement).value,
  });
}

function conditionOptions(): Array<{ value: WorkbenchEdgeConditionKind; label: string }> {
  return (Object.keys(WORKBENCH_CONDITION_LABELS) as WorkbenchEdgeConditionKind[]).map((kind) => ({
    value: kind,
    label: WORKBENCH_CONDITION_LABELS[kind],
  }));
}

/**
 * 条件表单草稿：绑定具体画布与连线；条件类型、名称与比较值在此暂存并明确
 * 显示“未提交”，经一次完整 set_edge_draft 命令提交。切换类型不再立即提交
 * 空名，名称输入不依赖提交成功。选择切换、撤销/重做、删除、清空或任何命令
 * 改变该边提交态时，表单按已提交状态重建，未提交草稿随之丢弃，不串用。
 */
interface ConditionFormState {
  canvas: WorkbenchCanvasKind;
  edgeId: string;
  baseCondition: WorkbenchEdgeCondition | null;
  basePriority: number;
  kind: WorkbenchEdgeConditionKind;
  name: string;
  value: boolean;
  priority: number;
}

const conditionForm = ref<ConditionFormState | null>(null);

function syncConditionForm(): void {
  const canvas = activeCanvas.value;
  const sel = selection[canvas];
  const form = conditionForm.value;
  const info = sel.edgeId === null ? null : edgeSelectionInfo(canvas, sel.edgeId);
  if (info === null || !info.flow) {
    conditionForm.value = null;
    return;
  }
  if (form !== null && form.canvas === canvas && form.edgeId === info.id
    && form.basePriority === info.priority
    && workbenchSameCondition(form.baseCondition, info.condition)) {
    return;
  }
  const condition = info.condition;
  conditionForm.value = {
    canvas,
    edgeId: info.id,
    baseCondition: condition === null ? null : { ...condition },
    basePriority: info.priority,
    kind: condition === null ? 'completed' : condition.kind,
    name: condition !== null && (condition.kind === 'boolean_param' || condition.kind === 'named_trigger')
      ? condition.name
      : '',
    value: condition?.kind === 'boolean_param' ? condition.value : true,
    priority: info.priority,
  };
}

watch(
  () => [activeCanvas.value, selection[activeCanvas.value].edgeId, docVersion.value, lockVersion.value],
  () => syncConditionForm(),
);

function conditionFromForm(form: ConditionFormState): WorkbenchEdgeCondition {
  switch (form.kind) {
    case 'completed':
      return { kind: 'completed' };
    case 'loop_boundary':
      return { kind: 'loop_boundary' };
    case 'boolean_param':
      return { kind: 'boolean_param', name: form.name, value: form.value };
    case 'named_trigger':
      return { kind: 'named_trigger', name: form.name };
  }
}

const conditionFormUncommitted = computed(() => {
  const form = conditionForm.value;
  if (form === null) return false;
  return form.priority !== form.basePriority
    || !workbenchSameCondition(conditionFromForm(form), form.baseCondition);
});

function setConditionFormKind(kind: WorkbenchEdgeConditionKind): void {
  const form = conditionForm.value;
  if (form === null) return;
  form.kind = kind;
}

function setConditionFormName(name: string): void {
  const form = conditionForm.value;
  if (form === null) return;
  form.name = name;
}

function setConditionFormValue(value: boolean): void {
  const form = conditionForm.value;
  if (form === null) return;
  form.value = value;
}

function setConditionFormPriority(priority: number): void {
  const form = conditionForm.value;
  if (form === null) return;
  form.priority = priority;
}

function onConditionKindEvent(event: Event): void {
  setConditionFormKind((event.target as HTMLSelectElement).value as WorkbenchEdgeConditionKind);
}

function onConditionNameEvent(event: Event): void {
  setConditionFormName((event.target as HTMLInputElement).value);
}

function onConditionValueEvent(event: Event): void {
  setConditionFormValue((event.target as HTMLInputElement).checked);
}

function onConditionPriorityEvent(event: Event): void {
  const parsed = parseIntegerInput((event.target as HTMLInputElement).value);
  if (parsed === null) {
    canvasProblem.value = '条件优先级必须是整数。';
    inputEpoch.value += 1;
    return;
  }
  setConditionFormPriority(parsed);
}

/** 一次完整提交：类型+名称+比较值+优先级组成单条 set_edge_draft 命令。 */
function submitConditionForm(): void {
  const form = conditionForm.value;
  if (form === null) return;
  if (form.canvas !== activeCanvas.value || selection[form.canvas].edgeId !== form.edgeId) {
    conditionForm.value = null;
    canvasProblem.value = '条件草稿对应的连线已不再被选中，未提交；请重新选择连线后编辑。';
    return;
  }
  void runEdit({
    type: 'set_edge_draft',
    canvas: form.canvas,
    edgeId: form.edgeId,
    condition: conditionFromForm(form),
    priority: form.priority,
  });
}

function commitAction(patch: WorkbenchActionPatch): void {
  void runEdit({ type: 'set_action_config', canvas: 'animation', patch });
}

function commitActionName(event: Event): void {
  commitAction({ name: (event.target as HTMLInputElement).value });
}

function commitActionPriority(event: Event): void {
  const parsed = parseIntegerInput((event.target as HTMLInputElement).value);
  if (parsed === null) {
    canvasProblem.value = '动作优先级必须是整数。';
    inputEpoch.value += 1;
    return;
  }
  commitAction({ priority: parsed });
}

function commitActionPreempt(event: Event): void {
  const value = (event.target as HTMLSelectElement).value as WorkbenchPreemptStrategy;
  commitAction({ preemptStrategy: value });
}

function commitActionEntry(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  commitAction({ entryNodeId: value === '' ? null : value });
}

function commitActionFinalEntry(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  commitAction({ finalEntryNodeId: value === '' ? null : value });
}

function conditionSummary(condition: WorkbenchEdgeCondition | null, priority: number): string {
  if (condition === null) return '数据连线（无条件）';
  const label = WORKBENCH_CONDITION_LABELS[condition.kind];
  if (condition.kind === 'boolean_param') {
    return `${label}：${condition.name}=${condition.value ? 'true' : 'false'} · 优先级 ${priority}`;
  }
  if (condition.kind === 'named_trigger') {
    return `${label}：${condition.name} · 优先级 ${priority}`;
  }
  return `${label} · 优先级 ${priority}`;
}

onMounted(async () => {
  if (typeof window !== 'undefined') {
    if (window.matchMedia('(max-width: 1080px)').matches) {
      propertiesOpen.value = false;
    }
    window.addEventListener('pointerdown', onGlobalPointerDown, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('resize', onWindowResize);
  }
  // 旧工作台只读跟随主窗主题；监听失败时补拉仍可纠正一次，均不写回主窗。
  try {
    unlisteners.push(
      await listenThemeEvents(themeReceiver.onEvent),
    );
  } catch {
    // 主题是呈现增强：订阅失败不影响编辑与状态读取。
  }
  if (!disposed) await themeReceiver.pull();
  try {
    unlisteners.push(await listenWorkbenchEvents((state) => consumeHostState(state)));
  } catch {
    if (!disposed) hostProblem.value = '无法监听工作台状态事件；请从桌面重新打开创作工作台。';
  }
  await refreshState();
});

onBeforeUnmount(() => {
  disposed = true;
  themeReceiver.close();
  if (typeof window !== 'undefined') {
    window.removeEventListener('pointerdown', onGlobalPointerDown, true);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('resize', onWindowResize);
  }
  closeCanvasMenu({ restoreFocus: false });
  void releaseListeners(unlisteners);
});
</script>

<template>
  <div
    class="wb-root themed"
    :style="themeVars"
    :class="{
      'wb-library-closed': !libraryOpen,
      'wb-properties-closed': !propertiesOpen,
    }"
  >
    <header class="wb-header">
      <div class="wb-heading">
        <h1>创作工作台</h1>
        <p>{{ hostStatusText }}</p>
        <details class="wb-details">
          <summary>详情</summary>
          <span>{{ hostDetailsText }}</span>
        </details>
      </div>
      <div class="wb-tabs" role="tablist" aria-label="画布类型">
        <button
          v-for="(label, kind) in WORKBENCH_CANVAS_LABELS"
          :key="kind"
          type="button"
          role="tab"
          :aria-selected="activeCanvas === kind"
          class="wb-tab"
          :class="{ 'wb-tab-active': activeCanvas === kind }"
          @click="switchCanvas(kind)"
        >
          {{ label }}
          <span class="wb-tab-count">{{ kind === 'animation' ? animationDraft.nodes.length : generationDraft.nodes.length }}</span>
        </button>
      </div>
      <div class="wb-header-actions">
        <button
          type="button"
          class="wb-tool"
          :aria-pressed="libraryOpen"
          @click="libraryOpen = !libraryOpen"
        >
          节点库
        </button>
        <button
          type="button"
          class="wb-tool"
          :aria-pressed="propertiesOpen"
          @click="propertiesOpen = !propertiesOpen"
        >
          属性
        </button>
      </div>
    </header>

    <p v-if="exitBlocked" class="wb-banner wb-banner-exit" role="alert">
      工作台有未清空的编辑，应用退出已被暂缓；编辑只在本次运行保留。
      <button type="button" class="wb-tool" :disabled="continueInFlight" @click="requestContinueEditing">
        继续编辑
      </button>
      <button type="button" class="wb-tool" :disabled="discardInFlight" @click="requestDiscard">
        清空本次编辑
      </button>
    </p>
    <p v-else-if="dirty" class="wb-banner" role="status">
      编辑只在本次运行保留；退出应用前需要显式清空，关闭工作台不会丢失本次界面编辑。
    </p>
    <p v-if="hostProblem" class="wb-banner wb-banner-danger" role="alert">
      {{ hostProblem }}
      <button type="button" class="wb-tool" :disabled="stateInFlight > 0" @click="refreshState">
        重新读取状态
      </button>
    </p>
    <p v-if="showContinueRecovery" class="wb-banner wb-banner-exit" role="alert">
      上一次清空的结果未确认：两类画布草稿已保留，编辑暂时锁定。继续编辑将确认保留草稿。
      <button type="button" class="wb-tool" :disabled="continueInFlight" @click="requestContinueEditing">
        继续编辑
      </button>
    </p>

    <div class="wb-body">
      <aside v-show="libraryOpen" class="wb-library" aria-label="节点库">
        <label class="wb-search">
          搜索节点
          <input class="input" v-model="libraryQuery" type="search" placeholder="名称 / 分类" />
        </label>
        <div v-if="activeTemplates.length > 0" class="wb-library-group">
          <h3>模板（示例）</h3>
          <button
            v-for="template in activeTemplates"
            :key="template.id"
            type="button"
            class="wb-library-item wb-template"
            :title="template.summary"
            @click="insertTemplate(template)"
          >
            <strong>{{ template.label }}</strong>
            <small>点击插入示例草稿，不代表已加载素材</small>
          </button>
        </div>
        <div v-for="group in libraryGroups" :key="group.category" class="wb-library-group">
          <h3>{{ group.category }}</h3>
          <button
            v-for="item in group.items"
            :key="item.type"
            type="button"
            class="wb-library-item"
            :title="item.summary"
            @click="addFromLibrary(item.type)"
          >
            <strong>{{ item.label }}</strong>
            <small>添加到{{ WORKBENCH_CANVAS_LABELS[activeCanvas] }}</small>
          </button>
        </div>
        <p v-if="libraryGroups.length === 0 && activeTemplates.length === 0" class="wb-muted">
          没有匹配的节点。
        </p>
      </aside>

      <main class="wb-stage">
        <div class="wb-stage-toolbar" role="toolbar" aria-label="画布操作">
          <button type="button" class="wb-tool" :disabled="!canUndo" @click="undo">撤销</button>
          <button type="button" class="wb-tool" :disabled="!canRedo" @click="redo">重做</button>
          <button
            type="button"
            class="wb-tool"
            :disabled="selectedNode === null"
            @click="copySelection"
          >
            复制
          </button>
          <button
            type="button"
            class="wb-tool"
            :disabled="selectedNode === null && selectedEdgeInfo === null"
            @click="deleteSelectionAction"
          >
            删除
          </button>
          <button type="button" class="wb-tool" @click="fitActive">适应画布</button>
          <button type="button" class="wb-tool" @click="clearActiveCanvas">清空当前画布（可撤销）</button>
          <span v-if="editLock !== null" class="wb-lock-note">{{ workbenchLockProblem(editLock) }}</span>
        </div>
        <div class="wb-stage-flow">
          <WorkbenchCanvas
            ref="animationCanvasRef"
            canvas="animation"
            :active="activeCanvas === 'animation'"
            :draft="animationDraft"
            :version="docVersion"
            :restore-epoch="restoreEpoch"
            :selected-node-id="selection.animation.nodeId"
            :selected-edge-id="selection.animation.edgeId"
            @select-node="onSelectNode"
            @select-edge="onSelectEdge"
            @move-node="onMoveNode"
            @connect="onCanvasConnect"
            @connect-rejected="onCanvasConnectRejected"
            @canvas-context="onCanvasContext"
          />
          <WorkbenchCanvas
            ref="generationCanvasRef"
            canvas="generation"
            :active="activeCanvas === 'generation'"
            :draft="generationDraft"
            :version="docVersion"
            :restore-epoch="restoreEpoch"
            :selected-node-id="selection.generation.nodeId"
            :selected-edge-id="selection.generation.edgeId"
            @select-node="onSelectNode"
            @select-edge="onSelectEdge"
            @move-node="onMoveNode"
            @connect="onCanvasConnect"
            @connect-rejected="onCanvasConnectRejected"
            @canvas-context="onCanvasContext"
          />
        </div>
      </main>

      <aside v-show="propertiesOpen" class="wb-properties" aria-label="属性">
        <div v-if="selectedNode !== null && selectedSpec !== null" class="wb-prop">
          <h2>{{ selectedSpec.label }}</h2>
          <p class="wb-muted">{{ selectedSpec.summary }}</p>
          <div v-for="group in selectedParamGroups" :key="group.label" class="wb-param-group">
            <h3>{{ group.label }}</h3>
            <label v-for="spec in group.params" :key="spec.key" class="wb-param">
              <template v-if="spec.pending !== undefined">
                <span class="wb-param-pending">{{ spec.label }}：{{ spec.pending }}</span>
              </template>
              <template v-else-if="spec.kind === 'text'">
                {{ spec.label }}
                <input
                  class="input"
                  :key="`${spec.key}:${inputEpoch}`"
                  type="text"
                  :value="paramText(spec)"
                  :maxlength="spec.maxLength ?? 80"
                  @change="commitText(spec, $event)"
                />
              </template>
              <template v-else-if="spec.kind === 'number'">
                {{ spec.label }}
                <input
                  class="input"
                  :key="`${spec.key}:${inputEpoch}`"
                  type="number"
                  :value="paramNumber(spec)"
                  :min="spec.min"
                  :max="spec.max"
                  :step="spec.step ?? 1"
                  @change="commitNumber(spec, $event)"
                />
              </template>
              <template v-else-if="spec.kind === 'boolean'">
                <span class="wb-check">
                  <input
                    class="input"
                    type="checkbox"
                    :checked="paramBool(spec)"
                    @change="commitBool(spec, $event)"
                  />
                  {{ spec.label }}
                </span>
              </template>
              <template v-else>
                {{ spec.label }}
                <select class="input" :value="paramText(spec)" @change="commitSelect(spec, $event)">
                  <option v-for="option in spec.options" :key="option" :value="option">
                    {{ option }}
                  </option>
                </select>
              </template>
              <small v-if="spec.hint !== undefined" class="wb-hint">{{ spec.hint }}</small>
            </label>
          </div>
        </div>
        <div v-else-if="selectedEdgeInfo !== null" class="wb-prop">
          <h2>连线</h2>
          <p>
            {{ selectedEdgeInfo.from }} → {{ selectedEdgeInfo.to }}
          </p>
          <template v-if="selectedEdgeInfo.flow && conditionForm !== null">
            <div class="wb-param-group">
              <h3>转换条件（草稿；完整校验待接入）</h3>
              <p class="wb-muted wb-edge-committed">
                已提交：{{ conditionSummary(selectedEdgeInfo.condition, selectedEdgeInfo.priority) }}
              </p>
              <p v-if="conditionFormUncommitted" class="wb-edge-draft-note" role="status">
                条件草稿尚未提交：类型、名称与比较值需一次完整提交，切换选择或撤销将丢弃未提交内容。
              </p>
              <label class="wb-param">
                条件
                <select class="input" :value="conditionForm.kind" @change="onConditionKindEvent">
                  <option v-for="option in conditionOptions()" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>
              </label>
              <label
                v-if="conditionForm.kind === 'boolean_param'
                  || conditionForm.kind === 'named_trigger'"
                class="wb-param"
              >
                {{ conditionForm.kind === 'boolean_param' ? '参数名' : '触发名' }}
                <input
                  class="input"
                  type="text"
                  :value="conditionForm.name"
                  maxlength="128"
                  @input="onConditionNameEvent"
                />
              </label>
              <label v-if="conditionForm.kind === 'boolean_param'" class="wb-param">
                <span class="wb-check">
                  <input
                    class="input"
                    type="checkbox"
                    :checked="conditionForm.value"
                    @change="onConditionValueEvent"
                  />
                  比较值为 true
                </span>
              </label>
              <label class="wb-param">
                优先级（相同时按先后顺序取胜者）
                <input
                  class="input"
                  :key="`condition-priority:${inputEpoch}`"
                  type="number"
                  :value="conditionForm.priority"
                  min="0"
                  max="999"
                  step="1"
                  @change="onConditionPriorityEvent"
                />
              </label>
              <button type="button" class="wb-tool" @click="submitConditionForm">应用条件</button>
              <small class="wb-hint">「片段完成」只能从单次片段发出；「循环边界」只能从循环片段发出。</small>
            </div>
          </template>
          <p v-else class="wb-muted">{{ conditionSummary(selectedEdgeInfo.condition, selectedEdgeInfo.priority) }}</p>
          <button type="button" class="wb-tool" @click="deleteSelectionAction">删除这条连线</button>
        </div>
        <div v-else class="wb-prop">
          <div v-if="activeCanvas === 'animation'" class="wb-param-group wb-action-config">
            <h3>动作配置</h3>
            <label class="wb-param">
              动作名称
              <input
                class="input"
                :key="`action-name:${inputEpoch}`"
                type="text"
                :value="actionConfig.name"
                maxlength="80"
                @change="commitActionName($event)"
              />
            </label>
            <label class="wb-param">
              动作优先级
              <input
                class="input"
                :key="`action-priority:${inputEpoch}`"
                type="number"
                :value="actionConfig.priority"
                min="0"
                max="999"
                step="1"
                @change="commitActionPriority($event)"
              />
            </label>
            <label class="wb-param">
              抢占策略
              <select
                class="input"
                :key="`action-preempt:${inputEpoch}`"
                :value="actionConfig.preemptStrategy"
                @change="commitActionPreempt($event)"
              >
                <option v-for="(label, value) in WORKBENCH_PREEMPT_LABELS" :key="value" :value="value">
                  {{ label }}
                </option>
              </select>
            </label>
            <label class="wb-param">
              动作入口
              <select
                class="input"
                :key="`action-entry:${inputEpoch}`"
                :value="actionConfig.entryNodeId ?? ''"
                @change="commitActionEntry($event)"
              >
                <option value="">未设置</option>
                <option v-for="option in actionNodeOptions" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </label>
            <label class="wb-param">
              收尾入口（可选）
              <select
                class="input"
                :key="`action-final:${inputEpoch}`"
                :value="actionConfig.finalEntryNodeId ?? ''"
                @change="commitActionFinalEntry($event)"
              >
                <option value="">未设置</option>
                <option v-for="option in actionNodeOptions" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </label>
            <small class="wb-hint">优先级与抢占策略属于整个动作，不属于单个片段。</small>
          </div>
          <h2>属性</h2>
          <p class="wb-muted">
            在画布中选择节点或连线查看参数；或用下方表单完成键盘替代连线。参数只保存在本次运行的草稿中。
          </p>
        </div>

        <section class="wb-connect" aria-label="键盘替代连线">
          <h3>连线（键盘替代）</h3>
          <label>
            起点（输出端口）
            <select class="input" v-model="connectFrom">
              <option value="">请选择</option>
              <option v-for="option in connectPortOptions.from" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </label>
          <label>
            终点（输入端口）
            <select class="input" v-model="connectTo">
              <option value="">请选择</option>
              <option v-for="option in connectPortOptions.to" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </label>
          <button type="button" class="wb-tool" @click="submitConnect">连接</button>
          <p class="wb-muted">数据输入端口只接受一条连线；动画时序允许多条候选转换与循环。两类画布之间不能连线。</p>
        </section>
      </aside>
    </div>

    <footer class="wb-bottom">
      <section class="wb-problems" aria-label="预览与问题">
        <h2>预览与问题</h2>
        <p class="wb-muted">真实预览待接入；此处只显示草稿提醒与被拒绝的编辑。</p>
        <p v-if="canvasProblem" class="wb-problem" role="alert">{{ canvasProblem }}</p>
        <ul v-if="hints.length > 0" class="wb-hints">
          <li v-for="hint in hints" :key="hint">{{ hint }}</li>
        </ul>
      </section>
      <section class="wb-pending" aria-label="待接入能力">
        <h2>待接入能力</h2>
        <ul>
          <li v-for="capability in WORKBENCH_PENDING_CAPABILITIES" :key="capability.key">
            <span>{{ capability.label }}</span>
            <button type="button" class="wb-tool" disabled :title="capability.reason">待接入</button>
            <small>{{ capability.reason }}</small>
          </li>
        </ul>
      </section>
    </footer>

    <div
      v-if="contextMenu !== null"
      ref="menuRoot"
      class="wb-ctx"
      :style="{ left: `${menuPosition.left}px`, top: `${menuPosition.top}px` }"
      role="menu"
      :aria-label="`${WORKBENCH_CANVAS_LABELS[contextMenu.canvas]}画布菜单`"
      @keydown="onMenuKeydown"
      @contextmenu.prevent
    >
      <div class="wb-ctx-col">
        <button
          ref="menuExpandButton"
          type="button"
          class="wb-ctx-item"
          role="menuitem"
          aria-haspopup="true"
          :aria-expanded="menuSubOpen"
          @click="toggleMenuSub()"
        >
          添加节点
          <span class="wb-ctx-arrow" aria-hidden="true">{{ menuSubOpen ? '◂' : '▸' }}</span>
        </button>
      </div>
      <div
        v-if="menuSubOpen"
        class="wb-ctx-col wb-ctx-sub"
        role="menu"
        :aria-label="`可添加到${WORKBENCH_CANVAS_LABELS[contextMenu.canvas]}的节点`"
      >
        <template v-for="group in menuGroups" :key="group.category">
          <div class="wb-ctx-group">{{ group.category }}</div>
          <button
            v-for="item in group.items"
            :key="item.type"
            type="button"
            class="wb-ctx-item wb-ctx-node"
            role="menuitem"
            :title="item.summary"
            @click="addFromMenu(item.type)"
          >
            {{ item.label }}
          </button>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wb-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--paper);
  color: var(--ink);
}

.wb-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 10px 16px 8px;
  border-bottom: 1px solid var(--line);
  background: var(--paper-raised);
}

.wb-heading h1 {
  margin: 0;
  font-size: 17px;
}

.wb-heading p {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
}

.wb-details {
  margin-top: 2px;
  font-size: 11px;
  color: var(--muted);
}

.wb-details summary {
  cursor: pointer;
}

.wb-tabs {
  display: flex;
  gap: 6px;
  margin-left: auto;
}

.wb-tab {
  padding: 6px 14px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink);
}

.wb-tab-active {
  color: var(--paper);
  background: var(--moss);
  border-color: var(--moss);
}

.wb-tab-count {
  margin-left: 6px;
  font-size: 11px;
  opacity: 0.8;
}

.wb-header-actions {
  display: flex;
  gap: 6px;
}

.wb-tool {
  padding: 5px 12px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--surface);
  color: var(--ink);
  font-size: 13px;
}

.wb-tool:hover:not(:disabled) {
  border-color: var(--moss);
}

.wb-tool:disabled {
  cursor: not-allowed;
  color: var(--muted);
  background: var(--paper);
}

.wb-banner {
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 8px 16px;
  font-size: 13px;
  background: var(--moss-soft);
  border-bottom: 1px solid var(--line);
}

.wb-banner-exit {
  background: var(--warn-soft);
}

.wb-banner-danger {
  background: var(--danger-soft);
}

.wb-body {
  flex: 1;
  display: grid;
  grid-template-columns: 236px minmax(0, 1fr) 316px;
  min-height: 0;
}

.wb-library-closed .wb-body {
  grid-template-columns: minmax(0, 1fr) 316px;
}

.wb-properties-closed .wb-body {
  grid-template-columns: 236px minmax(0, 1fr);
}

.wb-library-closed.wb-properties-closed .wb-body {
  grid-template-columns: minmax(0, 1fr);
}

.wb-library,
.wb-properties {
  min-height: 0;
  overflow: auto;
  padding: 12px;
  background: var(--sidebar);
}

.wb-properties {
  border-left: 1px solid var(--line);
}

.wb-search {
  display: grid;
  gap: 4px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--muted);
}

.wb-search input {
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink);
}

.wb-library-group {
  margin-bottom: 12px;
}

.wb-library-group h3 {
  margin: 0 0 6px;
  font-size: 12px;
  color: var(--muted);
}

.wb-library-item {
  display: grid;
  gap: 2px;
  width: 100%;
  margin-bottom: 6px;
  padding: 7px 10px;
  text-align: left;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 10px;
  color: var(--ink);
}

.wb-library-item:hover {
  border-color: var(--moss);
}

.wb-library-item small {
  color: var(--muted);
  font-size: 11px;
}

.wb-template {
  border-color: var(--moss-soft);
  background: var(--moss-soft);
}

.wb-stage {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
}

.wb-stage-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--paper-raised);
}

.wb-lock-note {
  margin-left: auto;
  color: var(--muted);
  font-size: 12px;
}

.wb-stage-flow {
  position: relative;
  min-height: 0;
}

.wb-properties h2 {
  margin: 0 0 4px;
  font-size: 15px;
}

.wb-prop {
  margin-bottom: 14px;
}

.wb-param-group {
  margin-top: 10px;
  padding-top: 6px;
  border-top: 1px dashed var(--line);
}

.wb-action-config {
  margin-bottom: 10px;
}

.wb-param-group h3 {
  margin: 0 0 6px;
  font-size: 12px;
  color: var(--muted);
}

.wb-param {
  display: grid;
  gap: 3px;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--ink);
}

.wb-param input[type='text'],
.wb-param input[type='number'],
.wb-param select {
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink);
}

.wb-check {
  display: flex;
  align-items: center;
  gap: 6px;
}

.wb-param-pending {
  color: var(--muted);
}

.wb-hint {
  color: var(--muted);
  font-size: 11px;
}

.wb-edge-committed {
  margin: 0 0 6px;
}

.wb-edge-draft-note {
  margin: 0 0 8px;
  padding: 6px 8px;
  font-size: 12px;
  color: var(--warn);
  background: var(--warn-soft);
  border: 1px solid var(--line);
  border-radius: 8px;
}

.wb-muted {
  color: var(--muted);
  font-size: 12px;
}

.wb-connect {
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

.wb-connect h3 {
  margin: 0 0 6px;
  font-size: 13px;
}

.wb-connect label {
  display: grid;
  gap: 3px;
  margin-bottom: 6px;
  font-size: 12px;
  color: var(--muted);
}

.wb-connect select {
  padding: 5px 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--ink);
}

.wb-bottom {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
  max-height: 148px;
  overflow: auto;
  padding: 10px 16px;
  border-top: 1px solid var(--line);
  background: var(--paper-raised);
}

.wb-bottom h2 {
  margin: 0 0 4px;
  font-size: 13px;
}

.wb-bottom ul {
  margin: 4px 0 0;
  padding-left: 18px;
  font-size: 12px;
  color: var(--ink);
}

.wb-bottom small {
  display: block;
  color: var(--muted);
}

.wb-problem {
  margin: 4px 0 0;
  color: var(--danger);
  font-size: 12px;
}

@media (max-width: 1080px) {
  .wb-body {
    grid-template-columns: 200px minmax(0, 1fr) 264px;
  }

  .wb-library-closed .wb-body {
    grid-template-columns: minmax(0, 1fr) 264px;
  }

  .wb-properties-closed .wb-body {
    grid-template-columns: 200px minmax(0, 1fr);
  }
}

.wb-ctx {
  position: fixed;
  z-index: 60;
  display: flex;
  align-items: flex-start;
  min-width: 136px;
  max-height: calc(100vh - 16px);
  padding: 4px;
  background: var(--paper-raised);
  border: 1px solid var(--line);
  border-radius: 10px;
  box-shadow: 0 10px 28px rgba(38, 47, 43, 0.18);
}

.wb-ctx-col {
  display: flex;
  flex-direction: column;
  min-width: 124px;
}

.wb-ctx-sub {
  max-height: calc(100vh - 32px);
  overflow: auto;
  margin-left: 4px;
  padding-left: 4px;
  border-left: 1px solid var(--line);
}

.wb-ctx-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  margin: 0;
  padding: 7px 10px;
  text-align: left;
  background: transparent;
  border: 0;
  border-radius: 7px;
  color: var(--ink);
  font-size: 13px;
}

.wb-ctx-item:hover,
.wb-ctx-item:focus-visible {
  background: var(--moss-soft);
  outline: none;
}

.wb-ctx-node {
  justify-content: flex-start;
}

.wb-ctx-group {
  padding: 6px 10px 2px;
  font-size: 11px;
  color: var(--muted);
}

.wb-ctx-arrow {
  color: var(--muted);
  font-size: 11px;
}
</style>
