/**
 * 创作工作台的 Vue Flow 局部适配：草稿 ↔ 画布元素的双向映射集中在这里，
 * 视图其余部分只面向 `core/workbench` 的纯模型。库类型不进入 core 或测试。
 */
import type { Connection, Edge, Node, NodeChange } from '@vue-flow/core';
import { MarkerType } from '@vue-flow/core';
import {
  WORKBENCH_NODE_SPECS,
  workbenchNodeBadge,
  type WorkbenchCanvasSnapshot,
  type WorkbenchPortSpec,
} from '../../core/workbench';

/** 传给自定义节点模板的只读呈现数据。 */
export interface WorkbenchNodeData {
  title: string;
  category: string;
  summary: string;
  badge: { text: string; tone: 'draft' | 'example' | 'pending' };
  inPorts: WorkbenchPortView[];
  outPorts: WorkbenchPortView[];
}

/** 端口呈现视图：同一侧多个端口按比例纵向分布，互不重叠并显示名称。 */
export interface WorkbenchPortView extends WorkbenchPortSpec {
  /** 端口中心在节点高度上的百分比位置。 */
  top: number;
}

function layoutPorts(ports: readonly WorkbenchPortSpec[]): WorkbenchPortView[] {
  return ports.map((port, index) => ({
    ...port,
    top: ((index + 1) / (ports.length + 1)) * 100,
  }));
}

export const WORKBENCH_FLOW_NODE_TYPE = 'workbench';

/** 端口在画布上的 Handle 命名约定：方向前缀 + 端口 ID。 */
export function flowHandleId(direction: 'in' | 'out', portId: string): string {
  return `${direction}:${portId}`;
}

export function toFlowNodes(
  draft: WorkbenchCanvasSnapshot,
  selectedNodeId: string | null,
): Node<WorkbenchNodeData>[] {
  return draft.nodes.map((node) => {
    const spec = WORKBENCH_NODE_SPECS[node.type];
    return {
      id: node.id,
      type: WORKBENCH_FLOW_NODE_TYPE,
      position: { x: node.x, y: node.y },
      selected: node.id === selectedNodeId,
      ariaLabel: `${spec.label}节点`,
      data: {
        title: spec.label,
        category: spec.category,
        summary: spec.summary,
        badge: workbenchNodeBadge(node, draft),
        inPorts: layoutPorts(spec.ports.filter((port) => port.direction === 'in')),
        outPorts: layoutPorts(spec.ports.filter((port) => port.direction === 'out')),
      },
    };
  });
}

export function toFlowEdges(draft: WorkbenchCanvasSnapshot, selectedEdgeId: string | null): Edge[] {
  return draft.edges.map((edge) => ({
    id: edge.id,
    source: edge.fromNodeId,
    target: edge.toNodeId,
    sourceHandle: flowHandleId('out', edge.fromPortId),
    targetHandle: flowHandleId('in', edge.toPortId),
    type: 'smoothstep',
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: '#748075' },
    class: edge.id === selectedEdgeId ? 'wb-edge-selected' : undefined,
  }));
}

export interface WorkbenchNodeMove {
  nodeId: string;
  x: number;
  y: number;
}

/** Vue Flow 的拖动结束事件可以只带 dragging=false，坐标取本次拖动的最后一份位置。 */
export function committedNodeMoves(
  changes: NodeChange[],
  pending: Map<string, WorkbenchNodeMove>,
): WorkbenchNodeMove[] {
  const moves: WorkbenchNodeMove[] = [];
  for (const change of changes) {
    if (change.type !== 'position') continue;
    if (change.position && Number.isFinite(change.position.x) && Number.isFinite(change.position.y)) {
      pending.set(change.id, { nodeId: change.id, x: change.position.x, y: change.position.y });
    }
    if (change.dragging === true) continue;
    const move = pending.get(change.id);
    pending.delete(change.id);
    if (move !== undefined) moves.push(move);
  }
  return moves;
}

export interface WorkbenchLink {
  fromNodeId: string;
  fromPortId: string;
  toNodeId: string;
  toPortId: string;
}

/** 拖放连线 → 草稿连线；Handle 命名不符时返回 null，由视图提示。 */
export function connectionToLink(connection: Connection): WorkbenchLink | null {
  if (connection.sourceHandle === null || connection.sourceHandle === undefined) return null;
  if (connection.targetHandle === null || connection.targetHandle === undefined) return null;
  if (!connection.sourceHandle.startsWith('out:') || !connection.targetHandle.startsWith('in:')) {
    return null;
  }
  return {
    fromNodeId: connection.source,
    fromPortId: connection.sourceHandle.slice('out:'.length),
    toNodeId: connection.target,
    toPortId: connection.targetHandle.slice('in:'.length),
  };
}

/** 键盘替代连线表单的选项：节点 + 端口一起枚举。 */
export interface WorkbenchPortOption {
  value: string;
  label: string;
}

export function portOptions(draft: WorkbenchCanvasSnapshot, direction: 'in' | 'out'): WorkbenchPortOption[] {
  const options: WorkbenchPortOption[] = [];
  for (const node of draft.nodes) {
    const spec = WORKBENCH_NODE_SPECS[node.type];
    for (const port of spec.ports) {
      if (port.direction !== direction) continue;
      options.push({
        value: `${node.id}|${port.id}`,
        label: `${spec.label}（${shortNodeId(node.id)}）· ${port.label}`,
      });
    }
  }
  return options;
}

function shortNodeId(nodeId: string): string {
  const index = nodeId.lastIndexOf('-');
  return index >= 0 ? nodeId.slice(index + 1) : nodeId;
}

/** 连线表单/复制等使用的节点选项。 */
export function nodeOptions(draft: WorkbenchCanvasSnapshot): Array<{ value: string; label: string }> {
  return draft.nodes.map((node) => ({
    value: node.id,
    label: `${WORKBENCH_NODE_SPECS[node.type].label}（${shortNodeId(node.id)}）`,
  }));
}
