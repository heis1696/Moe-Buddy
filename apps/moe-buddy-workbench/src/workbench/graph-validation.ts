// 节点、连线、引用、字段、数值与容量的共用校验。项目打开和图修改都在落盘/提交前走这里。
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { checkExactKeys, isPlainObject, makeIssue, type WorkbenchIssue } from "./issues";
import { WORKBENCH_LIMITS } from "./limits";
import { mediaByteLimit, mediaKindOfMime, normalizeMime, parseMediaDataUrl, type MediaKind } from "./media";
import { RULE_NODE_TYPE, validateCharacterActionRule } from "./rule-node";

export const SUPPORTED_NODE_TYPES = [CanvasNodeType.Text, CanvasNodeType.Image, CanvasNodeType.Video, RULE_NODE_TYPE] as const;

const NODE_KEYS = ["id", "type", "title", "position", "width", "height", "metadata"] as const;
const METADATA_KEYS = ["content", "status", "errorDetails", "fontSize", "naturalWidth", "naturalHeight", "bytes", "mimeType", "freeResize", "groupId", "rule"] as const;
const CONNECTION_KEYS = ["id", "fromNodeId", "toNodeId"] as const;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
// 单行字段共用的控制字符拒绝规则；store 的候选校验复用同一判定。
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function isSupportedNodeType(type: unknown): type is (typeof SUPPORTED_NODE_TYPES)[number] {
    return typeof type === "string" && (SUPPORTED_NODE_TYPES as readonly string[]).includes(type);
}

function checkString(value: unknown, path: string, maxLength: number, issues: WorkbenchIssue[], allowEmpty = true, multiline = false): value is string {
    if (typeof value !== "string") {
        issues.push(makeIssue("invalid-field", path, "必须是文本。"));
        return false;
    }
    if (!allowEmpty && value.length === 0) issues.push(makeIssue("invalid-field", path, "不能为空。"));
    if (value.length > maxLength) issues.push(makeIssue("too-long", path, `长度不能超过 ${maxLength} 个字符。`));
    if (!multiline && CONTROL_CHARS.test(value)) issues.push(makeIssue("invalid-field", path, "不能包含控制字符。"));
    return true;
}

function checkFiniteNumber(value: unknown, path: string, min: number, max: number, issues: WorkbenchIssue[], integer = false): value is number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push(makeIssue("invalid-number", path, "必须是有限数值。"));
        return false;
    }
    if (integer && !Number.isInteger(value)) {
        issues.push(makeIssue("invalid-number", path, "必须是整数。"));
        return false;
    }
    if (value < min || value > max) {
        issues.push(makeIssue("out-of-range", path, `必须在 ${min} 到 ${max} 之间。`));
        return false;
    }
    return true;
}

function checkId(value: unknown, path: string, issues: WorkbenchIssue[]): value is string {
    if (typeof value !== "string" || !ID_PATTERN.test(value)) {
        issues.push(makeIssue("invalid-id", path, "标识格式不合法。"));
        return false;
    }
    return true;
}

function checkMetadata(node: { type: string; metadata?: unknown }, path: string, issues: WorkbenchIssue[]): void {
    if (node.metadata === undefined) {
        if (node.type === RULE_NODE_TYPE) issues.push(makeIssue("missing-field", `${path}.metadata.rule`, "规则节点缺少配置。"));
        else if (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) issues.push(makeIssue("missing-field", `${path}.metadata.content`, "媒体节点缺少本地素材。"));
        return;
    }
    if (!isPlainObject(node.metadata)) {
        issues.push(makeIssue("invalid-field", `${path}.metadata`, "必须是对象。"));
        return;
    }
    const metadata = node.metadata;
    checkExactKeys(metadata, METADATA_KEYS, `${path}.metadata`, issues);

    if (metadata.status !== undefined && !["idle", "success", "error"].includes(String(metadata.status))) {
        issues.push(makeIssue("invalid-enum", `${path}.metadata.status`, "状态只能是 idle、success 或 error。"));
    }
    if (metadata.errorDetails !== undefined) checkString(metadata.errorDetails, `${path}.metadata.errorDetails`, 500, issues, true, true);
    if (metadata.groupId !== undefined) issues.push(makeIssue("unsupported-reference", `${path}.metadata.groupId`, "当前项目不支持分组引用。"));

    if (node.type === CanvasNodeType.Text) {
        if (metadata.content !== undefined) checkString(metadata.content, `${path}.metadata.content`, WORKBENCH_LIMITS.maxTextContentLength, issues, true, true);
        for (const key of ["naturalWidth", "naturalHeight", "bytes", "mimeType", "freeResize", "rule"]) {
            if (metadata[key] !== undefined) issues.push(makeIssue("invalid-field", `${path}.metadata.${key}`, "文本节点不支持该字段。"));
        }
        if (metadata.fontSize !== undefined) checkFiniteNumber(metadata.fontSize, `${path}.metadata.fontSize`, 8, 96, issues, true);
        return;
    }

    if (node.type === RULE_NODE_TYPE) {
        for (const key of ["content", "fontSize", "naturalWidth", "naturalHeight", "bytes", "mimeType", "freeResize"]) {
            if (metadata[key] !== undefined) issues.push(makeIssue("invalid-field", `${path}.metadata.${key}`, "规则节点不支持该字段。"));
        }
        if (metadata.rule === undefined) {
            issues.push(makeIssue("missing-field", `${path}.metadata.rule`, "规则节点缺少配置。"));
        } else {
            issues.push(...validateCharacterActionRule(metadata.rule, `${path}.metadata.rule`));
        }
        return;
    }

    const kind: MediaKind = node.type === CanvasNodeType.Image ? "image" : "video";
    // 素材正文是 data URL，按实际素材上限换算字符长度，不能套用文本节点 200k 的上限。
    const dataUrlLimit = Math.ceil((mediaByteLimit(kind) * 4) / 3) + 64;
    if (metadata.content === undefined) issues.push(makeIssue("missing-field", `${path}.metadata.content`, "媒体节点缺少本地素材。"));
    else checkString(metadata.content, `${path}.metadata.content`, dataUrlLimit, issues, false, true);
    if (metadata.naturalWidth === undefined) issues.push(makeIssue("missing-field", `${path}.metadata.naturalWidth`, "媒体节点缺少宽度。"));
    else checkFiniteNumber(metadata.naturalWidth, `${path}.metadata.naturalWidth`, 1, 100_000, issues, true);
    if (metadata.naturalHeight === undefined) issues.push(makeIssue("missing-field", `${path}.metadata.naturalHeight`, "媒体节点缺少高度。"));
    else checkFiniteNumber(metadata.naturalHeight, `${path}.metadata.naturalHeight`, 1, 100_000, issues, true);
    if (metadata.bytes === undefined) issues.push(makeIssue("missing-field", `${path}.metadata.bytes`, "媒体节点缺少素材大小。"));
    else checkFiniteNumber(metadata.bytes, `${path}.metadata.bytes`, 1, mediaByteLimit(kind), issues, true);
    if (metadata.fontSize !== undefined || metadata.rule !== undefined) issues.push(makeIssue("invalid-field", `${path}.metadata`, "媒体节点不支持文本或规则字段。"));
    if (node.type === CanvasNodeType.Video && metadata.freeResize !== undefined) issues.push(makeIssue("invalid-field", `${path}.metadata.freeResize`, "视频节点不支持自由缩放标记。"));
    if (metadata.freeResize !== undefined && typeof metadata.freeResize !== "boolean") issues.push(makeIssue("invalid-field", `${path}.metadata.freeResize`, "必须是布尔值。"));

    if (metadata.content !== undefined) {
        const parsed = parseMediaDataUrl(metadata.content, kind);
        if (!parsed) {
            issues.push(makeIssue("invalid-media", `${path}.metadata.content`, "只接受与节点类型一致的本地 base64 素材。"));
            return;
        }
        if (parsed.bytes > mediaByteLimit(kind)) issues.push(makeIssue("too-large", `${path}.metadata.content`, "素材超过容量上限。"));
        if (typeof metadata.mimeType !== "string" || normalizeMime(metadata.mimeType) !== parsed.mimeType) {
            issues.push(makeIssue("invalid-media", `${path}.metadata.mimeType`, "素材类型与内容不一致。"));
        }
        if (typeof metadata.bytes === "number" && metadata.bytes !== parsed.bytes) {
            issues.push(makeIssue("invalid-media", `${path}.metadata.bytes`, "素材大小与内容不一致。"));
        }
        if (typeof metadata.mimeType === "string" && mediaKindOfMime(metadata.mimeType) !== kind) {
            issues.push(makeIssue("invalid-media", `${path}.metadata.mimeType`, "素材类型与节点类型不一致。"));
        }
    }
}

export function validateWorkbenchNode(value: unknown, path = "node"): WorkbenchIssue[] {
    const issues: WorkbenchIssue[] = [];
    if (!isPlainObject(value)) {
        issues.push(makeIssue("invalid-field", path, "节点必须是对象。"));
        return issues;
    }
    checkExactKeys(value, NODE_KEYS, path, issues);
    checkId(value.id, `${path}.id`, issues);
    if (!isSupportedNodeType(value.type)) {
        issues.push(makeIssue("invalid-node-type", `${path}.type`, "节点类型不在允许范围内。"));
    }
    checkString(value.title, `${path}.title`, WORKBENCH_LIMITS.maxTitleLength, issues, true, false);
    if (!isPlainObject(value.position)) {
        issues.push(makeIssue("invalid-field", `${path}.position`, "必须包含有限坐标。"));
    } else {
        checkExactKeys(value.position, ["x", "y"], `${path}.position`, issues);
        checkFiniteNumber(value.position.x, `${path}.position.x`, -WORKBENCH_LIMITS.maxCoordinate, WORKBENCH_LIMITS.maxCoordinate, issues);
        checkFiniteNumber(value.position.y, `${path}.position.y`, -WORKBENCH_LIMITS.maxCoordinate, WORKBENCH_LIMITS.maxCoordinate, issues);
    }
    checkFiniteNumber(value.width, `${path}.width`, WORKBENCH_LIMITS.minNodeSize, WORKBENCH_LIMITS.maxNodeSize, issues);
    checkFiniteNumber(value.height, `${path}.height`, WORKBENCH_LIMITS.minNodeSize, WORKBENCH_LIMITS.maxNodeSize, issues);
    if (isSupportedNodeType(value.type)) checkMetadata({ type: value.type, metadata: value.metadata }, path, issues);
    return issues;
}

export function validateWorkbenchConnection(value: unknown, path = "connection"): WorkbenchIssue[] {
    const issues: WorkbenchIssue[] = [];
    if (!isPlainObject(value)) {
        issues.push(makeIssue("invalid-field", path, "连线必须是对象。"));
        return issues;
    }
    checkExactKeys(value, CONNECTION_KEYS, path, issues);
    checkId(value.id, `${path}.id`, issues);
    checkId(value.fromNodeId, `${path}.fromNodeId`, issues);
    checkId(value.toNodeId, `${path}.toNodeId`, issues);
    if (typeof value.fromNodeId === "string" && value.fromNodeId === value.toNodeId) {
        issues.push(makeIssue("invalid-connection", `${path}.toNodeId`, "连线不能指向自身。"));
    }
    return issues;
}

export function validateWorkbenchGraph(graph: unknown): WorkbenchIssue[] {
    const issues: WorkbenchIssue[] = [];
    if (!isPlainObject(graph)) {
        return [makeIssue("invalid-project", "graph", "图必须是对象。")];
    }
    const nodes = graph.nodes;
    const connections = graph.connections;
    if (!Array.isArray(nodes)) {
        issues.push(makeIssue("invalid-project", "nodes", "节点列表必须是数组。"));
        return issues;
    }
    if (!Array.isArray(connections)) {
        issues.push(makeIssue("invalid-project", "connections", "连线列表必须是数组。"));
        return issues;
    }
    if (nodes.length > WORKBENCH_LIMITS.maxNodes) issues.push(makeIssue("capacity", "nodes", `节点数量不能超过 ${WORKBENCH_LIMITS.maxNodes}。`));
    if (connections.length > WORKBENCH_LIMITS.maxConnections) issues.push(makeIssue("capacity", "connections", `连线数量不能超过 ${WORKBENCH_LIMITS.maxConnections}。`));

    const nodeIds = new Set<string>();
    const nodesById = new Map<string, { type: string }>();
    nodes.forEach((node, index) => {
        const nodeIssues = validateWorkbenchNode(node, `nodes[${index}]`);
        issues.push(...nodeIssues);
        if (isPlainObject(node) && typeof node.id === "string") {
            if (nodeIds.has(node.id)) issues.push(makeIssue("duplicate-id", `nodes[${index}].id`, "节点标识重复。"));
            else {
                nodeIds.add(node.id);
                nodesById.set(node.id, { type: typeof node.type === "string" ? node.type : "" });
            }
        }
    });

    const connectionIds = new Set<string>();
    const connectionPairs = new Set<string>();
    connections.forEach((connection, index) => {
        issues.push(...validateWorkbenchConnection(connection, `connections[${index}]`));
        if (!isPlainObject(connection)) return;
        if (typeof connection.id === "string") {
            if (connectionIds.has(connection.id)) issues.push(makeIssue("duplicate-id", `connections[${index}].id`, "连线标识重复。"));
            else connectionIds.add(connection.id);
        }
        if (typeof connection.fromNodeId === "string" && typeof connection.toNodeId === "string") {
            if (!nodesById.has(connection.fromNodeId)) issues.push(makeIssue("missing-reference", `connections[${index}].fromNodeId`, "连线起点节点不存在。"));
            if (!nodesById.has(connection.toNodeId)) issues.push(makeIssue("missing-reference", `connections[${index}].toNodeId`, "连线终点节点不存在。"));
            const pair = `${connection.fromNodeId}\u0000${connection.toNodeId}`;
            if (connectionPairs.has(pair)) issues.push(makeIssue("duplicate-connection", `connections[${index}]`, "同一对节点之间只能保留一条同向连线。"));
            else connectionPairs.add(pair);
        }
    });

    return issues;
}

export function validateNodesForPatch(nodes: unknown, path = "nodes"): WorkbenchIssue[] {
    const issues: WorkbenchIssue[] = [];
    if (!Array.isArray(nodes)) {
        issues.push(makeIssue("invalid-field", path, "节点列表必须是数组。"));
        return issues;
    }
    if (nodes.length > WORKBENCH_LIMITS.maxNodes) issues.push(makeIssue("capacity", path, `节点数量不能超过 ${WORKBENCH_LIMITS.maxNodes}。`));
    const ids = new Set<string>();
    nodes.forEach((node, index) => {
        issues.push(...validateWorkbenchNode(node, `${path}[${index}]`));
        if (isPlainObject(node) && typeof node.id === "string") {
            if (ids.has(node.id)) issues.push(makeIssue("duplicate-id", `${path}[${index}].id`, "节点标识重复。"));
            else ids.add(node.id);
        }
    });
    return issues;
}

export function graphNodeById(nodes: CanvasNodeData[], id: string): CanvasNodeData | undefined {
    return nodes.find((node) => node.id === id);
}

export function connectionEndpoints(connection: CanvasConnection): [string, string] {
    return [connection.fromNodeId, connection.toNodeId];
}
