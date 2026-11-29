<script setup lang="ts">
/**
 * 单个画布的 Vue Flow 呈现：只把草稿映射成画布元素，并把拖动结束、连线、
 * 选择等手势交回父视图转换为编辑命令。两个画布常驻挂载以保留各自视口；
 * 非活动画布用 inert + 可见性隐藏，不产生交互。
 *
 * 显式受控：`apply-default=false` 关闭画布库对变化的自动应用；每个画布绑定
 * 固定且互不相同的 store id，节点/连线一律由草稿快照重建。命令被拒绝时父视图
 * 推进 restoreEpoch，画布按原草稿重建立即复原。事件一律携带本画布类型，
 * 父视图不允许异步改读“当前页”。
 *
 * 不启用 `fit-view-on-init`：空画布上初始适应本就是空操作，而它的遗留副作用
 * 会在首个节点挂载时突然再适应一次，把右键菜单按触发点添加的节点弹离落点；
 * 需要适应时由顶栏「适应画布」显式触发。右键/Shift+F10 打开菜单时用所属
 * Vue Flow 实例的 screenToFlowCoordinate 把触发点换算成画布坐标。
 */
import { computed, ref, watch } from 'vue';
import { VueFlow, useVueFlow, Handle, Position, type Connection, type NodeChange } from '@vue-flow/core';
import { Background } from '@vue-flow/background';
import {
  committedNodeMoves,
  connectionToLink,
  toFlowEdges,
  toFlowNodes,
  type WorkbenchLink,
  type WorkbenchNodeMove,
} from './flowAdapter';
import { type CanvasMenuAnchor, type MenuPoint } from './menuPosition';
import type { WorkbenchCanvasKind, WorkbenchCanvasSnapshot } from '../../core/workbench';

const props = defineProps<{
  canvas: WorkbenchCanvasKind;
  active: boolean;
  draft: WorkbenchCanvasSnapshot;
  /** 编辑器文档版本；变化时重建画布元素。 */
  version: number;
  /** 编辑被拒绝或回退时推进；强制按草稿快照复原画面。 */
  restoreEpoch: number;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
}>();

const emit = defineEmits<{
  selectNode: [canvas: WorkbenchCanvasKind, nodeId: string | null];
  selectEdge: [canvas: WorkbenchCanvasKind, edgeId: string | null];
  moveNode: [canvas: WorkbenchCanvasKind, nodeId: string, x: number, y: number];
  connect: [canvas: WorkbenchCanvasKind, link: WorkbenchLink];
  connectRejected: [canvas: WorkbenchCanvasKind];
  canvasContext: [canvas: WorkbenchCanvasKind, anchor: CanvasMenuAnchor];
}>();

/** 固定且互不相同的 Vue Flow store id：动画/生成画布各自持有状态与视口。 */
const flowId = `moe-workbench-flow-${props.canvas}`;
const { fitView, applyNodeChanges, screenToFlowCoordinate } = useVueFlow(flowId);
const wrapEl = ref<HTMLElement | null>(null);
const pendingMoves = new Map<string, WorkbenchNodeMove>();

const flowNodes = ref<ReturnType<typeof toFlowNodes>>([]);
const flowEdges = computed(() => toFlowEdges(props.draft, props.selectedEdgeId));

watch(
  [() => props.version, () => props.restoreEpoch, () => props.selectedNodeId],
  () => {
    pendingMoves.clear();
    flowNodes.value = toFlowNodes(props.draft, props.selectedNodeId);
  },
  { immediate: true },
);

function onNodesChange(changes: NodeChange[]): void {
  // 尺寸测量与拖动中的坐标仅更新图库的临时呈现；草稿仍只在结束后经父视图命令提交。
  // 拒绝提交时 restoreEpoch 会重新装配草稿快照，不能将临时坐标作为已确认编辑。
  applyNodeChanges(changes.filter((change) => change.type === 'dimensions' || change.type === 'position'));
  for (const move of committedNodeMoves(changes, pendingMoves)) {
    emit('moveNode', props.canvas, move.nodeId, move.x, move.y);
  }
}

function onConnect(connection: Connection): void {
  const link = connectionToLink(connection);
  if (link === null) {
    emit('connectRejected', props.canvas);
    return;
  }
  emit('connect', props.canvas, link);
}

/** 画布菜单锚点：屏幕点原样上报，画布点由本画布的 Vue Flow 实例负责换算。 */
function emitCanvasContext(screen: MenuPoint): void {
  emit('canvasContext', props.canvas, { screen, flow: screenToFlowCoordinate(screen) });
}

/** 只处理空白画布的右键；节点/属性输入框的右键不经过这里。 */
function onPaneContextMenu(event: MouseEvent): void {
  event.preventDefault();
  wrapEl.value?.focus({ preventScroll: true });
  emitCanvasContext({ x: event.clientX, y: event.clientY });
}

/** 左键与右键按下都把焦点交给画布，Esc 关闭菜单后焦点可回到画布。 */
function onWrapMousedown(event: MouseEvent): void {
  if (event.button !== 0 && event.button !== 2) return;
  wrapEl.value?.focus({ preventScroll: true });
}

/** 画布焦点下的键盘替代入口：Shift+F10 或菜单键，锚点取画布中心。 */
function onWrapKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
  event.preventDefault();
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  emitCanvasContext({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
}

defineExpose({
  fit: (): void => {
    void fitView({ padding: 0.12, duration: 120 });
  },
  focusCanvas: (): void => {
    wrapEl.value?.focus({ preventScroll: true });
  },
});
</script>

<template>
  <div
    ref="wrapEl"
    class="wb-flow-wrap"
    :class="{ 'wb-flow-inactive': !active }"
    :inert="!active"
    tabindex="0"
    @mousedown.capture="onWrapMousedown"
    @keydown="onWrapKeydown"
  >
    <VueFlow
      :id="flowId"
      :nodes="flowNodes"
      :edges="flowEdges"
      :apply-default="false"
      :min-zoom="0.2"
      :max-zoom="2"
      :delete-key-code="null"
      :selection-key-code="null"
      :multi-selection-key-code="null"
      :edges-updatable="false"
      :node-drag-threshold="0"
      class="wb-flow"
      :data-canvas="canvas"
      @nodes-change="onNodesChange"
      @connect="onConnect"
      @pane-context-menu="onPaneContextMenu"
      @node-click="(event) => emit('selectNode', canvas, event.node.id)"
      @edge-click="(event) => emit('selectEdge', canvas, event.edge.id)"
      @pane-click="emit('selectNode', canvas, null); emit('selectEdge', canvas, null)"
    >
      <template #node-workbench="nodeProps">
        <div
          class="wb-node"
          :class="[`wb-node-${nodeProps.data.badge.tone}`, { 'wb-node-selected': nodeProps.selected }]"
          :title="nodeProps.data.summary"
        >
          <template v-for="port in nodeProps.data.inPorts" :key="`in-${port.id}`">
            <Handle
              type="target"
              :id="`in:${port.id}`"
              :position="Position.Left"
              :style="{ top: `${port.top}%` }"
              class="wb-handle"
            />
            <span class="wb-port-label wb-port-label-in" :style="{ top: `${port.top}%` }">{{ port.label }}</span>
          </template>
          <span class="wb-node-kind">{{ nodeProps.data.category }}</span>
          <strong class="wb-node-title">{{ nodeProps.data.title }}</strong>
          <span class="wb-node-badge">{{ nodeProps.data.badge.text }}</span>
          <template v-for="port in nodeProps.data.outPorts" :key="`out-${port.id}`">
            <Handle
              type="source"
              :id="`out:${port.id}`"
              :position="Position.Right"
              :style="{ top: `${port.top}%` }"
              class="wb-handle"
            />
            <span class="wb-port-label wb-port-label-out" :style="{ top: `${port.top}%` }">{{ port.label }}</span>
          </template>
        </div>
      </template>
      <Background :gap="22" pattern-color="#c9d4c5" class="wb-background" />
    </VueFlow>
  </div>
</template>

<style scoped>
.wb-flow-wrap {
  position: absolute;
  inset: 0;
  background: var(--paper);
}

.wb-flow-wrap.wb-flow-inactive {
  /* Vue Flow 的节点可显式 visibility:visible；整层透明确保它们不能覆盖活动画布。 */
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}

.wb-flow {
  width: 100%;
  height: 100%;
  background: var(--paper);
}

.wb-node {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 148px;
  max-width: 210px;
  padding: 10px 12px;
  font-size: 12px;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 12px;
  box-shadow: 0 4px 14px rgba(38, 47, 43, 0.07);
}

.wb-node-selected {
  border-color: var(--moss);
  box-shadow: 0 0 0 2px var(--moss-soft), 0 4px 14px rgba(38, 47, 43, 0.07);
}

.wb-node-kind {
  color: var(--muted);
  font-size: 11px;
}

.wb-node-title {
  font-size: 13px;
}

.wb-node-badge {
  color: var(--muted);
  font-size: 11px;
}

.wb-node-example .wb-node-badge {
  color: var(--warn);
}

.wb-node-pending .wb-node-badge {
  color: var(--moss-deep);
}

.wb-handle {
  width: 9px;
  height: 9px;
  background: var(--moss);
  border: 2px solid var(--paper-raised);
}

.wb-port-label {
  position: absolute;
  max-width: 84px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  line-height: 1.2;
  color: var(--muted);
  pointer-events: none;
  transform: translateY(-50%);
}

.wb-port-label-in {
  right: 100%;
  margin-right: 9px;
  text-align: right;
}

.wb-port-label-out {
  left: 100%;
  margin-left: 9px;
  text-align: left;
}
</style>
