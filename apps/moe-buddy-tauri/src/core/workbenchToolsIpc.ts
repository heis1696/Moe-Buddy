// Parent-side W2c wire validation. Keep the frozen envelope aligned with tools-protocol.ts.
// This module imports no React code and grants no graph authority.
import { parseProjectContext, isPlainObject, checkExactKeys, WORKBENCH_LIMITS,
    validateWorkbenchConnection, validateWorkbenchNode, validateCharacterActionRule,
    type ProjectContext, type CanvasNodeData, type CharacterActionRule, type GraphPatch } from './workbenchToolsShape';
export type { ProjectContext };
export const TOOLS_CHANNEL = "moe-workbench-tools-v1";

export type ToolsOrigin = "local" | "assistant" | "mcp";
export type ToolName = "read_graph" | "list_node_types" | "validate_patch" | "edit_graph";
export type ToolRequestName = ToolName | "apply_proposal";
export type ToolsOutputStatus = "read" | "valid" | "invalid" | "preview" | "committed" | "applied" | "rejected";

// 错误码冻结：W2a 七种桥错误 + 修订 2 追加的十二种工具错误。
export type ToolsErrorCode =
    | "invalid_command" | "invalid_reply" | "bridge_unavailable" | "bridge_busy" | "stale_session" | "unknown_result" | "request_timeout"
    | "stale_context" | "stale_request" | "stale_policy" | "invalid_project" | "invalid_patch" | "capacity_exceeded"
    | "duplicate_request" | "duplicate_batch" | "editor_unavailable" | "collaboration_denied" | "recovery_required" | "exit_in_progress";

export const TOOLS_ERROR_CODES: readonly ToolsErrorCode[] = [
    "invalid_command", "invalid_reply", "bridge_unavailable", "bridge_busy", "stale_session", "unknown_result", "request_timeout",
    "stale_context", "stale_request", "stale_policy", "invalid_project", "invalid_patch", "capacity_exceeded",
    "duplicate_request", "duplicate_batch", "editor_unavailable", "collaboration_denied", "recovery_required", "exit_in_progress",
];

// —— 只读 DTO（冻结）——

export type GraphText = { value: string; length: number; truncated: boolean };
export type GraphMedia = { kind: "image" | "video"; mimeType: string; width: number; height: number; bytes: number };
export type GraphNodeSummary = {
    id: string; type: string; title: string; position: { x: number; y: number }; width: number; height: number;
    text: GraphText | null; media: GraphMedia | null; rule: CharacterActionRule | null;
};
export type GraphSummary = {
    nodes: GraphNodeSummary[]; connections: { id: string; fromNodeId: string; toNodeId: string }[];
    counts: { nodes: number; connections: number; media: number; rules: number }; truncated: boolean;
};
export type NodeParameter = {
    path: string; kind: "string" | "number" | "integer" | "boolean" | "enum";
    minimum: number | null; maximum: number | null; maxLength: number | null; values: string[];
};
export type NodeTypeSummary = {
    type: string; label: string; canCreate: boolean; editableFields: string[];
    parameters: NodeParameter[]; acceptsConnections: boolean;
};

// —— 状态、请求与回包（冻结）——

export type ToolIssue = { code: string; path: string };
export type ToolOutput = {
    requestId: string; batchId: string; context: ProjectContext | null;
    status: ToolsOutputStatus;
    graph: GraphSummary | null; nodeTypes: NodeTypeSummary[] | null;
    issues: ToolIssue[]; proposalId: string | null; code: ToolsErrorCode | null;
};
export type ToolRequestView = {
    id: string; clientRequestId: string; batchId: string; name: ToolRequestName;
    origin: ToolsOrigin; requiresEdit: boolean;
};
export type ToolProposalView = {
    id: string; requestId: string; batchId: string; context: ProjectContext;
    origin: ToolsOrigin; patch: GraphPatch;
};
export type ToolDeliveryView = { requestId: string; batchId: string; context: ProjectContext };
export type ToolsState = {
    revision: number; documentRevision: number; documentSession: string | null;
    context: ProjectContext | null; policyRevision: number; collaborationAllowed: boolean;
    pending: ToolRequestView[]; proposals: ToolProposalView[];
    delivery: ToolDeliveryView | null; outputs: ToolOutput[]; exitBlocked: boolean;
};
export type ToolCall =
    | { name: "read_graph" | "list_node_types"; arguments: { context: ProjectContext | null; batchId: string } }
    | { name: "validate_patch" | "edit_graph"; arguments: { context: ProjectContext; batchId: string; patch: GraphPatch } };

export type ToolsCommand =
    | { type: "state" }
    | { type: "set_collaboration"; context: ProjectContext; expectedPolicyRevision: number; allowed: boolean }
    | { type: "request"; clientRequestId: string; call: ToolCall }
    | { type: "service"; requestId: string; expectedProjectRevision: number; expectedContext: ProjectContext | null; projectJson: string }
    | { type: "reject"; requestId: string; code: "editor_unavailable" | "stale_context" }
    | { type: "approve"; clientRequestId: string; proposalId: string; context: ProjectContext; expectedPolicyRevision: number }
    | { type: "dismiss"; proposalId: string; context: ProjectContext }
    | { type: "acknowledge"; requestId: string; context: ProjectContext }
    | { type: "recover"; requestId: string };

export type ToolsReceipt = {
    operation: Exclude<ToolsCommand["type"], "state" | "recover">;
    requestId: string | null; context: ProjectContext | null;
};
export type ToolsProjectDelivery = { requestId: string; context: ProjectContext; projectJson: string; beforeProjectJson: string };
export type ToolsReply = {
    state: ToolsState;
    receipt: ToolsReceipt | null;
    project: ToolsProjectDelivery | null;
};
export type ToolsResultEnvelope = { ok: true; reply: ToolsReply } | { ok: false; code: ToolsErrorCode };

export type ToolsIncomingMessage = { channel: typeof TOOLS_CHANNEL; type: "reply"; session: string; id: number; result: ToolsResultEnvelope }
    | { channel: typeof TOOLS_CHANNEL; type: "state"; session: string; state: ToolsState | null };
export type ToolsOutgoingMessage = { channel: typeof TOOLS_CHANNEL; type: "request"; session: string; id: number; command: ToolsCommand };

// —— 容量预算（修订 2 冻结值）——

export const TOOLS_LIMITS = {
    maxPending: 8,
    maxProposals: 32,
    maxOutputs: 32,
    maxBatchOperations: 128,
    maxPatchBytes: 256 * 1024,
    maxGraphSummaryBytes: 128 * 1024,
    maxTextPerNode: 4_000,
    maxTextTotal: 32_000,
    maxIssuesPerOutput: 128,
} as const;

const CONTROL = /[\u0000-\u001f\u007f]/;
const MEDIA_BYTE_LIMIT: Record<GraphMedia["kind"], number> = {
    image: WORKBENCH_LIMITS.maxImageBytes,
    video: WORKBENCH_LIMITS.maxVideoBytes,
};

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const r = value as Record<string, unknown>;
    return Object.keys(r).length === keys.length && keys.every((key) => Object.hasOwn(r, key)) ? r : null;
}
function positive(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function boundedId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value); }
function text(value: unknown, max: number, allowEmpty = false): value is string {
    return typeof value === "string" && Array.from(value).length <= max && (allowEmpty || value.length > 0) && !CONTROL.test(value);
}
function utf8ByteLength(value: string): number {
    let bytes = 0;
    for (const char of value) {
        const point = char.codePointAt(0)!;
        bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    }
    return bytes;
}
function errorCode(value: unknown): value is ToolsErrorCode { return (TOOLS_ERROR_CODES as readonly string[]).includes(value as string); }

// —— 只读 DTO 解析 ——

function parseGraphText(value: unknown): GraphText | null {
    const r = record(value, ["value", "length", "truncated"]);
    if (!r || typeof r.value !== "string" || r.value.length > TOOLS_LIMITS.maxTextPerNode
        || !Number.isSafeInteger(r.length) || (r.length as number) < 0 || (r.length as number) > WORKBENCH_LIMITS.maxTextContentLength
        || typeof r.truncated !== "boolean") return null;
    // 未截断时声明的原长必须与值一致；截断与否由宿主如实标注。
    if (r.truncated ? (r.length as number) <= r.value.length : r.length !== r.value.length) return null;
    if (utf8ByteLength(r.value) > TOOLS_LIMITS.maxGraphSummaryBytes) return null;
    return { value: r.value, length: r.length as number, truncated: r.truncated };
}

function parseGraphMedia(value: unknown): GraphMedia | null {
    const r = record(value, ["kind", "mimeType", "width", "height", "bytes"]);
    const kind = r?.kind === "image" || r?.kind === "video" ? (r.kind as GraphMedia["kind"]) : null;
    if (!r || !kind || !text(r.mimeType, 128)
        || !Number.isSafeInteger(r.width) || (r.width as number) < 0 || (r.width as number) > 100_000
        || !Number.isSafeInteger(r.height) || (r.height as number) < 0 || (r.height as number) > 100_000
        || !Number.isSafeInteger(r.bytes) || (r.bytes as number) < 1 || (r.bytes as number) > MEDIA_BYTE_LIMIT[kind]) return null;
    return { kind, mimeType: r.mimeType, width: r.width as number, height: r.height as number, bytes: r.bytes as number };
}

function parseGraphRule(value: unknown): CharacterActionRule | null {
    return value !== null && validateCharacterActionRule(value).length === 0 ? (value as CharacterActionRule) : null;
}

function parsePosition(value: unknown): { x: number; y: number } | null {
    const r = record(value, ["x", "y"]);
    if (!r || typeof r.x !== "number" || !Number.isFinite(r.x) || Math.abs(r.x) > WORKBENCH_LIMITS.maxCoordinate
        || typeof r.y !== "number" || !Number.isFinite(r.y) || Math.abs(r.y) > WORKBENCH_LIMITS.maxCoordinate) return null;
    return { x: r.x, y: r.y };
}

function parseGraphNodeSummary(value: unknown): GraphNodeSummary | null {
    const r = record(value, ["id", "type", "title", "position", "width", "height", "text", "media", "rule"]);
    if (!r || !boundedId(r.id) || !text(r.type, 64) || !text(r.title, WORKBENCH_LIMITS.maxTitleLength, true)
        || r.title.length > WORKBENCH_LIMITS.maxTitleLength) return null;
    const position = parsePosition(r.position);
    if (!position
        || typeof r.width !== "number" || !Number.isFinite(r.width) || r.width < WORKBENCH_LIMITS.minNodeSize || r.width > WORKBENCH_LIMITS.maxNodeSize
        || typeof r.height !== "number" || !Number.isFinite(r.height) || r.height < WORKBENCH_LIMITS.minNodeSize || r.height > WORKBENCH_LIMITS.maxNodeSize) return null;
    if (r.text === null && r.media === null && r.rule === null) {
        // 三类正文都必须显式给出；全 null 仅对未携带正文的节点合法。
    } else if (r.text !== null && r.media === null && r.rule === null) {
        if (!parseGraphText(r.text)) return null;
    } else if (r.text === null && r.media !== null && r.rule === null) {
        if (!parseGraphMedia(r.media)) return null;
    } else if (r.text === null && r.media === null && r.rule !== null) {
        if (!parseGraphRule(r.rule)) return null;
    } else {
        return null;
    }
    return r as unknown as GraphNodeSummary;
}

function parseGraphSummary(value: unknown): GraphSummary | null {
    const r = record(value, ["nodes", "connections", "counts", "truncated"]);
    if (!r || !Array.isArray(r.nodes) || r.nodes.length > WORKBENCH_LIMITS.maxNodes || !Array.isArray(r.connections)
        || r.connections.length > WORKBENCH_LIMITS.maxConnections || typeof r.truncated !== "boolean") return null;
    const nodes: GraphNodeSummary[] = [];
    let textTotal = 0;
    for (const node of r.nodes) {
        const parsed = parseGraphNodeSummary(node);
        if (!parsed) return null;
        textTotal += parsed.text?.value.length ?? 0;
        nodes.push(parsed);
    }
    if (textTotal > TOOLS_LIMITS.maxTextTotal) return null;
    const connections: Array<{ id: string; fromNodeId: string; toNodeId: string }> = [];
    for (const connection of r.connections) {
        const c = record(connection, ["id", "fromNodeId", "toNodeId"]);
        if (!c || !boundedId(c.id) || !boundedId(c.fromNodeId) || !boundedId(c.toNodeId)) return null;
        connections.push({ id: c.id, fromNodeId: c.fromNodeId, toNodeId: c.toNodeId });
    }
    const counts = record(r.counts, ["nodes", "connections", "media", "rules"]);
    if (!counts || !Number.isSafeInteger(counts.nodes) || !Number.isSafeInteger(counts.connections)
        || !Number.isSafeInteger(counts.media) || !Number.isSafeInteger(counts.rules)
        || (counts.nodes as number) < 0 || (counts.connections as number) < 0
        || (counts.media as number) < 0 || (counts.rules as number) < 0
        || (counts.nodes as number) !== nodes.length || (counts.connections as number) !== connections.length
        || (counts.media as number) > nodes.length || (counts.rules as number) > nodes.length) return null;
    const summary = { nodes, connections, counts: counts as GraphSummary["counts"], truncated: r.truncated } as GraphSummary;
    if (utf8ByteLength(JSON.stringify(summary)) > TOOLS_LIMITS.maxGraphSummaryBytes) return null;
    return summary;
}

function parseNodeParameter(value: unknown): NodeParameter | null {
    const r = record(value, ["path", "kind", "minimum", "maximum", "maxLength", "values"]);
    const kinds = ["string", "number", "integer", "boolean", "enum"];
    if (!r || !text(r.path, 128) || !kinds.includes(r.kind as string)
        || !(r.minimum === null || Number.isSafeInteger(r.minimum))
        || !(r.maximum === null || Number.isSafeInteger(r.maximum))
        || !(r.maxLength === null || (Number.isSafeInteger(r.maxLength) && (r.maxLength as number) >= 0))
        || !Array.isArray(r.values) || !r.values.every((item) => text(item, 256, true))) return null;
    return r as unknown as NodeParameter;
}

function parseNodeTypeSummary(value: unknown): NodeTypeSummary | null {
    const r = record(value, ["type", "label", "canCreate", "editableFields", "parameters", "acceptsConnections"]);
    if (!r || !text(r.type, 64) || !text(r.label, 64) || typeof r.canCreate !== "boolean"
        || !Array.isArray(r.editableFields) || !r.editableFields.every((field) => text(field, 64))
        || !Array.isArray(r.parameters) || r.parameters.length > 64
        || r.parameters.some((parameter) => !parseNodeParameter(parameter))
        || typeof r.acceptsConnections !== "boolean") return null;
    return r as unknown as NodeTypeSummary;
}

function parseToolIssue(value: unknown): ToolIssue | null {
    const r = record(value, ["code", "path"]);
    // code 是静态错误码、path 是字段/index 路径：有界且不含控制字符，不嵌原文。
    return r && text(r.code, 64) && text(r.path, 256) ? (r as unknown as ToolIssue) : null;
}

function parseToolOutput(value: unknown): ToolOutput | null {
    const r = record(value, ["requestId", "batchId", "context", "status", "graph", "nodeTypes", "issues", "proposalId", "code"]);
    const statuses = ["read", "valid", "invalid", "preview", "committed", "applied", "rejected"];
    if (!r || !boundedId(r.requestId) || !boundedId(r.batchId)
        || !(r.context === null || parseProjectContext(r.context))
        || !statuses.includes(r.status as string)
        || !(r.graph === null || parseGraphSummary(r.graph))
        || !(r.nodeTypes === null || (Array.isArray(r.nodeTypes) && r.nodeTypes.length <= 16 && r.nodeTypes.every((item) => parseNodeTypeSummary(item))))
        || !Array.isArray(r.issues) || r.issues.length > TOOLS_LIMITS.maxIssuesPerOutput || !r.issues.every((issue) => parseToolIssue(issue))
        || !(r.proposalId === null || boundedId(r.proposalId))
        || !(r.code === null || errorCode(r.code))) return null;
    return r as unknown as ToolOutput;
}

function parseToolRequestView(value: unknown): ToolRequestView | null {
    const r = record(value, ["id", "clientRequestId", "batchId", "name", "origin", "requiresEdit"]);
    const names = ["read_graph", "list_node_types", "validate_patch", "edit_graph", "apply_proposal"];
    if (!r || !boundedId(r.id) || !boundedId(r.clientRequestId) || !boundedId(r.batchId)
        || !names.includes(r.name as string)
        || !["local", "assistant", "mcp"].includes(r.origin as string)
        || typeof r.requiresEdit !== "boolean") return null;
    return r as unknown as ToolRequestView;
}

// patch 复用现有 GraphPatch 五个可选字段；逐层拒绝未知字段，metadata 只允许
// 文本 content/fontSize 或规则 rule，不接受任何媒体 metadata 键。
const PATCH_KEYS = ["addNodes", "updateNodes", "removeNodeIds", "addConnections", "removeConnectionIds"] as const;
const UPDATE_KEYS = ["id", "title", "position", "width", "height", "metadata"] as const;
const PATCH_METADATA_KEYS = ["content", "fontSize", "rule"] as const;

function parseGraphPatch(value: unknown): GraphPatch | null {
    if (!isPlainObject(value)) return null;
    const issues: { code: string; path: string; message: string }[] = [];
    checkExactKeys(value, PATCH_KEYS, "patch", issues);
    if (issues.length) return null;
    for (const key of PATCH_KEYS) {
        if (value[key] !== undefined && !Array.isArray(value[key])) return null;
    }
    const addNodes = (value.addNodes ?? []) as CanvasNodeData[];
    const updateNodes = (value.updateNodes ?? []) as unknown[];
    const removeNodeIds = (value.removeNodeIds ?? []) as unknown[];
    const addConnections = (value.addConnections ?? []) as unknown[];
    const removeConnectionIds = (value.removeConnectionIds ?? []) as unknown[];
    const operations = addNodes.length + updateNodes.length + removeNodeIds.length + addConnections.length + removeConnectionIds.length;
    if (operations > TOOLS_LIMITS.maxBatchOperations) return null;
    if (addNodes.length > WORKBENCH_LIMITS.maxNodes || addConnections.length > WORKBENCH_LIMITS.maxConnections) return null;
    if (utf8ByteLength(JSON.stringify(value)) > TOOLS_LIMITS.maxPatchBytes) return null;
    for (const node of addNodes) {
        if (validateWorkbenchNode(node).length > 0) return null;
    }
    for (const connection of addConnections) {
        if (validateWorkbenchConnection(connection).length > 0) return null;
    }
    for (const id of removeNodeIds as unknown[]) {
        if (typeof id !== "string" || id.length === 0 || id.length > WORKBENCH_LIMITS.maxIdLength) return null;
    }
    for (const id of removeConnectionIds as unknown[]) {
        if (typeof id !== "string" || id.length === 0 || id.length > WORKBENCH_LIMITS.maxIdLength) return null;
    }
    for (const update of updateNodes) {
        if (!isPlainObject(update)) return null;
        const updateIssues: { code: string; path: string; message: string }[] = [];
        checkExactKeys(update, UPDATE_KEYS, "update", updateIssues);
        if (updateIssues.length) return null;
        if (typeof update.id !== "string" || update.id.length === 0 || update.id.length > WORKBENCH_LIMITS.maxIdLength) return null;
        if (update.title !== undefined && !text(update.title, WORKBENCH_LIMITS.maxTitleLength, true)) return null;
        if (update.position !== undefined && !parsePosition(update.position)) return null;
        if (update.width !== undefined && (typeof update.width !== "number" || !Number.isFinite(update.width)
            || update.width < WORKBENCH_LIMITS.minNodeSize || update.width > WORKBENCH_LIMITS.maxNodeSize)) return null;
        if (update.height !== undefined && (typeof update.height !== "number" || !Number.isFinite(update.height)
            || update.height < WORKBENCH_LIMITS.minNodeSize || update.height > WORKBENCH_LIMITS.maxNodeSize)) return null;
        if (update.metadata !== undefined) {
            if (!isPlainObject(update.metadata)) return null;
            const metadataIssues: { code: string; path: string; message: string }[] = [];
            checkExactKeys(update.metadata, PATCH_METADATA_KEYS, "metadata", metadataIssues);
            if (metadataIssues.length) return null;
            if (update.metadata.content !== undefined && (typeof update.metadata.content !== "string"
                || Array.from(update.metadata.content).length > WORKBENCH_LIMITS.maxTextContentLength)) return null;
            if (update.metadata.fontSize !== undefined && (typeof update.metadata.fontSize !== "number"
                || !Number.isFinite(update.metadata.fontSize))) return null;
            if (update.metadata.rule !== undefined && !parseGraphRule(update.metadata.rule)) return null;
        }
    }
    return value as GraphPatch;
}

function parseToolProposalView(value: unknown): ToolProposalView | null {
    const r = record(value, ["id", "requestId", "batchId", "context", "origin", "patch"]);
    if (!r || !boundedId(r.id) || !boundedId(r.requestId) || !boundedId(r.batchId)
        || !parseProjectContext(r.context)
        || !["local", "assistant", "mcp"].includes(r.origin as string)) return null;
    const patch = parseGraphPatch(r.patch);
    if (!patch) return null;
    return { id: r.id, requestId: r.requestId, batchId: r.batchId, context: r.context as ProjectContext, origin: r.origin as ToolsOrigin, patch };
}

function parseToolDeliveryView(value: unknown): ToolDeliveryView | null {
    const r = record(value, ["requestId", "batchId", "context"]);
    return r && boundedId(r.requestId) && boundedId(r.batchId) && parseProjectContext(r.context)
        ? r as unknown as ToolDeliveryView : null;
}

export function parseToolsState(value: unknown): ToolsState | null {
    const r = record(value, ["revision", "documentRevision", "documentSession", "context", "policyRevision", "collaborationAllowed", "pending", "proposals", "delivery", "outputs", "exitBlocked"]);
    if (!r || !positive(r.revision) || !positive(r.documentRevision)
        || !(r.documentSession === null || text(r.documentSession, 256))
        || !(r.context === null || parseProjectContext(r.context))
        || !positive(r.policyRevision) || typeof r.collaborationAllowed !== "boolean"
        || !Array.isArray(r.pending) || r.pending.length > TOOLS_LIMITS.maxPending
        || !Array.isArray(r.proposals) || r.proposals.length > TOOLS_LIMITS.maxProposals
        || !(r.delivery === null || parseToolDeliveryView(r.delivery))
        || !Array.isArray(r.outputs) || r.outputs.length > TOOLS_LIMITS.maxOutputs
        || typeof r.exitBlocked !== "boolean") return null;
    const pending: ToolRequestView[] = [];
    for (const request of r.pending) {
        const parsed = parseToolRequestView(request);
        if (!parsed) return null;
        pending.push(parsed);
    }
    const proposals: ToolProposalView[] = [];
    for (const proposal of r.proposals) {
        const parsed = parseToolProposalView(proposal);
        if (!parsed) return null;
        proposals.push(parsed);
    }
    const outputs: ToolOutput[] = [];
    for (const output of r.outputs) {
        const parsed = parseToolOutput(output);
        if (!parsed) return null;
        outputs.push(parsed);
    }
    return {
        revision: r.revision, documentRevision: r.documentRevision,
        documentSession: r.documentSession as string | null,
        context: (r.context ?? null) as ProjectContext | null,
        policyRevision: r.policyRevision, collaborationAllowed: r.collaborationAllowed,
        pending, proposals,
        delivery: (r.delivery ?? null) as ToolDeliveryView | null,
        outputs, exitBlocked: r.exitBlocked,
    };
}

function parseReceipt(value: unknown): ToolsReceipt | null {
    const r = record(value, ["operation", "requestId", "context"]);
    const operations = ["set_collaboration", "request", "service", "reject", "approve", "dismiss", "acknowledge"];
    if (!r || !operations.includes(r.operation as string)
        || !(r.requestId === null || boundedId(r.requestId))
        || !(r.context === null || parseProjectContext(r.context))) return null;
    return r as unknown as ToolsReceipt;
}

function parseProjectDelivery(value: unknown): ToolsProjectDelivery | null {
    const r = record(value, ["requestId", "context", "projectJson", "beforeProjectJson"]);
    const projectText = (value: unknown): value is string =>
        typeof value === "string" && value.length > 0 && utf8ByteLength(value) <= WORKBENCH_LIMITS.maxProjectBytes;
    return r && boundedId(r.requestId) && parseProjectContext(r.context)
        && projectText(r.projectJson) && projectText(r.beforeProjectJson)
        ? r as unknown as ToolsProjectDelivery : null;
}

function parseReply(value: unknown): ToolsReply | null {
    const r = record(value, ["state", "receipt", "project"]);
    if (!r) return null;
    const state = parseToolsState(r.state);
    if (!state) return null;
    if (r.receipt !== null && !parseReceipt(r.receipt)) return null;
    if (r.project !== null && !parseProjectDelivery(r.project)) return null;
    return { state, receipt: (r.receipt ?? null) as ToolsReceipt | null, project: (r.project ?? null) as ToolsProjectDelivery | null };
}

export function parseToolsIncoming(value: unknown): ToolsIncomingMessage | null {
    const stateEvent = record(value, ["channel", "type", "session", "state"]);
    if (stateEvent && stateEvent.channel === TOOLS_CHANNEL && stateEvent.type === "state" && text(stateEvent.session, 256)) {
        const state = stateEvent.state === null ? null : parseToolsState(stateEvent.state);
        return stateEvent.state === null || state ? stateEvent as unknown as ToolsIncomingMessage : null;
    }
    const r = record(value, ["channel", "type", "session", "id", "result"]);
    if (!r || r.channel !== TOOLS_CHANNEL || r.type !== "reply" || !text(r.session, 256) || !positive(r.id)) return null;
    const result = record(r.result, r.result && typeof r.result === "object" && (r.result as Record<string, unknown>).ok === true ? ["ok", "reply"] : ["ok", "code"]);
    if (!result) return null;
    if (result.ok === false && errorCode(result.code)) return r as unknown as ToolsIncomingMessage;
    if (result.ok === true && parseReply(result.reply)) return r as unknown as ToolsIncomingMessage;
    return null;
}

// —— 出站命令构造与校验（本侧只发合法形状）——

function isToolCall(value: unknown): value is ToolCall {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const call = value as Record<string, unknown>;
    if (!record(call, ["name", "arguments"])) return false;
    const name = call.name;
    const args = call.arguments;
    if ((name === "read_graph" || name === "list_node_types")) {
        const r = record(args, ["context", "batchId"]);
        return !!r && (r.context === null || parseProjectContext(r.context) !== null) && boundedId(r.batchId) && !String(r.batchId).startsWith("host:");
    }
    if (name === "validate_patch" || name === "edit_graph") {
        const r = record(args, ["context", "batchId", "patch"]);
        return !!r && parseProjectContext(r.context) !== null && boundedId(r.batchId) && !String(r.batchId).startsWith("host:") && parseGraphPatch(r.patch) !== null;
    }
    return false;
}

export function isToolsCommand(value: unknown): value is ToolsCommand {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const command = value as Record<string, unknown>;
    switch (command.type) {
        case "state": return record(command, ["type"]) !== null;
        case "set_collaboration": return record(command, ["type", "context", "expectedPolicyRevision", "allowed"]) !== null
            && parseProjectContext(command.context) !== null && positive(command.expectedPolicyRevision) && typeof command.allowed === "boolean";
        case "request": return record(command, ["type", "clientRequestId", "call"]) !== null
            && boundedId(command.clientRequestId) && isToolCall(command.call);
        case "service": return record(command, ["type", "requestId", "expectedProjectRevision", "expectedContext", "projectJson"]) !== null
            && boundedId(command.requestId) && positive(command.expectedProjectRevision)
            && (command.expectedContext === null || parseProjectContext(command.expectedContext) !== null)
            && typeof command.projectJson === "string" && command.projectJson.length > 0
            && utf8ByteLength(command.projectJson) <= WORKBENCH_LIMITS.maxProjectBytes;
        case "reject": return record(command, ["type", "requestId", "code"]) !== null
            && boundedId(command.requestId) && (command.code === "editor_unavailable" || command.code === "stale_context");
        case "approve": return record(command, ["type", "clientRequestId", "proposalId", "context", "expectedPolicyRevision"]) !== null
            && boundedId(command.clientRequestId) && boundedId(command.proposalId)
            && parseProjectContext(command.context) !== null && positive(command.expectedPolicyRevision);
        case "dismiss": return record(command, ["type", "proposalId", "context"]) !== null
            && boundedId(command.proposalId) && parseProjectContext(command.context) !== null;
        case "acknowledge": return record(command, ["type", "requestId", "context"]) !== null
            && boundedId(command.requestId) && parseProjectContext(command.context) !== null;
        case "recover": return record(command, ["type", "requestId"]) !== null && boundedId(command.requestId);
        default: return false;
    }
}

export function makeToolsRequest(session: string, id: number, command: ToolsCommand): ToolsOutgoingMessage {
    return { channel: TOOLS_CHANNEL, type: "request", session, id, command };
}

export function sameProjectContext(a: ProjectContext | null, b: ProjectContext | null): boolean {
    return !!a && !!b && a.projectId === b.projectId && a.openGeneration === b.openGeneration && a.graphVersion === b.graphVersion;
}

export const WORKBENCH_TOOLS_IPC = 'prototype_workbench_tools';
export function parseToolsCommand(value: unknown): ToolsCommand | null {
    return isToolsCommand(value) ? value : null;
}

/** Validate both the wire shape and the receipt's relationship to this command. */
export function parseToolsResult(value: unknown, command: ToolsCommand): ToolsResultEnvelope | null {
    const incoming = parseToolsIncoming({ channel: TOOLS_CHANNEL, type: 'reply', session: 'validation', id: 1, result: value });
    if (!incoming || incoming.type !== 'reply') return null;
    const result = incoming.result;
    if (!result.ok) return result;
    const { state, receipt, project } = result.reply;
    const equal = (a: ProjectContext | null, b: ProjectContext | null) => a === null || b === null ? a === b : sameProjectContext(a, b);
    if (command.type === 'state') return receipt === null && project === null ? result : null;
    if (command.type === 'recover') {
        return receipt === null && project?.requestId === command.requestId && state.delivery?.requestId === command.requestId
            && equal(project.context, state.context) && equal(project.context, state.delivery.context) ? result : null;
    }
    if (!receipt || receipt.operation !== command.type) return null;
    if (command.type !== 'service' && project !== null) return null;
    switch (command.type) {
        case 'request': {
            const request = state.pending.find(item => item.id === receipt.requestId);
            return request && request.clientRequestId === command.clientRequestId && request.batchId === command.call.arguments.batchId
                && request.name === command.call.name && receipt.context === null ? result : null;
        }
        case 'approve': {
            const request = state.pending.find(item => item.id === receipt.requestId);
            return request && request.clientRequestId === command.clientRequestId && request.name === 'apply_proposal'
                && request.requiresEdit && equal(receipt.context, command.context) ? result : null;
        }
        case 'service': {
            const output = [...state.outputs].reverse().find(item => item.requestId === command.requestId);
            if (receipt.requestId !== command.requestId || !output || !equal(output.context, receipt.context)) return null;
            if (project !== null) return output.status === 'committed' && project.requestId === command.requestId
                && state.delivery?.requestId === command.requestId && state.delivery.batchId === output.batchId
                && equal(project.context, receipt.context) && equal(project.context, state.context)
                && equal(project.context, state.delivery.context) ? result : null;
            return ['read', 'valid', 'invalid', 'preview', 'rejected'].includes(output.status) ? result : null;
        }
        case 'acknowledge': return receipt.requestId === command.requestId && equal(receipt.context, command.context)
            && state.delivery === null && state.outputs.some(item => item.requestId === command.requestId && item.status === 'applied'
                && equal(item.context, command.context)) ? result : null;
        case 'reject': return receipt.requestId === command.requestId && receipt.context === null
            && state.outputs.some(item => item.requestId === command.requestId && item.status === 'rejected') ? result : null;
        case 'set_collaboration': case 'dismiss': return receipt.requestId === null && equal(receipt.context, command.context) ? result : null;
    }
}
