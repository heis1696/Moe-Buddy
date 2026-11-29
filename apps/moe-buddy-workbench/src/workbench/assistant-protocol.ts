// 内置助手控制协议（docs/GATEWAY.md「W2c 助手与 MCP 控制协议（2026-10-28，修订 3）」冻结形状）。
// 只做纯数据解析与出站命令构造，不接触 window/postMessage；channel 固定
// moe-workbench-assistant-v1，envelope 与工具桥一致：请求/回包携带会话与单调 id，
// 状态推送只带状态。所有消息按精确字段解析，null 必须显式传递，未知字段一律拒绝。
import { parseProjectContext, type ProjectContext } from "./generation-protocol";
import { TOOLS_ERROR_CODES, type ToolsErrorCode } from "./tools-protocol";

export type { ProjectContext };

export const ASSISTANT_CHANNEL = "moe-workbench-assistant-v1";
export const ASSISTANT_PROMPT_MAX = 4096;
export const ASSISTANT_MESSAGE_MAX = 8000;
export const ASSISTANT_MODEL_MAX = 256;
export const ASSISTANT_RUNS_MAX = 64;
export const ASSISTANT_PRESETS_MAX = 32;

// 错误码冻结：工具错误全集 + 助手专用封闭码。只能返回固定码。
export type AssistantErrorCode =
    | ToolsErrorCode
    | "stale_catalog" | "stale_binding" | "unsupported_preset" | "credential_unavailable"
    | "transmission_denied" | "run_unavailable" | "resource_busy";

export const ASSISTANT_ERROR_CODES: readonly AssistantErrorCode[] = [
    ...TOOLS_ERROR_CODES,
    "stale_catalog", "stale_binding", "unsupported_preset", "credential_unavailable",
    "transmission_denied", "run_unavailable", "resource_busy",
];

export type AssistantRunCode =
    | "provider_rejected" | "transport_unknown" | "source_changed" | "cancelled_locally"
    | "invalid_tool" | "limit_reached" | "start_failed" | "editor_unavailable";
export const ASSISTANT_RUN_CODES: readonly AssistantRunCode[] = [
    "provider_rejected", "transport_unknown", "source_changed", "cancelled_locally",
    "invalid_tool", "limit_reached", "start_failed", "editor_unavailable",
];

export type AssistantRunStatus = "queued" | "running" | "waiting_tools" | "succeeded" | "failed" | "cancelled" | "unknown";
export type AssistantDelivery = "not_sent" | "unconfirmed" | "response_received";

export type AssistantPreset = {
    id: string; label: string; protocol: string; endpoint: string;
    defaultModel: string; credentialAvailable: boolean; supported: boolean;
};
export type AssistantBinding = {
    context: ProjectContext; presetId: string; model: string; endpoint: string;
    catalogRevision: number; transmissionAllowed: boolean;
};
export type AssistantRun = {
    id: string; requestId: string; revision: number; source: ProjectContext | null;
    presetId: string; model: string; status: AssistantRunStatus;
    delivery: AssistantDelivery; resourceBusy: boolean; acknowledged: boolean;
    message: string | null; code: AssistantRunCode | null;
};
export type AssistantState = {
    revision: number; documentRevision: number; documentSession: string | null;
    context: ProjectContext | null; catalogRevision: number; presets: AssistantPreset[];
    bindingRevision: number; binding: AssistantBinding | null;
    runs: AssistantRun[]; activeResources: number; exitBlocked: boolean;
};
export type AssistantCommand =
    | { type: "state" }
    | { type: "authorize"; context: ProjectContext; catalogRevision: number;
        expectedBindingRevision: number; presetId: string; model: string }
    | { type: "revoke"; context: ProjectContext; expectedBindingRevision: number }
    | { type: "submit"; context: ProjectContext; catalogRevision: number;
        bindingRevision: number; requestId: string; prompt: string }
    | { type: "cancel" | "acknowledge"; runId: string; expectedRunRevision: number };
export type AssistantReceiptOperation = Exclude<AssistantCommand["type"], "state">;
export type AssistantReceipt = {
    operation: AssistantReceiptOperation;
    requestId: string | null; runId: string | null;
};
export type AssistantReply = { state: AssistantState; receipt: AssistantReceipt | null };
export type AssistantResultEnvelope = { ok: true; reply: AssistantReply } | { ok: false; code: AssistantErrorCode };

export type AssistantIncomingMessage =
    | { channel: typeof ASSISTANT_CHANNEL; type: "reply"; session: string; id: number; result: AssistantResultEnvelope }
    | { channel: typeof ASSISTANT_CHANNEL; type: "state"; session: string; state: AssistantState | null };
export type AssistantOutgoingMessage =
    { channel: typeof ASSISTANT_CHANNEL; type: "request"; session: string; id: number; command: AssistantCommand };

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const PROMPT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const STATUSES: readonly string[] = ["queued", "running", "waiting_tools", "succeeded", "failed", "cancelled", "unknown"];
const DELIVERIES: readonly string[] = ["not_sent", "unconfirmed", "response_received"];

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const r = value as Record<string, unknown>;
    return Object.keys(r).length === keys.length && keys.every((key) => Object.hasOwn(r, key)) ? r : null;
}
function positive(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function boundedId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value); }
function unicodeLength(value: string): number { return Array.from(value).length; }
function text(value: unknown, max: number): value is string {
    return typeof value === "string" && unicodeLength(value) <= max && value.trim().length > 0 && !CONTROL.test(value);
}
/** 模型正文允许普通换行/制表，但不接受 NUL 与其余控制字符。 */
function messageText(value: unknown): value is string {
    return typeof value === "string" && unicodeLength(value) <= ASSISTANT_MESSAGE_MAX && value.trim().length > 0 && !PROMPT_CONTROL.test(value);
}
function isRunCode(value: unknown): value is AssistantRunCode { return (ASSISTANT_RUN_CODES as readonly string[]).includes(value as string); }
function isErrorCode(value: unknown): value is AssistantErrorCode { return (ASSISTANT_ERROR_CODES as readonly string[]).includes(value as string); }

/** 指令为 1–4096 Unicode 字符，允许普通多行/制表，空白指令拒绝。 */
export function isValidAssistantPrompt(value: unknown): value is string {
    return typeof value === "string" && unicodeLength(value) >= 1 && unicodeLength(value) <= ASSISTANT_PROMPT_MAX
        && value.trim().length > 0 && !PROMPT_CONTROL.test(value);
}
/** 模型名与宿主一致：1–256 Unicode 字符、非空白、不含控制字符（不隐式去空白）。 */
export function isValidAssistantModel(value: unknown): value is string {
    return typeof value === "string" && unicodeLength(value) >= 1 && unicodeLength(value) <= ASSISTANT_MODEL_MAX
        && value.trim().length > 0 && !CONTROL.test(value);
}

function parsePreset(value: unknown): AssistantPreset | null {
    const r = record(value, ["id", "label", "protocol", "endpoint", "defaultModel", "credentialAvailable", "supported"]);
    return r && boundedId(r.id) && text(r.label, 256) && text(r.protocol, 64) && text(r.endpoint, 2048)
        && text(r.defaultModel, 256) && typeof r.credentialAvailable === "boolean" && typeof r.supported === "boolean"
        ? r as unknown as AssistantPreset : null;
}
function parseBinding(value: unknown): AssistantBinding | null {
    const r = record(value, ["context", "presetId", "model", "endpoint", "catalogRevision", "transmissionAllowed"]);
    return r && parseProjectContext(r.context) && boundedId(r.presetId) && isValidAssistantModel(r.model)
        && text(r.endpoint, 2048) && positive(r.catalogRevision) && typeof r.transmissionAllowed === "boolean"
        ? r as unknown as AssistantBinding : null;
}
function parseRun(value: unknown): AssistantRun | null {
    const r = record(value, ["id", "requestId", "revision", "source", "presetId", "model", "status", "delivery", "resourceBusy", "acknowledged", "message", "code"]);
    if (!r || !boundedId(r.id) || !boundedId(r.requestId) || !positive(r.revision)
        || !(r.source === null || parseProjectContext(r.source) !== null)
        || !boundedId(r.presetId) || !isValidAssistantModel(r.model)
        || !STATUSES.includes(r.status as string) || !DELIVERIES.includes(r.delivery as string)
        || typeof r.resourceBusy !== "boolean" || typeof r.acknowledged !== "boolean"
        || !(r.message === null || messageText(r.message))
        || !(r.code === null || isRunCode(r.code))) return null;
    return r as unknown as AssistantRun;
}

export function parseAssistantState(value: unknown): AssistantState | null {
    const r = record(value, ["revision", "documentRevision", "documentSession", "context", "catalogRevision", "presets", "bindingRevision", "binding", "runs", "activeResources", "exitBlocked"]);
    if (!r || !positive(r.revision) || !positive(r.documentRevision)
        || !(r.documentSession === null || text(r.documentSession, 256))
        || !(r.context === null || parseProjectContext(r.context) !== null)
        || !positive(r.catalogRevision) || !Array.isArray(r.presets) || r.presets.length > ASSISTANT_PRESETS_MAX
        || !positive(r.bindingRevision) || !(r.binding === null || parseBinding(r.binding) !== null)
        || !Array.isArray(r.runs) || r.runs.length > ASSISTANT_RUNS_MAX
        || !Number.isSafeInteger(r.activeResources) || (r.activeResources as number) < 0 || (r.activeResources as number) > 4
        || typeof r.exitBlocked !== "boolean") return null;
    const presets: AssistantPreset[] = [];
    for (const preset of r.presets) {
        const parsed = parsePreset(preset);
        if (!parsed) return null;
        presets.push(parsed);
    }
    const runs: AssistantRun[] = [];
    for (const run of r.runs) {
        const parsed = parseRun(run);
        if (!parsed) return null;
        runs.push(parsed);
    }
    return {
        revision: r.revision, documentRevision: r.documentRevision,
        documentSession: r.documentSession as string | null,
        context: (r.context ?? null) as ProjectContext | null,
        catalogRevision: r.catalogRevision, presets,
        bindingRevision: r.bindingRevision,
        binding: (r.binding ?? null) as AssistantBinding | null,
        runs, activeResources: r.activeResources as number, exitBlocked: r.exitBlocked,
    };
}

function parseReceipt(value: unknown): AssistantReceipt | null {
    const r = record(value, ["operation", "requestId", "runId"]);
    const operations: readonly string[] = ["authorize", "revoke", "submit", "cancel", "acknowledge"];
    return r && operations.includes(r.operation as string)
        && (r.requestId === null || boundedId(r.requestId))
        && (r.runId === null || boundedId(r.runId))
        ? r as unknown as AssistantReceipt : null;
}
function parseReply(value: unknown): AssistantReply | null {
    const r = record(value, ["state", "receipt"]);
    if (!r) return null;
    const state = parseAssistantState(r.state);
    if (!state) return null;
    if (r.receipt !== null && !parseReceipt(r.receipt)) return null;
    return { state, receipt: (r.receipt ?? null) as AssistantReceipt | null };
}

export function parseAssistantIncoming(value: unknown): AssistantIncomingMessage | null {
    const stateEvent = record(value, ["channel", "type", "session", "state"]);
    if (stateEvent && stateEvent.channel === ASSISTANT_CHANNEL && stateEvent.type === "state" && text(stateEvent.session, 256)) {
        const state = stateEvent.state === null ? null : parseAssistantState(stateEvent.state);
        return stateEvent.state === null || state ? stateEvent as unknown as AssistantIncomingMessage : null;
    }
    const r = record(value, ["channel", "type", "session", "id", "result"]);
    if (!r || r.channel !== ASSISTANT_CHANNEL || r.type !== "reply" || !text(r.session, 256) || !positive(r.id)) return null;
    const result = record(r.result, r.result && typeof r.result === "object" && (r.result as Record<string, unknown>).ok === true ? ["ok", "reply"] : ["ok", "code"]);
    if (!result) return null;
    if (result.ok === false && isErrorCode(result.code)) return r as unknown as AssistantIncomingMessage;
    if (result.ok === true && parseReply(result.reply)) return r as unknown as AssistantIncomingMessage;
    return null;
}

// —— 出站命令构造与校验（本侧只发合法形状）——

export function isAssistantCommand(value: unknown): value is AssistantCommand {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const command = value as Record<string, unknown>;
    switch (command.type) {
        case "state": return record(command, ["type"]) !== null;
        case "authorize": return record(command, ["type", "context", "catalogRevision", "expectedBindingRevision", "presetId", "model"]) !== null
            && parseProjectContext(command.context) !== null && positive(command.catalogRevision)
            && positive(command.expectedBindingRevision) && boundedId(command.presetId)
            && isValidAssistantModel(command.model);
        case "revoke": return record(command, ["type", "context", "expectedBindingRevision"]) !== null
            && parseProjectContext(command.context) !== null && positive(command.expectedBindingRevision);
        case "submit": return record(command, ["type", "context", "catalogRevision", "bindingRevision", "requestId", "prompt"]) !== null
            && parseProjectContext(command.context) !== null && positive(command.catalogRevision)
            && positive(command.bindingRevision) && boundedId(command.requestId) && isValidAssistantPrompt(command.prompt);
        case "cancel": case "acknowledge": return record(command, ["type", "runId", "expectedRunRevision"]) !== null
            && boundedId(command.runId) && positive(command.expectedRunRevision);
        default: return false;
    }
}

export function makeAssistantRequest(session: string, id: number, command: AssistantCommand): AssistantOutgoingMessage {
    return { channel: ASSISTANT_CHANNEL, type: "request", session, id, command };
}

export function sameAssistantContext(a: ProjectContext | null, b: ProjectContext | null): boolean {
    return !!a && !!b && a.projectId === b.projectId && a.openGeneration === b.openGeneration && a.graphVersion === b.graphVersion;
}
/** 同项目/打开代际即可判断“同一画布的更早版本”，与图版本无关。 */
export function sameAssistantCanvas(a: ProjectContext | null, b: ProjectContext | null): boolean {
    return !!a && !!b && a.projectId === b.projectId && a.openGeneration === b.openGeneration;
}
