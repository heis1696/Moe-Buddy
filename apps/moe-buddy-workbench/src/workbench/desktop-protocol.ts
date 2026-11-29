// 桌面桥协议（docs/GATEWAY.md「W2a 桌面桥接施工契约」冻结形状）。
// 只做纯数据构造与严格校验，不接触 window/postMessage；channel 固定，
// 所有消息按精确字段解析，多余或缺失字段一律拒绝。

export const DESKTOP_CHANNEL = "moe-workbench-desktop-v1";

// 桥错误码冻结枚举（docs/GATEWAY.md「W2a 桌面桥接施工契约」）；两侧只接受此集合，
// 界面一律映射为固定用户文案，不直接展示原始错误码或 invoke 错误。
export const DESKTOP_ERROR_CODES = ["invalid_command", "invalid_reply", "bridge_unavailable", "bridge_busy", "stale_session", "unknown_result", "request_timeout"] as const;

export type DesktopErrorCode = (typeof DESKTOP_ERROR_CODES)[number];

const DESKTOP_ERROR_TEXT: Record<DesktopErrorCode, string> = {
    invalid_command: "桌面命令未被接受",
    invalid_reply: "桌面回复无法识别",
    bridge_unavailable: "桌面桥暂不可用",
    bridge_busy: "桌面服务正忙",
    stale_session: "桌面会话已过期",
    unknown_result: "操作结果未知",
    request_timeout: "等待桌面回复超时",
};

// 结果不可判定类：已派发的变更可能已执行，必须保持独立恢复锁，查询或状态推送不能解锁。
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set<string>(["unknown_result", "request_timeout", "invalid_reply"]);

export function isUnknownOutcomeCode(code: string): boolean {
    return UNKNOWN_OUTCOME_CODES.has(code);
}

export function desktopErrorText(code: string): string {
    return (DESKTOP_ERROR_TEXT as Record<string, string>)[code] ?? "桌面服务暂时不可用";
}

// 父页主题派生源：与主窗 tokens.css 一致，--h 为色相（度），--cm 为浓度（0–1，三位小数）。
// 外壳令牌按 html[data-desktop] 作用域消费这两个变量，实现主题实际跟随。
export function parentThemeCssVars(theme: DesktopTheme): Record<string, string> {
    return { "--h": String(theme.hue), "--cm": (Math.round(theme.chroma * 1000) / 1000).toString() };
}

export type DesktopProjectState = {
    revision: number;
    dirty: boolean;
    exitBlocked: boolean;
    busy: boolean;
};

export type DesktopTheme = {
    hue: number;
    chroma: number;
    mode: "light" | "dark";
};

export type DesktopSaveReceipt = {
    status: "written" | "cancelled";
    expectedRevision: number;
    committedRevision: number;
    fileName: string | null;
};

export type DesktopCommand =
    | { type: "state" }
    | { type: "begin_edit"; expectedRevision: number }
    | { type: "replace"; expectedRevision: number }
    | { type: "discard"; expectedRevision: number }
    | { type: "continue_editing"; expectedRevision: number }
    | { type: "save"; expectedRevision: number; projectJson: string };

export type DesktopReplyPayload = { state: DesktopProjectState; receipt: DesktopSaveReceipt | null };

export type DesktopReplyResult = { ok: true; reply: DesktopReplyPayload } | { ok: false; code: DesktopErrorCode };

export type DesktopIncomingMessage =
    | { channel: typeof DESKTOP_CHANNEL; type: "init"; session: string; state: DesktopProjectState; theme: DesktopTheme | null; recoveryRequired: boolean }
    | { channel: typeof DESKTOP_CHANNEL; type: "reply"; session: string; id: number; result: DesktopReplyResult }
    | { channel: typeof DESKTOP_CHANNEL; type: "state"; session: string; state: DesktopProjectState }
    | { channel: typeof DESKTOP_CHANNEL; type: "theme"; session: string; theme: DesktopTheme | null };

export type DesktopReadyMessage = { channel: typeof DESKTOP_CHANNEL; type: "ready" };
export type DesktopRequestMessage = { channel: typeof DESKTOP_CHANNEL; type: "request"; session: string; id: number; command: DesktopCommand };
export type DesktopOutgoingMessage = DesktopReadyMessage | DesktopRequestMessage;

const SESSION_MAX_LENGTH = 512;

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== keys.length) return null;
    for (const key of keys) {
        if (!(key in record)) return null;
    }
    return record;
}

function isPositiveSafeInt(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function parseSession(value: unknown): string | null {
    if (typeof value !== "string" || value.length === 0 || value.length > SESSION_MAX_LENGTH) return null;
    return value;
}

export function parseProjectState(value: unknown): DesktopProjectState | null {
    const record = exactRecord(value, ["revision", "dirty", "exitBlocked", "busy"]);
    if (!record) return null;
    if (!isPositiveSafeInt(record.revision)) return null;
    if (typeof record.dirty !== "boolean" || typeof record.exitBlocked !== "boolean" || typeof record.busy !== "boolean") return null;
    return { revision: record.revision, dirty: record.dirty, exitBlocked: record.exitBlocked, busy: record.busy };
}

export function parseTheme(value: unknown): DesktopTheme | null {
    if (value === null) return null;
    const record = exactRecord(value, ["hue", "chroma", "mode"]);
    if (!record) return null;
    if (!isFiniteNumber(record.hue) || !isFiniteNumber(record.chroma) || record.chroma < 0) return null;
    if (record.mode !== "light" && record.mode !== "dark") return null;
    return { hue: record.hue, chroma: record.chroma, mode: record.mode };
}

function parseSaveReceipt(value: unknown): DesktopSaveReceipt | null {
    if (value === null) return null;
    const record = exactRecord(value, ["status", "expectedRevision", "committedRevision", "fileName"]);
    if (!record) return null;
    if (record.status !== "written" && record.status !== "cancelled") return null;
    if (!isPositiveSafeInt(record.expectedRevision) || !isPositiveSafeInt(record.committedRevision)) return null;
    if (record.status === "written") {
        if (typeof record.fileName !== "string" || record.fileName.length === 0) return null;
    } else if (record.fileName !== null) {
        return null;
    }
    return {
        status: record.status,
        expectedRevision: record.expectedRevision,
        committedRevision: record.committedRevision,
        fileName: record.fileName,
    };
}

function isFrozenErrorCode(value: string): value is DesktopErrorCode {
    return (DESKTOP_ERROR_CODES as readonly string[]).includes(value);
}

function parseReplyResult(value: unknown): DesktopReplyResult | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (record.ok === true && keys.length === 2 && "reply" in record) {
        const reply = exactRecord(record.reply, ["state", "receipt"]);
        if (!reply) return null;
        const state = parseProjectState(reply.state);
        if (!state) return null;
        const receipt = parseSaveReceipt(reply.receipt);
        if (reply.receipt !== null && !receipt) return null;
        return { ok: true, reply: { state, receipt } };
    }
    if (record.ok === false && keys.length === 2 && "code" in record) {
        // 错误码冻结为七码：集合外的码一律整条拒收，由接收方按无效回包保持未知锁，
        // 绝不能把协议外的码当成确定性失败继续放行。
        if (typeof record.code !== "string" || !isFrozenErrorCode(record.code)) return null;
        return { ok: false, code: record.code };
    }
    return null;
}

// 父页 → 子页只有 init/reply/state/theme 四种；ready/request 是子页方向，收到即忽略。
export function parseIncomingMessage(data: unknown): DesktopIncomingMessage | null {
    if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    if (record.channel !== DESKTOP_CHANNEL) return null;
    const session = parseSession(record.session);
    switch (record.type) {
        case "init": {
            if (exactRecord(record, ["channel", "type", "session", "state", "theme", "recoveryRequired"]) === null) return null;
            if (!session) return null;
            const state = parseProjectState(record.state);
            if (!state) return null;
            if (typeof record.recoveryRequired !== "boolean") return null;
            const theme = parseTheme(record.theme);
            if (record.theme !== null && !theme) return null;
            return { channel: DESKTOP_CHANNEL, type: "init", session, state, theme, recoveryRequired: record.recoveryRequired };
        }
        case "reply": {
            if (exactRecord(record, ["channel", "type", "session", "id", "result"]) === null) return null;
            if (!session) return null;
            if (!isPositiveSafeInt(record.id)) return null;
            const result = parseReplyResult(record.result);
            if (!result) return null;
            return { channel: DESKTOP_CHANNEL, type: "reply", session, id: record.id, result };
        }
        case "state": {
            if (exactRecord(record, ["channel", "type", "session", "state"]) === null) return null;
            if (!session) return null;
            const state = parseProjectState(record.state);
            if (!state) return null;
            return { channel: DESKTOP_CHANNEL, type: "state", session, state };
        }
        case "theme": {
            if (exactRecord(record, ["channel", "type", "session", "theme"]) === null) return null;
            if (!session) return null;
            const theme = parseTheme(record.theme);
            if (record.theme !== null && !theme) return null;
            return { channel: DESKTOP_CHANNEL, type: "theme", session, theme };
        }
        default:
            return null;
    }
}

export function makeReadyMessage(): DesktopReadyMessage {
    return { channel: DESKTOP_CHANNEL, type: "ready" };
}

export function makeRequestMessage(session: string, id: number, command: DesktopCommand): DesktopRequestMessage {
    return { channel: DESKTOP_CHANNEL, type: "request", session, id, command };
}
