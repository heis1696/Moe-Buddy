export const GENERATION_CHANNEL = "moe-workbench-generation-v1";

export type GenerationPurpose = "image" | "video";
export type ProjectContext = { projectId: string; openGeneration: number; graphVersion: number };
export type PresetSummary = {
    id: string; label: string; protocol: string; endpoint: string; defaultModel: string;
    credentialAvailable: boolean; supportedPurposes: GenerationPurpose[];
};
export type BindingView = {
    purpose: GenerationPurpose; presetId: string; model: string; bindingRevision: number;
    catalogRevision: number; transmissionAllowed: boolean;
};
export type TaskView = {
    id: string; requestId: string; revision: number; source: ProjectContext; sourceNodeId: string | null;
    purpose: GenerationPurpose; presetId: string; model: string; bindingRevision: number;
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown";
    delivery: "not_sent" | "unconfirmed" | "response_received"; progress: number | null;
    resourceBusy: boolean; canRefresh: boolean; resultAvailable: boolean; acknowledged: boolean;
    code: "cancelled_locally" | "source_changed" | "provider_rejected" | "transport_unknown" | "invalid_media" | "capacity_exceeded" | "start_failed" | null;
};
export type GenerationState = {
    revision: number; context: ProjectContext | null; catalogRevision: number; documentRevision: number;
    documentSession: string | null; bindingEpochs: { image: number; video: number };
    presets: PresetSummary[]; bindings: BindingView[]; tasks: TaskView[]; exitBlocked: boolean; activeResources: number;
};
export type GenerationCommand =
    | { type: "state" }
    | { type: "sync_project"; expectedProjectRevision: number; expectedContext: ProjectContext | null; projectJson: string }
    | { type: "authorize"; context: ProjectContext; catalogRevision: number; expectedBindingRevision: number; presetId: string; purpose: GenerationPurpose; model: string }
    | { type: "revoke"; context: ProjectContext; purpose: GenerationPurpose; expectedBindingRevision: number }
    | { type: "submit"; context: ProjectContext; bindingRevision: number; requestId: string; purpose: GenerationPurpose; sourceNodeId: string | null; prompt: string; size: string; seconds: number | null }
    | { type: "cancel" | "refresh" | "acknowledge"; taskId: string; expectedTaskRevision: number }
    | { type: "result"; context: ProjectContext; taskId: string; expectedTaskRevision: number }
    | { type: "adopt_result"; context: ProjectContext; taskId: string; expectedTaskRevision: number; naturalWidth: number; naturalHeight: number; position: { x: number; y: number } }
    | { type: "read_project"; context: ProjectContext };
export type GenerationReceipt = {
    operation: Exclude<GenerationCommand["type"], "state" | "result" | "read_project">;
    context: ProjectContext | null; taskId: string | null; requestId: string | null;
};
export type GenerationResult = { taskId: string; source: ProjectContext; purpose: GenerationPurpose; mimeType: string; bytes: number; dataUrl: string };
export type GenerationProject = { context: ProjectContext; projectJson: string };
export type GenerationReply = { state: GenerationState; receipt: GenerationReceipt | null; result: GenerationResult | null; project: GenerationProject | null };
export type GenerationErrorCode =
    | "invalid_command" | "invalid_reply" | "bridge_unavailable" | "bridge_busy" | "stale_session" | "unknown_result" | "request_timeout"
    | "stale_context" | "stale_catalog" | "stale_binding" | "stale_task" | "invalid_project" | "invalid_parameters" | "unsupported_preset"
    | "credential_unavailable" | "transmission_denied" | "capacity_exceeded" | "duplicate_request" | "task_unavailable" | "result_unavailable"
    | "resource_busy" | "exit_in_progress";
export type GenerationResultEnvelope = { ok: true; reply: GenerationReply } | { ok: false; code: GenerationErrorCode };
export type GenerationIncomingMessage = { channel: typeof GENERATION_CHANNEL; type: "reply"; session: string; id: number; result: GenerationResultEnvelope }
    | { channel: typeof GENERATION_CHANNEL; type: "state"; session: string; state: GenerationState | null };
export type GenerationOutgoingMessage = { channel: typeof GENERATION_CHANNEL; type: "request"; session: string; id: number; command: GenerationCommand };

const ERROR_CODES: readonly string[] = [
    "invalid_command", "invalid_reply", "bridge_unavailable", "bridge_busy", "stale_session", "unknown_result", "request_timeout",
    "stale_context", "stale_catalog", "stale_binding", "stale_task", "invalid_project", "invalid_parameters", "unsupported_preset",
    "credential_unavailable", "transmission_denied", "capacity_exceeded", "duplicate_request", "task_unavailable", "result_unavailable",
    "resource_busy", "exit_in_progress",
];
const TASK_CODES: readonly string[] = ["cancelled_locally", "source_changed", "provider_rejected", "transport_unknown", "invalid_media", "capacity_exceeded", "start_failed"];
const PURPOSES: readonly string[] = ["image", "video"];
const CONTROL = /[\u0000-\u001f\u007f]/;

function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const r = value as Record<string, unknown>;
    return Object.keys(r).length === keys.length && keys.every((key) => Object.hasOwn(r, key)) ? r : null;
}
function positive(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function boundedId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(value); }
function text(value: unknown, max: number, allowEmpty = false): value is string { return typeof value === "string" && Array.from(value).length <= max && (allowEmpty || value.length > 0) && !CONTROL.test(value); }
function unicodeLength(value: string): number { return Array.from(value).length; }
function utf8ByteLength(value: string): number {
    let bytes = 0;
    for (const char of value) {
        const point = char.codePointAt(0)!;
        bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    }
    return bytes;
}
function purpose(value: unknown): value is GenerationPurpose { return PURPOSES.includes(value as string); }
function parsePrompt(value: unknown): value is string {
    return typeof value === "string" && unicodeLength(value) >= 1 && unicodeLength(value) <= 4096 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

export function isGenerationCommand(value: unknown): value is GenerationCommand {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const command = value as Record<string, unknown>;
    switch (command.type) {
        case "state": return record(command, ["type"]) !== null;
        case "sync_project": return record(command, ["type", "expectedProjectRevision", "expectedContext", "projectJson"]) !== null
            && positive(command.expectedProjectRevision) && (command.expectedContext === null || parseProjectContext(command.expectedContext) !== null)
            && typeof command.projectJson === "string" && command.projectJson.length > 0 && utf8ByteLength(command.projectJson) <= 96 * 1024 * 1024;
        case "authorize": return record(command, ["type", "context", "catalogRevision", "expectedBindingRevision", "presetId", "purpose", "model"]) !== null
            && parseProjectContext(command.context) !== null && positive(command.catalogRevision) && positive(command.expectedBindingRevision)
            && boundedId(command.presetId) && purpose(command.purpose) && text(command.model, 256) && unicodeLength(command.model as string) <= 256;
        case "revoke": return record(command, ["type", "context", "purpose", "expectedBindingRevision"]) !== null
            && parseProjectContext(command.context) !== null && purpose(command.purpose) && positive(command.expectedBindingRevision);
        case "submit": return record(command, ["type", "context", "bindingRevision", "requestId", "purpose", "sourceNodeId", "prompt", "size", "seconds"]) !== null
            && parseProjectContext(command.context) !== null && positive(command.bindingRevision) && boundedId(command.requestId) && purpose(command.purpose)
            && (command.sourceNodeId === null || boundedId(command.sourceNodeId))
            && parsePrompt(command.prompt)
            && (command.purpose === "image" ? ["1024x1024", "1536x1024", "1024x1536"].includes(command.size as string) && command.seconds === null
                : ["1280x720", "720x1280"].includes(command.size as string) && [4, 8, 12].includes(command.seconds as number));
        case "cancel": case "refresh": case "acknowledge": return record(command, ["type", "taskId", "expectedTaskRevision"]) !== null
            && boundedId(command.taskId) && positive(command.expectedTaskRevision);
        case "result": return record(command, ["type", "context", "taskId", "expectedTaskRevision"]) !== null
            && parseProjectContext(command.context) !== null && boundedId(command.taskId) && positive(command.expectedTaskRevision);
        case "adopt_result": {
            const position = record(command.position, ["x", "y"]);
            return record(command, ["type", "context", "taskId", "expectedTaskRevision", "naturalWidth", "naturalHeight", "position"]) !== null
                && parseProjectContext(command.context) !== null && boundedId(command.taskId) && positive(command.expectedTaskRevision)
                && Number.isInteger(command.naturalWidth) && (command.naturalWidth as number) >= 1 && (command.naturalWidth as number) <= 100_000
                && Number.isInteger(command.naturalHeight) && (command.naturalHeight as number) >= 1 && (command.naturalHeight as number) <= 100_000
                && position !== null && typeof position.x === "number" && Number.isFinite(position.x) && Math.abs(position.x) <= 1_000_000
                && typeof position.y === "number" && Number.isFinite(position.y) && Math.abs(position.y) <= 1_000_000;
        }
        case "read_project": return record(command, ["type", "context"]) !== null && parseProjectContext(command.context) !== null;
        default: return false;
    }
}

export function parseProjectContext(value: unknown): ProjectContext | null {
    const r = record(value, ["projectId", "openGeneration", "graphVersion"]);
    return r && boundedId(r.projectId) && positive(r.openGeneration) && positive(r.graphVersion)
        ? { projectId: r.projectId, openGeneration: r.openGeneration, graphVersion: r.graphVersion } : null;
}
function parsePreset(value: unknown): PresetSummary | null {
    const r = record(value, ["id", "label", "protocol", "endpoint", "defaultModel", "credentialAvailable", "supportedPurposes"]);
    if (!r || !boundedId(r.id) || !text(r.label, 256) || !text(r.protocol, 64) || !text(r.endpoint, 2048) || !text(r.defaultModel, 256)
        || typeof r.credentialAvailable !== "boolean" || !Array.isArray(r.supportedPurposes)
        || r.supportedPurposes.some((p) => !purpose(p)) || new Set(r.supportedPurposes).size !== r.supportedPurposes.length) return null;
    return { id: r.id, label: r.label, protocol: r.protocol, endpoint: r.endpoint, defaultModel: r.defaultModel,
        credentialAvailable: r.credentialAvailable, supportedPurposes: r.supportedPurposes as GenerationPurpose[] };
}
function parseBinding(value: unknown): BindingView | null {
    const r = record(value, ["purpose", "presetId", "model", "bindingRevision", "catalogRevision", "transmissionAllowed"]);
    return r && purpose(r.purpose) && boundedId(r.presetId) && text(r.model, 256) && positive(r.bindingRevision)
        && positive(r.catalogRevision) && typeof r.transmissionAllowed === "boolean"
        ? r as unknown as BindingView : null;
}
function parseTask(value: unknown): TaskView | null {
    const keys = ["id", "requestId", "revision", "source", "sourceNodeId", "purpose", "presetId", "model", "bindingRevision", "status", "delivery", "progress", "resourceBusy", "canRefresh", "resultAvailable", "acknowledged", "code"];
    const r = record(value, keys);
    if (!r || !boundedId(r.id) || !boundedId(r.requestId) || !positive(r.revision) || !parseProjectContext(r.source)
        || !(r.sourceNodeId === null || boundedId(r.sourceNodeId)) || !purpose(r.purpose) || !boundedId(r.presetId) || !text(r.model, 256)
        || !positive(r.bindingRevision) || !["queued", "running", "succeeded", "failed", "cancelled", "unknown"].includes(r.status as string)
        || !["not_sent", "unconfirmed", "response_received"].includes(r.delivery as string)
        || !(r.progress === null || (typeof r.progress === "number" && Number.isFinite(r.progress) && r.progress >= 0 && r.progress <= 100))
        || typeof r.resourceBusy !== "boolean" || typeof r.canRefresh !== "boolean" || typeof r.resultAvailable !== "boolean" || typeof r.acknowledged !== "boolean"
        || !(r.code === null || TASK_CODES.includes(r.code as string))) return null;
    return { ...r, source: r.source as ProjectContext } as TaskView;
}
export function parseGenerationState(value: unknown): GenerationState | null {
    const r = record(value, ["revision", "context", "catalogRevision", "documentRevision", "documentSession", "bindingEpochs", "presets", "bindings", "tasks", "exitBlocked", "activeResources"]);
    if (!r || !positive(r.revision) || !(r.context === null || parseProjectContext(r.context)) || !positive(r.catalogRevision)
        || !positive(r.documentRevision) || !(r.documentSession === null || text(r.documentSession, 256))
        || !record(r.bindingEpochs, ["image", "video"]) || !positive((r.bindingEpochs as Record<string, unknown>).image) || !positive((r.bindingEpochs as Record<string, unknown>).video)
        || !Array.isArray(r.presets) || !Array.isArray(r.bindings) || !Array.isArray(r.tasks)
        || typeof r.exitBlocked !== "boolean" || !Number.isSafeInteger(r.activeResources) || (r.activeResources as number) < 0) return null;
    const presets = r.presets.map(parsePreset); const bindings = r.bindings.map(parseBinding); const tasks = r.tasks.map(parseTask);
    if (presets.some((v) => !v) || bindings.some((v) => !v) || tasks.some((v) => !v)) return null;
    return { ...r, context: r.context as ProjectContext | null, bindingEpochs: r.bindingEpochs as GenerationState["bindingEpochs"], presets: presets as PresetSummary[], bindings: bindings as BindingView[], tasks: tasks as TaskView[] } as GenerationState;
}
function parseReceipt(value: unknown): GenerationReceipt | null {
    const r = record(value, ["operation", "context", "taskId", "requestId"]);
    const operations = ["attach", "sync_project", "authorize", "revoke", "submit", "cancel", "refresh", "acknowledge", "adopt_result"];
    if (!r || !operations.includes(r.operation as string) || !(r.context === null || parseProjectContext(r.context))
        || !(r.taskId === null || boundedId(r.taskId)) || !(r.requestId === null || boundedId(r.requestId))) return null;
    return r as unknown as GenerationReceipt;
}
function parseResult(value: unknown): GenerationResult | null {
    const r = record(value, ["taskId", "source", "purpose", "mimeType", "bytes", "dataUrl"]);
    const imageMimes = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"];
    const videoMimes = ["video/mp4", "video/webm", "video/ogg"];
    if (!r || !boundedId(r.taskId) || !parseProjectContext(r.source) || !purpose(r.purpose) || !text(r.mimeType, 128)
        || !Number.isSafeInteger(r.bytes) || (r.bytes as number) < 1 || (r.bytes as number) > (r.purpose === "image" ? 12 * 1024 * 1024 : 32 * 1024 * 1024) || !text(r.dataUrl, 50_000_000)
        || !/^data:[^,]+;base64,[A-Za-z0-9+/]+=*$/.test(r.dataUrl as string)
        || r.dataUrl.slice(0, (r.dataUrl as string).indexOf(";")).slice(5) !== r.mimeType
        || !(r.purpose === "image" ? imageMimes : videoMimes).includes(r.mimeType as string)) return null;
    const encoded = (r.dataUrl as string).slice((r.dataUrl as string).indexOf(",") + 1);
    const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    const decodedBytes = Math.floor(encoded.length * 3 / 4) - padding;
    if (decodedBytes !== r.bytes || decodedBytes > (r.purpose === "image" ? 12 * 1024 * 1024 : 32 * 1024 * 1024)) return null;
    return { ...r, source: r.source as ProjectContext } as GenerationResult;
}
function parseProject(value: unknown): GenerationProject | null {
    const r = record(value, ["context", "projectJson"]);
    return r && parseProjectContext(r.context) && typeof r.projectJson === "string" && r.projectJson.length > 0 && utf8ByteLength(r.projectJson) <= 96 * 1024 * 1024
        ? r as unknown as GenerationProject : null;
}
function parseReply(value: unknown): GenerationReply | null {
    const r = record(value, ["state", "receipt", "result", "project"]);
    if (!r) return null;
    const state = parseGenerationState(r.state); const receipt = r.receipt === null ? null : parseReceipt(r.receipt);
    const result = r.result === null ? null : parseResult(r.result); const project = r.project === null ? null : parseProject(r.project);
    if (!state || (r.receipt !== null && !receipt) || (r.result !== null && !result) || (r.project !== null && !project)) return null;
    return { state, receipt, result, project };
}
export function parseGenerationIncoming(value: unknown): GenerationIncomingMessage | null {
    const event = record(value, ["channel", "type", "session", "state"]);
    if (event && event.channel === GENERATION_CHANNEL && event.type === "state" && text(event.session, 256)) {
        const state = event.state === null ? null : parseGenerationState(event.state);
        return event.state === null || state ? event as unknown as GenerationIncomingMessage : null;
    }
    const r = record(value, ["channel", "type", "session", "id", "result"]);
    if (!r || r.channel !== GENERATION_CHANNEL || r.type !== "reply" || !text(r.session, 256) || !positive(r.id)) return null;
    const result = record(r.result, r.result && typeof r.result === "object" && (r.result as Record<string, unknown>).ok === true ? ["ok", "reply"] : ["ok", "code"]);
    if (!result) return null;
    if (result.ok === false && typeof result.code === "string" && ERROR_CODES.includes(result.code)) return r as unknown as GenerationIncomingMessage;
    if (result.ok === true && parseReply(result.reply)) return r as unknown as GenerationIncomingMessage;
    return null;
}
export function makeGenerationRequest(session: string, id: number, command: GenerationCommand): GenerationOutgoingMessage {
    return { channel: GENERATION_CHANNEL, type: "request", session, id, command };
}
