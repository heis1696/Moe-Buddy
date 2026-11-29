// MCP 控制协议（docs/GATEWAY.md「W2c 助手与 MCP 控制协议（2026-10-28，修订 3）」冻结形状）。
// 只做纯数据解析与出站命令构造，不接触网络；channel 固定 moe-workbench-mcp-v1。
// 状态投影与通知绝不携带 Bearer token；口令只在 start 成功回包或显式 connection
// 读取中出现。命令、嵌套字段与回包逐层拒绝未知字段，null 必须显式传递。
import { parseProjectContext, type ProjectContext } from "./generation-protocol";
import { TOOLS_ERROR_CODES, type ToolsErrorCode } from "./tools-protocol";

export type { ProjectContext };

export const MCP_CHANNEL = "moe-workbench-mcp-v1";
export const MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export type McpErrorCode = ToolsErrorCode | "stale_control" | "server_unavailable" | "resource_busy" | "start_failed";
export const MCP_ERROR_CODES: readonly McpErrorCode[] = [
    ...TOOLS_ERROR_CODES,
    "stale_control", "server_unavailable", "resource_busy", "start_failed",
];

export type McpState = {
    revision: number; controlRevision: number; documentRevision: number; documentSession: string | null;
    context: ProjectContext | null; enabled: boolean; serverId: string | null; endpoint: string | null;
    clientConnected: boolean; activeResources: number; exitBlocked: boolean;
};
export type McpConnection = { serverId: string; endpoint: string; token: string; protocolVersion: typeof MCP_PROTOCOL_VERSION };
export type McpCommand =
    | { type: "state" }
    | { type: "start"; context: ProjectContext; expectedControlRevision: number }
    | { type: "stop"; expectedControlRevision: number }
    | { type: "connection" };
export type McpReceipt = { operation: "start" | "stop"; serverId: string | null };
export type McpReply = { state: McpState; receipt: McpReceipt | null; connection: McpConnection | null };
export type McpResultEnvelope = { ok: true; reply: McpReply } | { ok: false; code: McpErrorCode };

export type McpIncomingMessage =
    | { channel: typeof MCP_CHANNEL; type: "reply"; session: string; id: number; result: McpResultEnvelope }
    | { channel: typeof MCP_CHANNEL; type: "state"; session: string; state: McpState | null };
export type McpOutgoingMessage = { channel: typeof MCP_CHANNEL; type: "request"; session: string; id: number; command: McpCommand };

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const r = value as Record<string, unknown>;
    return Object.keys(r).length === keys.length && keys.every((key) => Object.hasOwn(r, key)) ? r : null;
}
function positive(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function boundedId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value); }
function text(value: unknown, max: number): value is string {
    return typeof value === "string" && Array.from(value).length <= max && value.trim().length > 0 && !CONTROL.test(value);
}
function isErrorCode(value: unknown): value is McpErrorCode { return (MCP_ERROR_CODES as readonly string[]).includes(value as string); }

const STATE_KEYS = ["revision", "controlRevision", "documentRevision", "documentSession", "context", "enabled", "serverId", "endpoint", "clientConnected", "activeResources", "exitBlocked"] as const;

export function parseMcpState(value: unknown): McpState | null {
    const r = record(value, STATE_KEYS);
    if (!r || !positive(r.revision) || !positive(r.controlRevision) || !positive(r.documentRevision)
        || !(r.documentSession === null || text(r.documentSession, 256))
        || !(r.context === null || parseProjectContext(r.context) !== null)
        || typeof r.enabled !== "boolean"
        || !(r.serverId === null || boundedId(r.serverId))
        || !(r.endpoint === null || text(r.endpoint, 2048))
        || typeof r.clientConnected !== "boolean"
        || !Number.isSafeInteger(r.activeResources) || (r.activeResources as number) < 0 || (r.activeResources as number) > 4
        || typeof r.exitBlocked !== "boolean") return null;
    return {
        revision: r.revision, controlRevision: r.controlRevision, documentRevision: r.documentRevision,
        documentSession: r.documentSession as string | null,
        context: (r.context ?? null) as ProjectContext | null,
        enabled: r.enabled, serverId: r.serverId as string | null, endpoint: r.endpoint as string | null,
        clientConnected: r.clientConnected, activeResources: r.activeResources as number, exitBlocked: r.exitBlocked,
    };
}

export function parseMcpConnection(value: unknown): McpConnection | null {
    const r = record(value, ["serverId", "endpoint", "token", "protocolVersion"]);
    return r && boundedId(r.serverId) && text(r.endpoint, 2048) && text(r.token, 512)
        && r.protocolVersion === MCP_PROTOCOL_VERSION
        ? r as unknown as McpConnection : null;
}

function parseReceipt(value: unknown): McpReceipt | null {
    const r = record(value, ["operation", "serverId"]);
    return r && (r.operation === "start" || r.operation === "stop")
        && (r.serverId === null || boundedId(r.serverId))
        ? { operation: r.operation, serverId: r.serverId as string | null } : null;
}

function parseReply(value: unknown): McpReply | null {
    const r = record(value, ["state", "receipt", "connection"]);
    if (!r) return null;
    const state = parseMcpState(r.state);
    if (!state) return null;
    const receipt = r.receipt === null ? null : parseReceipt(r.receipt);
    const connection = r.connection === null ? null : parseMcpConnection(r.connection);
    if ((r.receipt !== null && !receipt) || (r.connection !== null && !connection)) return null;
    if (connection && (connection.serverId !== state.serverId || connection.endpoint !== state.endpoint)) return null;
    return { state, receipt, connection };
}

/**
 * 按命令语义核对回包：state/connection 的 receipt 必须为 null，且 state 不得带口令；
 * start/stop 的 receipt.operation 必须匹配，start 的 serverId 必须非 null 且与 state 一致。
 * 语义错误返回 null，由控制器按协议未知失败封闭。
 */
export function parseMcpResult(value: unknown, command: McpCommand): McpResultEnvelope | null {
    if (record(value, ["ok", "code"]) && (value as Record<string, unknown>).ok === false) {
        const code = (value as Record<string, unknown>).code;
        return isErrorCode(code) ? { ok: false, code } : null;
    }
    const r = record(value, ["ok", "reply"]);
    if (!r || r.ok !== true) return null;
    const reply = parseReply(r.reply);
    if (!reply) return null;
    const { state, receipt, connection } = reply;
    if (command.type === "state" || command.type === "connection") {
        if (receipt !== null) return null;
        if (command.type === "state" && connection !== null) return null;
        return { ok: true, reply };
    }
    if (!receipt || receipt.operation !== command.type) return null;
    if (command.type === "stop") {
        if (connection !== null) return null;
    } else if (receipt.serverId === null || receipt.serverId !== state.serverId
        || (connection !== null && connection.serverId !== receipt.serverId)) {
        return null;
    }
    return { ok: true, reply };
}

export function parseMcpIncoming(value: unknown): McpIncomingMessage | null {
    const stateEvent = record(value, ["channel", "type", "session", "state"]);
    if (stateEvent && stateEvent.channel === MCP_CHANNEL && stateEvent.type === "state" && text(stateEvent.session, 256)) {
        const state = stateEvent.state === null ? null : parseMcpState(stateEvent.state);
        return stateEvent.state === null || state ? stateEvent as unknown as McpIncomingMessage : null;
    }
    const r = record(value, ["channel", "type", "session", "id", "result"]);
    if (!r || r.channel !== MCP_CHANNEL || r.type !== "reply" || !text(r.session, 256) || !positive(r.id)) return null;
    const result = r.result;
    if (!record(result, result && typeof result === "object" && (result as Record<string, unknown>).ok === true ? ["ok", "reply"] : ["ok", "code"])) return null;
    if ((result as Record<string, unknown>).ok === false && !isErrorCode((result as Record<string, unknown>).code)) return null;
    if ((result as Record<string, unknown>).ok === true && !parseReply((result as Record<string, unknown>).reply)) return null;
    return r as unknown as McpIncomingMessage;
}

export function isMcpCommand(value: unknown): value is McpCommand {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const command = value as Record<string, unknown>;
    switch (command.type) {
        case "state": case "connection": return record(command, ["type"]) !== null;
        case "start": return record(command, ["type", "context", "expectedControlRevision"]) !== null
            && parseProjectContext(command.context) !== null && positive(command.expectedControlRevision);
        case "stop": return record(command, ["type", "expectedControlRevision"]) !== null && positive(command.expectedControlRevision);
        default: return false;
    }
}

export function makeMcpRequest(session: string, id: number, command: McpCommand): McpOutgoingMessage {
    return { channel: MCP_CHANNEL, type: "request", session, id, command };
}
