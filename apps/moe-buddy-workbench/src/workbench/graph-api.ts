// 供内置助手和后续 MCP 复用的图接口：有界读取、统一校验、整组原子修改。
// 这里不发起网络请求、不运行生成，也不把媒体正文（data: URL）带进读取结果。
import type { CanvasConnection, CanvasNodeData, Position, ViewportTransform } from "@/types/canvas";
import { CanvasNodeType } from "@/types/canvas";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import { checkExactKeys, isPlainObject, makeIssue, type WorkbenchIssue } from "./issues";
import { validateWorkbenchConnection, validateWorkbenchGraph, validateWorkbenchNode } from "./graph-validation";
export { validateWorkbenchGraph } from "./graph-validation";
import { WORKBENCH_LIMITS } from "./limits";
import { parseMediaDataUrl } from "./media";
import { isRuleNode, normalizeCharacterActionRule, type CharacterActionRule } from "./rule-node";

export type WorkbenchGraph = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    viewport?: ViewportTransform;
    backgroundMode?: CanvasBackgroundMode;
};

export type GraphMediaSummary = {
    kind: "image" | "video";
    mimeType: string;
    width: number;
    height: number;
    bytes: number;
};

export type GraphNodeSummary = {
    id: string;
    type: string;
    title: string;
    position: Position;
    width: number;
    height: number;
    status: string;
    text?: string;
    textLength?: number;
    textTruncated?: boolean;
    media?: GraphMediaSummary;
    rule?: CharacterActionRule;
};

export type GraphReadResult = {
    nodes: GraphNodeSummary[];
    connections: Array<{ id: string; fromNodeId: string; toNodeId: string }>;
    viewport: ViewportTransform;
    backgroundMode: CanvasBackgroundMode;
    counts: { nodes: number; connections: number; media: number; rules: number };
    issues: WorkbenchIssue[];
};

export type GraphReadOptions = {
    includeText?: boolean;
    maxTextLength?: number;
};

function boundedText(text: string, maxLength: number): { text: string; length: number; truncated: boolean } {
    const length = text.length;
    if (length <= maxLength) return { text, length, truncated: false };
    return { text: `${text.slice(0, maxLength)}…`, length, truncated: true };
}

export function readWorkbenchGraph(graph: WorkbenchGraph, options: GraphReadOptions = {}): GraphReadResult {
    const includeText = options.includeText ?? true;
    const maxTextLength = Math.max(0, Math.min(options.maxTextLength ?? 4_000, WORKBENCH_LIMITS.maxTextContentLength));
    const nodes = graph.nodes.map<GraphNodeSummary>((node) => {
        const summary: GraphNodeSummary = {
            id: node.id,
            type: node.type,
            title: node.title,
            position: { x: node.position.x, y: node.position.y },
            width: node.width,
            height: node.height,
            status: node.metadata?.status || "idle",
        };
        if (node.type === CanvasNodeType.Text) {
            const content = node.metadata?.content || "";
            summary.textLength = content.length;
            if (includeText) {
                const bounded = boundedText(content, maxTextLength);
                summary.text = bounded.text;
                summary.textTruncated = bounded.truncated;
            }
            return summary;
        }
        if (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) {
            const kind = node.type === CanvasNodeType.Image ? "image" : "video";
            const parsed = parseMediaDataUrl(node.metadata?.content, kind);
            if (parsed) {
                summary.media = {
                    kind,
                    mimeType: parsed.mimeType,
                    width: node.metadata?.naturalWidth || 0,
                    height: node.metadata?.naturalHeight || 0,
                    bytes: parsed.bytes,
                };
            }
            return summary;
        }
        if (isRuleNode(node)) summary.rule = normalizeCharacterActionRule(node.metadata?.rule);
        return summary;
    });

    return {
        nodes,
        connections: graph.connections.map((connection) => ({ id: connection.id, fromNodeId: connection.fromNodeId, toNodeId: connection.toNodeId })),
        viewport: graph.viewport ? { x: graph.viewport.x, y: graph.viewport.y, k: graph.viewport.k } : { x: 0, y: 0, k: 1 },
        backgroundMode: graph.backgroundMode || "lines",
        counts: {
            nodes: graph.nodes.length,
            connections: graph.connections.length,
            media: graph.nodes.filter((node) => node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video).length,
            rules: graph.nodes.filter((node) => isRuleNode(node)).length,
        },
        issues: validateWorkbenchGraph(graph),
    };
}

export type GraphNodeUpdate = {
    id: string;
    title?: string;
    position?: Position;
    width?: number;
    height?: number;
    metadata?: Record<string, unknown>;
};

export type GraphPatch = {
    addNodes?: CanvasNodeData[];
    updateNodes?: GraphNodeUpdate[];
    removeNodeIds?: string[];
    addConnections?: CanvasConnection[];
    removeConnectionIds?: string[];
};

export type GraphPatchResult = ({ ok: true; graph: WorkbenchGraph; changed: number }) | { ok: false; issues: WorkbenchIssue[] };

const PATCH_KEYS = ["addNodes", "updateNodes", "removeNodeIds", "addConnections", "removeConnectionIds"] as const;
const UPDATE_KEYS = ["id", "title", "position", "width", "height", "metadata"] as const;

function cloneNode(node: CanvasNodeData): CanvasNodeData {
    return {
        ...node,
        position: { x: node.position.x, y: node.position.y },
        metadata: node.metadata ? ({ ...node.metadata } as CanvasNodeData["metadata"]) : undefined,
    };
}

function cloneConnection(connection: CanvasConnection): CanvasConnection {
    return { id: connection.id, fromNodeId: connection.fromNodeId, toNodeId: connection.toNodeId };
}

function checkIdList(value: unknown, path: string, issues: WorkbenchIssue[]): string[] {
    if (!Array.isArray(value)) {
        issues.push(makeIssue("invalid-field", path, "必须是数组。"));
        return [];
    }
    if (value.length > WORKBENCH_LIMITS.maxNodes + WORKBENCH_LIMITS.maxConnections) issues.push(makeIssue("capacity", path, "修改数量超过上限。"));
    const ids: string[] = [];
    value.forEach((id, index) => {
        if (typeof id !== "string" || id.length === 0 || id.length > WORKBENCH_LIMITS.maxIdLength) {
            issues.push(makeIssue("invalid-id", `${path}[${index}]`, "标识不合法。"));
            return;
        }
        ids.push(id);
    });
    return ids;
}

export function applyWorkbenchGraphPatch(graph: WorkbenchGraph, patch: GraphPatch): GraphPatchResult {
    const issues: WorkbenchIssue[] = [];
    if (!isPlainObject(patch)) return { ok: false, issues: [makeIssue("invalid-patch", "patch", "修改必须是对象。")] };
    checkExactKeys(patch, PATCH_KEYS, "patch", issues);

    for (const key of ["addNodes", "updateNodes", "removeNodeIds", "addConnections", "removeConnectionIds"] as const) {
        if (patch[key] !== undefined && !Array.isArray(patch[key])) issues.push(makeIssue("invalid-field", `patch.${key}`, "必须是数组。"));
    }
    if (issues.length) return { ok: false, issues };

    const removeNodeIds = checkIdList(patch.removeNodeIds ?? [], "patch.removeNodeIds", issues);
    const removeConnectionIds = checkIdList(patch.removeConnectionIds ?? [], "patch.removeConnectionIds", issues);
    const addNodes = (patch.addNodes ?? []) as CanvasNodeData[];
    const addConnections = (patch.addConnections ?? []) as CanvasConnection[];
    const updateNodes = (patch.updateNodes ?? []) as GraphNodeUpdate[];
    if (issues.length) return { ok: false, issues };

    if (graph.nodes.length - removeNodeIds.length + addNodes.length > WORKBENCH_LIMITS.maxNodes) {
        issues.push(makeIssue("capacity", "patch.addNodes", `节点数量不能超过 ${WORKBENCH_LIMITS.maxNodes}。`));
    }
    if (graph.connections.length - removeConnectionIds.length + addConnections.length > WORKBENCH_LIMITS.maxConnections) {
        issues.push(makeIssue("capacity", "patch.addConnections", `连线数量不能超过 ${WORKBENCH_LIMITS.maxConnections}。`));
    }

    const originalNodeIds = new Set(graph.nodes.map((node) => node.id));
    const originalConnectionIds = new Set(graph.connections.map((connection) => connection.id));
    const addNodeIds = new Set<string>();
    addNodes.forEach((node, index) => {
        issues.push(...validateWorkbenchNode(node, `patch.addNodes[${index}]`));
        if (isPlainObject(node) && typeof node.id === "string") {
            if (originalNodeIds.has(node.id)) issues.push(makeIssue("duplicate-id", `patch.addNodes[${index}].id`, "节点标识已存在。"));
            if (addNodeIds.has(node.id)) issues.push(makeIssue("duplicate-id", `patch.addNodes[${index}].id`, "新增节点标识重复。"));
            addNodeIds.add(node.id);
        }
    });
    addConnections.forEach((connection, index) => {
        issues.push(...validateWorkbenchConnection(connection, `patch.addConnections[${index}]`));
        if (isPlainObject(connection) && typeof connection.id === "string" && originalConnectionIds.has(connection.id)) {
            issues.push(makeIssue("duplicate-id", `patch.addConnections[${index}].id`, "连线标识已存在。"));
        }
    });
    for (const id of removeNodeIds) if (!originalNodeIds.has(id)) issues.push(makeIssue("missing-reference", "patch.removeNodeIds", `要删除的节点不存在：${id}`));
    for (const id of removeConnectionIds) if (!originalConnectionIds.has(id)) issues.push(makeIssue("missing-reference", "patch.removeConnectionIds", `要删除的连线不存在：${id}`));

    updateNodes.forEach((update, index) => {
        if (!isPlainObject(update)) {
            issues.push(makeIssue("invalid-field", `patch.updateNodes[${index}]`, "更新必须是对象。"));
            return;
        }
        checkExactKeys(update, UPDATE_KEYS, `patch.updateNodes[${index}]`, issues);
        if (typeof update.id !== "string" || !originalNodeIds.has(update.id)) {
            issues.push(makeIssue("missing-reference", `patch.updateNodes[${index}].id`, "要更新的节点不存在。"));
            return;
        }
        if (removeNodeIds.includes(update.id)) issues.push(makeIssue("invalid-patch", `patch.updateNodes[${index}].id`, "不能同时更新和删除同一节点。"));
        if (update.position !== undefined) {
            if (!isPlainObject(update.position)) issues.push(makeIssue("invalid-field", `patch.updateNodes[${index}].position`, "坐标必须是对象。"));
            else {
                checkExactKeys(update.position, ["x", "y"], `patch.updateNodes[${index}].position`, issues);
                if (typeof update.position.x !== "number" || !Number.isFinite(update.position.x) || typeof update.position.y !== "number" || !Number.isFinite(update.position.y)) {
                    issues.push(makeIssue("invalid-number", `patch.updateNodes[${index}].position`, "坐标必须是有限数值。"));
                }
            }
        }
        if (update.metadata !== undefined && !isPlainObject(update.metadata)) issues.push(makeIssue("invalid-field", `patch.updateNodes[${index}].metadata`, "附加信息必须是对象。"));
    });

    if (issues.length) return { ok: false, issues };

    const removedNodeIds = new Set(removeNodeIds);
    const removedConnectionIds = new Set(removeConnectionIds);
    let changed = 0;
    let nodes = graph.nodes.filter((node) => {
        if (!removedNodeIds.has(node.id)) return true;
        changed += 1;
        return false;
    });
    let connections = graph.connections.filter((connection) => {
        if (removedConnectionIds.has(connection.id) || removedNodeIds.has(connection.fromNodeId) || removedNodeIds.has(connection.toNodeId)) {
            changed += 1;
            return false;
        }
        return true;
    });

    const clonedAdds = addNodes.map((node) => {
        const cloned = cloneNode(node);
        if (cloned.metadata && isPlainObject(cloned.metadata)) cloned.metadata = { ...cloned.metadata } as CanvasNodeData["metadata"];
        return cloned;
    });
    if (clonedAdds.length) {
        nodes = [...nodes, ...clonedAdds];
        changed += clonedAdds.length;
    }

    if (updateNodes.length) {
        const updates = new Map(updateNodes.map((update) => [update.id, update]));
        nodes = nodes.map((node) => {
            const update = updates.get(node.id);
            if (!update) return node;
            const next: CanvasNodeData = {
                ...node,
                title: update.title !== undefined ? update.title : node.title,
                position: update.position ? { x: update.position.x, y: update.position.y } : { x: node.position.x, y: node.position.y },
                width: update.width !== undefined ? update.width : node.width,
                height: update.height !== undefined ? update.height : node.height,
            };
            if (update.metadata !== undefined) {
                const metadata = { ...(node.metadata || {}), ...update.metadata } as CanvasNodeData["metadata"];
                for (const key of Object.keys(metadata as Record<string, unknown>)) {
                    if ((metadata as Record<string, unknown>)[key] === undefined) delete (metadata as Record<string, unknown>)[key];
                }
                next.metadata = metadata;
            } else if (node.metadata) {
                next.metadata = { ...node.metadata };
            }
            changed += 1;
            return next;
        });
    }

    if (addConnections.length) {
        connections = [...connections, ...addConnections.map(cloneConnection)];
        changed += addConnections.length;
    }

    const nextGraph: WorkbenchGraph = { nodes, connections };
    const validationIssues = validateWorkbenchGraph(nextGraph);
    if (validationIssues.length) return { ok: false, issues: validationIssues };
    if (changed === 0) return { ok: true, graph: { nodes: graph.nodes, connections: graph.connections }, changed: 0 };
    return { ok: true, graph: nextGraph, changed };
}

// 后续助手/MCP 接线时直接注入这组纯函数；当前仍由本地界面调用，不代表已接通远端服务。
export const workbenchGraphApi = {
    read: readWorkbenchGraph,
    validate: validateWorkbenchGraph,
    apply: applyWorkbenchGraphPatch,
};

export type WorkbenchGraphApi = typeof workbenchGraphApi;
