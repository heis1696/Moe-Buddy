// MCP 控制桥（子页侧）：channel moe-workbench-mcp-v1 的严格回执匹配、状态推送合并与
// 连接详情读取。docs/GATEWAY.md「W2c 助手与 MCP 控制协议」修订 3。
// 安全边界：
// - 只发控制命令（state/start/stop/connection）；MCP 图工具仍走同一受信工具队列。
// - start/stop 用独立 controlRevision 做 CAS；活动状态更新不改变该水位。
// - Bearer 口令只在用户明确打开连接详情并成功读取后进入界面状态；停用、换代、
//   协议失配或断开时立即清空缓存。状态推送与回执永不携带口令。
// - start/stop 结果未知不自动重发：保留待确认标记，由下一次状态读取核对后收口，
//   期间界面禁止再次开关。
import { getDesktopController } from "./desktop-glue";
import { useWorkbenchStore } from "./workbench-store";
import {
    MCP_CHANNEL,
    makeMcpRequest,
    parseMcpIncoming,
    type McpCommand,
    type McpConnection,
    type McpErrorCode,
    type McpResultEnvelope,
    type McpState,
} from "./mcp-protocol";

const ERROR_TEXT: Record<McpErrorCode, string> = {
    invalid_command: "MCP 命令未被接受", invalid_reply: "MCP 回复无法识别", bridge_unavailable: "MCP 桥暂不可用",
    bridge_busy: "MCP 服务正忙", stale_session: "MCP 会话已过期", unknown_result: "操作结果未知", request_timeout: "等待 MCP 回复超时",
    stale_context: "项目或画布已变化，请重新读取", stale_request: "请求已过期", stale_policy: "协作许可状态已变化",
    invalid_project: "当前项目未通过校验", invalid_patch: "修改内容未通过校验", capacity_exceeded: "已达到本地容量上限",
    duplicate_request: "该请求已登记", duplicate_batch: "该批次已消费", editor_unavailable: "当前无法取得可执行的画布",
    collaboration_denied: "协作编辑未开启", recovery_required: "存在待恢复的图提交", exit_in_progress: "正在处理退出请求",
    stale_control: "MCP 开关状态已变化，请重新读取", server_unavailable: "MCP 服务已不可用",
    resource_busy: "MCP 资源正在使用", start_failed: "MCP 服务未能启动",
};
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(["unknown_result", "request_timeout", "invalid_reply"]);
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PENDING = 4;

export type McpControlUnknown = { operation: "start" | "stop"; controlRevision: number };

export type McpStatus = {
    connected: boolean;
    state: McpState | null;
    busy: boolean;
    /** start/stop 回包未知，等待状态核对；期间不再发送开关命令。 */
    controlUnknown: McpControlUnknown | null;
    /** 用户明确打开连接详情后才为 true。 */
    detailsOpen: boolean;
    /** 仅在 detailsOpen 时非 null；关闭详情或停用后立即清空。 */
    connection: McpConnection | null;
    lastFailureCode: McpErrorCode | null;
};

export type McpDelegate = { currentSession: () => string | null };

type Pending = { resolve: (value: McpResultEnvelope) => void; timer: ReturnType<typeof setTimeout> };

const DISCONNECTED: McpStatus = {
    connected: false, state: null, busy: false, controlUnknown: null,
    detailsOpen: false, connection: null, lastFailureCode: null,
};

export class McpBridgeController {
    private readonly parent: Window;
    private readonly origin: string;
    private readonly delegate: McpDelegate;
    private readonly timeoutMs: number;
    private readonly listeners = new Set<() => void>();
    private readonly pending = new Map<number, Pending>();
    private nextId = 0;
    private disposed = false;
    private snapshot: McpStatus = { ...DISCONNECTED };
    private acceptedRevision = 0;
    private acceptedFingerprint: string | null = null;
    private refreshing = false;
    private refreshQueued = false;
    private mutationDepth = 0;
    private cachedConnection: McpConnection | null = null;

    constructor(parent: Window, origin: string, delegate: McpDelegate, options: { timeoutMs?: number } = {}) {
        this.parent = parent;
        this.origin = origin;
        this.delegate = delegate;
        this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    }

    getStatus(): McpStatus { return this.snapshot; }
    subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

    start(): void { void this.refreshState(); }

    dispose(): void {
        this.disposed = true;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.resolve({ ok: false, code: "unknown_result" });
        }
        this.pending.clear();
        this.mutationDepth = 0;
        this.cachedConnection = null;
        this.snapshot = { ...DISCONNECTED };
        this.emit();
    }

    handleMessage(data: unknown): void {
        if (this.disposed) return;
        const message = parseMcpIncoming(data);
        if (!message) {
            if (typeof data === "object" && data !== null
                && (data as Record<string, unknown>).channel === MCP_CHANNEL
                && (data as Record<string, unknown>).type === "reply") {
                const id = (data as Record<string, unknown>).id;
                if (typeof id === "number" && Number.isSafeInteger(id)) this.settle(id, { ok: false, code: "invalid_reply" });
            }
            return;
        }
        const session = this.delegate.currentSession();
        if (!session || message.session !== session) return;
        if (message.type === "state") {
            if (message.state === null) {
                this.clearConnection();
                this.snapshot = { ...this.snapshot, connected: false, state: null };
                this.emit();
                return;
            }
            this.acceptState(message.state);
            return;
        }
        if (!this.pending.has(message.id)) return;
        this.settle(message.id, message.result);
    }

    async refreshState(): Promise<void> {
        if (this.disposed) return;
        if (this.refreshing) { this.refreshQueued = true; return; }
        this.refreshing = true;
        try {
            const session = this.delegate.currentSession();
            if (!session) return;
            const result = await this.request({ type: "state" });
            if (this.disposed) return;
            if (this.delegate.currentSession() !== session) { this.sessionGone(); return; }
            if (!result.ok) {
                this.clearConnection();
                this.snapshot = { ...this.snapshot, connected: false, state: null, lastFailureCode: result.code };
                this.emit();
                return;
            }
            const reply = result.reply;
            if (reply.receipt !== null || reply.connection !== null || !this.stateForCurrentDocument(reply.state)) {
                this.protocolUnknown();
                return;
            }
            this.acceptState(reply.state);
            // 状态读取成功即证据：未知开关不会自动重发，但不再阻塞用户重新操作。
            if (this.snapshot.controlUnknown) {
                this.snapshot = { ...this.snapshot, controlUnknown: null };
                this.emit();
            }
        } finally {
            this.refreshing = false;
            if (this.refreshQueued && !this.disposed) {
                this.refreshQueued = false;
                void this.refreshState();
            }
        }
    }

    // ---- 控制入口 ----

    /** 明确开启：固定当前项目/打开代际；需要已同步的画布 context。 */
    async startServer(): Promise<boolean> {
        const session = this.delegate.currentSession();
        const state = this.snapshot.state;
        if (!session || !this.ready(state) || !state.context || state.enabled || this.snapshot.controlUnknown) return false;
        const expected = state.controlRevision;
        this.mutationDepth += 1;
        this.publishBusy();
        try {
            const result = await this.request({ type: "start", context: state.context, expectedControlRevision: expected });
            if (this.disposed) return false;
            if (this.delegate.currentSession() !== session) { this.sessionGone(); return false; }
            if (!result.ok) { this.failControl("start", expected, result.code); return false; }
            const reply = result.reply;
            const receipt = reply.receipt;
            if (!receipt || receipt.operation !== "start" || receipt.serverId === null
                || receipt.serverId !== reply.state.serverId || !reply.state.enabled
                || reply.state.controlRevision <= expected) {
                this.protocolUnknown();
                return false;
            }
            if (reply.connection) this.cachedConnection = reply.connection;
            return this.acceptState(reply.state);
        } finally {
            this.mutationDepth = Math.max(0, this.mutationDepth - 1);
            this.publishBusy();
        }
    }

    /** 明确关闭：立即撤回口令与后续入队资格；已提交的图修改不回滚。 */
    async stopServer(): Promise<boolean> {
        const session = this.delegate.currentSession();
        const state = this.snapshot.state;
        if (!session || !this.ready(state) || !state.enabled || this.snapshot.controlUnknown) return false;
        const expected = state.controlRevision;
        this.mutationDepth += 1;
        this.publishBusy();
        try {
            const result = await this.request({ type: "stop", expectedControlRevision: expected });
            if (this.disposed) return false;
            if (this.delegate.currentSession() !== session) { this.sessionGone(); return false; }
            if (!result.ok) { this.failControl("stop", expected, result.code); return false; }
            const reply = result.reply;
            const receipt = reply.receipt;
            if (!receipt || receipt.operation !== "stop" || reply.state.enabled || reply.connection !== null
                || reply.state.controlRevision <= expected
                || (receipt.serverId !== null && receipt.serverId !== state.serverId)) {
                this.protocolUnknown();
                return false;
            }
            this.clearConnection();
            return this.acceptState(reply.state);
        } finally {
            this.mutationDepth = Math.max(0, this.mutationDepth - 1);
            this.publishBusy();
        }
    }

    /** 用户明确打开连接详情：总是重新读取一次；失败不展示旧口令。 */
    async openDetails(): Promise<boolean> {
        const session = this.delegate.currentSession();
        const state = this.snapshot.state;
        if (!session || !this.ready(state) || !state.enabled) return false;
        if (this.cachedConnection && this.cachedConnection.serverId === state.serverId
            && this.cachedConnection.endpoint === state.endpoint) {
            this.snapshot = { ...this.snapshot, detailsOpen: true, connection: this.cachedConnection };
            this.emit();
        }
        this.mutationDepth += 1;
        this.publishBusy();
        try {
            const result = await this.request({ type: "connection" });
            if (this.disposed) return false;
            if (this.delegate.currentSession() !== session) { this.sessionGone(); return false; }
            if (!result.ok) {
                this.clearConnection();
                this.snapshot = { ...this.snapshot, lastFailureCode: result.code };
                this.emit();
                this.notifyFailure("读取连接信息", result.code);
                return false;
            }
            const reply = result.reply;
            const connection = reply.connection;
            if (reply.receipt !== null || !connection || !reply.state.enabled
                || connection.serverId !== reply.state.serverId || connection.endpoint !== reply.state.endpoint) {
                this.protocolUnknown();
                return false;
            }
            this.cachedConnection = connection;
            const accepted = this.acceptState(reply.state);
            this.snapshot = { ...this.snapshot, detailsOpen: true, connection: accepted ? connection : null };
            this.emit();
            return accepted;
        } finally {
            this.mutationDepth = Math.max(0, this.mutationDepth - 1);
            this.publishBusy();
        }
    }

    /** 收起连接详情：口令离开界面状态，但仍由下一次明确读取重新提供。 */
    hideDetails(): void {
        if (!this.snapshot.detailsOpen) return;
        this.snapshot = { ...this.snapshot, detailsOpen: false, connection: null };
        this.emit();
    }

    private failControl(operation: "start" | "stop", controlRevision: number, code: McpErrorCode): void {
        if (UNKNOWN_OUTCOME_CODES.has(code)) {
            // 开关结果不可判定时，不保留可能已失效的口令。
            this.cachedConnection = null;
            this.snapshot = {
                ...this.snapshot, controlUnknown: { operation, controlRevision }, lastFailureCode: code,
                detailsOpen: false, connection: null,
            };
            this.emit();
            this.notify("warn", "MCP 开关结果待确认：服务可能已经改变。请读取连接状态核对，不要重复开关。");
            return;
        }
        this.notifyFailure(operation === "start" ? "开启 MCP" : "关闭 MCP", code);
    }

    private ready(state: McpState | null): state is McpState {
        return !this.disposed && this.snapshot.connected && !!state;
    }

    private publishBusy(): void {
        this.snapshot = { ...this.snapshot, busy: this.mutationDepth > 0 };
        this.emit();
    }

    private acceptState(state: McpState): boolean {
        const session = this.delegate.currentSession();
        const fingerprint = JSON.stringify(state);
        if (!session || state.documentSession !== session) {
            this.clearConnection();
            this.snapshot = { ...this.snapshot, connected: false, state: null };
            this.emit();
            return false;
        }
        if (state.revision < this.acceptedRevision) return false;
        if (state.revision === this.acceptedRevision && this.acceptedFingerprint !== null && this.acceptedFingerprint !== fingerprint) {
            this.protocolUnknown();
            return false;
        }
        this.acceptedRevision = state.revision;
        this.acceptedFingerprint = fingerprint;
        const connectionCurrent = state.enabled && !!this.cachedConnection
            && this.cachedConnection.serverId === state.serverId
            && this.cachedConnection.endpoint === state.endpoint;
        if (!connectionCurrent) this.cachedConnection = null;
        const detailsOpen = connectionCurrent && this.snapshot.detailsOpen;
        this.snapshot = {
            ...this.snapshot, connected: true, state, detailsOpen,
            connection: detailsOpen && this.cachedConnection ? this.cachedConnection : null,
        };
        this.emit();
        return true;
    }

    /** 装载换代或断桥：立即撤回口令缓存并断开旧会话。 */
    private sessionGone(): void {
        this.cachedConnection = null;
        this.snapshot = { ...this.snapshot, connected: false, state: null, detailsOpen: false, connection: null };
        this.emit();
    }

    private stateForCurrentDocument(state: McpState): boolean {
        const session = this.delegate.currentSession();
        return !!session && state.documentSession === session;
    }

    private clearConnection(): void {
        this.cachedConnection = null;
        this.snapshot = { ...this.snapshot, detailsOpen: false, connection: null };
    }

    private protocolUnknown(): void {
        this.clearConnection();
        this.snapshot = { ...this.snapshot, connected: false, state: null };
        this.emit();
    }

    private notifyFailure(operation: string, code: McpErrorCode): void {
        this.snapshot = { ...this.snapshot, lastFailureCode: code };
        if (UNKNOWN_OUTCOME_CODES.has(code)) {
            this.notify("warn", `${operation}结果待确认，请读取连接状态核对，不要重复操作。`);
            return;
        }
        this.notify("error", `${operation}未能完成：${ERROR_TEXT[code]}`);
    }

    private notify(kind: "info" | "warn" | "error", text: string): void {
        useWorkbenchStore.getState().notify(kind, text);
    }

    private async request(command: McpCommand): Promise<McpResultEnvelope> {
        if (this.disposed) return { ok: false, code: "bridge_unavailable" };
        const session = this.delegate.currentSession();
        if (!session) return { ok: false, code: "bridge_unavailable" };
        if (this.pending.size >= MAX_PENDING) return { ok: false, code: "bridge_busy" };
        const id = ++this.nextId;
        if (!Number.isSafeInteger(id)) return { ok: false, code: "bridge_busy" };
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (this.pending.delete(id)) resolve({ ok: false, code: "unknown_result" });
            }, this.timeoutMs);
            this.pending.set(id, { resolve, timer });
            try { this.parent.postMessage(makeMcpRequest(session, id, command), this.origin); }
            catch { this.settle(id, { ok: false, code: "unknown_result" }); }
        });
    }

    private settle(id: number, result: McpResultEnvelope): void {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(result);
    }

    private emit(): void {
        this.snapshot = { ...this.snapshot };
        for (const listener of [...this.listeners]) listener();
    }
}

let controllerRef: McpBridgeController | null = null;
export function getMcpController(): McpBridgeController | null { return controllerRef; }

export function setupMcpBridge(): void {
    if (controllerRef || window.parent === window) return;
    const parent = window.parent;
    const origin = window.location.origin;
    controllerRef = new McpBridgeController(parent, origin, {
        currentSession: () => getDesktopController()?.getStatus().session ?? null,
    });
    const controller = controllerRef;
    const onMessage = (event: MessageEvent) => {
        if (event.source !== parent || event.origin !== origin) return;
        controller.handleMessage(event.data);
    };
    const unsubscribeDesktop = getDesktopController()?.subscribe(() => {
        if (controller.getStatus().state === null) void controller.refreshState();
    }) ?? null;
    const onUnload = () => {
        window.removeEventListener("message", onMessage);
        unsubscribeDesktop?.();
        controller.dispose();
        controllerRef = null;
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("pagehide", onUnload);
    void controller.start();
}
