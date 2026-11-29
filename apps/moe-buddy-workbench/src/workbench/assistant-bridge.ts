// 内置助手控制桥（子页侧）：channel moe-workbench-assistant-v1 的严格回执匹配、
// 状态推送合并与有界命令。docs/GATEWAY.md「W2c 助手与 MCP 控制协议」修订 3。
// 边界：
// - 助手只发控制命令（授权/撤权/提交/取消/确认），任何图读取与修改都由共用的
//   tools 围栏完成；提交前先经 tools 的 read_graph 同步当前实际图，取得新的
//   context 后才提交，绝不虚构图版本或模型回复。
// - 选择与已授权绑定不一致时拒绝提交；授权、撤权、提交、取消都对宿主水位做 CAS。
// - 回包未知（超时/坏包/断桥）不自动重发提交；保留待确认请求，由状态读取证明
//   运行已登记或仍未知，界面禁用重复提交。迟到回包不写入新会话/新项目。
// - 退出门只封锁新授权与新提交：退出受阻时仍必须能读取状态、用当前
//   run.revision 取消运行或显式确认 unknown，否则用户恰好无法处置阻碍退出者。
import { getDesktopController } from "./desktop-glue";
import { getToolsController } from "./tools-bridge";
import {
    ASSISTANT_CHANNEL,
    isValidAssistantModel,
    isValidAssistantPrompt,
    makeAssistantRequest,
    parseAssistantIncoming,
    sameAssistantCanvas,
    sameAssistantContext,
    type AssistantCommand,
    type AssistantErrorCode,
    type AssistantReply,
    type AssistantResultEnvelope,
    type AssistantRun,
    type AssistantState,
    type ProjectContext,
} from "./assistant-protocol";
import { useWorkbenchStore } from "./workbench-store";

const ERROR_TEXT: Record<AssistantErrorCode, string> = {
    invalid_command: "助手命令未被接受", invalid_reply: "助手回复无法识别", bridge_unavailable: "助手桥暂不可用",
    bridge_busy: "助手服务正忙", stale_session: "助手会话已过期", unknown_result: "操作结果未知", request_timeout: "等待助手回复超时",
    stale_context: "项目或画布已变化，请重新读取", stale_request: "请求已过期", stale_policy: "协作许可状态已变化",
    invalid_project: "当前项目未通过校验", invalid_patch: "修改内容未通过校验", capacity_exceeded: "已达到本地容量上限",
    duplicate_request: "该请求已登记", duplicate_batch: "该批次已消费", editor_unavailable: "当前无法取得可执行的画布",
    collaboration_denied: "协作编辑未开启", recovery_required: "存在待恢复的图提交", exit_in_progress: "正在处理退出请求",
    stale_catalog: "预设目录已变化，请重新读取", stale_binding: "发送允许状态已变化，请重新确认",
    unsupported_preset: "所选预设不支持此用途", credential_unavailable: "所选预设没有可用凭据",
    transmission_denied: "尚未允许发送", run_unavailable: "该运行已不可操作", resource_busy: "已有运行或资源正在处理",
};
// 结果不可判定类：已派发的命令可能已执行，不能当作未执行或自动重发。
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(["unknown_result", "request_timeout", "invalid_reply"]);
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PENDING = 4;
const ACTIVE_RUN_STATUSES: ReadonlySet<AssistantRun["status"]> = new Set(["queued", "running", "waiting_tools"]);

export type AssistantStatus = {
    connected: boolean;
    state: AssistantState | null;
    busy: boolean;
    /** 提交回包未知、尚未被状态证明的 requestId；不自动重发。 */
    pendingSubmitRequestIds: string[];
    /** 最近一次固定失败码，界面据此显示说明。 */
    lastFailureCode: AssistantErrorCode | null;
};

export type AssistantDelegate = { currentSession: () => string | null };

type Pending = { resolve: (value: AssistantResultEnvelope) => void; timer: ReturnType<typeof setTimeout> };

const DISCONNECTED: AssistantStatus = {
    connected: false, state: null, busy: false, pendingSubmitRequestIds: [], lastFailureCode: null,
};

export class AssistantBridgeController {
    private readonly parent: Window;
    private readonly origin: string;
    private readonly delegate: AssistantDelegate;
    private readonly timeoutMs: number;
    private readonly listeners = new Set<() => void>();
    private readonly pending = new Map<number, Pending>();
    private nextId = 0;
    private disposed = false;
    private snapshot: AssistantStatus = { ...DISCONNECTED };
    private acceptedRevision = 0;
    private acceptedFingerprint: string | null = null;
    private refreshing = false;
    private refreshQueued = false;
    private mutationDepth = 0;

    constructor(parent: Window, origin: string, delegate: AssistantDelegate, options: { timeoutMs?: number } = {}) {
        this.parent = parent;
        this.origin = origin;
        this.delegate = delegate;
        this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    }

    getStatus(): AssistantStatus { return this.snapshot; }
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
        this.snapshot = { ...DISCONNECTED };
        this.emit();
    }

    handleMessage(data: unknown): void {
        if (this.disposed) return;
        const message = parseAssistantIncoming(data);
        if (!message) {
            if (typeof data === "object" && data !== null
                && (data as Record<string, unknown>).channel === ASSISTANT_CHANNEL
                && (data as Record<string, unknown>).type === "reply") {
                const id = (data as Record<string, unknown>).id;
                if (typeof id === "number" && Number.isSafeInteger(id)) this.settle(id, { ok: false, code: "invalid_reply" });
            }
            return;
        }
        const session = this.delegate.currentSession();
        if (!session || message.session !== session) return;
        if (message.type === "state") {
            if (message.state === null) { this.snapshot = { ...this.snapshot, connected: false, state: null }; this.emit(); return; }
            this.acceptState(message.state);
            return;
        }
        if (!this.pending.has(message.id)) return;
        this.settle(message.id, message.result);
    }

    /** 有界状态读取：最多一个在途读取加一个待刷新标记，连续通知合并。 */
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
                this.snapshot = { ...this.snapshot, connected: false, state: null, lastFailureCode: result.code };
                this.emit();
                return;
            }
            const reply = result.reply;
            if (reply.receipt !== null || !this.stateForCurrentDocument(reply.state)) {
                this.protocolUnknown();
                return;
            }
            this.acceptState(reply.state);
        } finally {
            this.refreshing = false;
            if (this.refreshQueued && !this.disposed) {
                this.refreshQueued = false;
                void this.refreshState();
            }
        }
    }

    // ---- 受信控制入口（均只发控制命令；图操作仍走 tools 围栏）----

    /** 缺初始 context 时用共用 tools read_graph 建立；不虚构项目身份。 */
    async ensureContext(): Promise<boolean> {
        if (this.snapshot.state?.context) return true;
        return this.syncCurrentGraph();
    }

    /** 授权发送：绑定当前项目/打开代际/当前选择；选择与目录须由调用方核对。 */
    async authorize(presetId: string, model: string): Promise<boolean> {
        const state = this.snapshot.state;
        if (!this.accepting(state) || !state.context || !isValidAssistantModel(model)) return false;
        const preset = state.presets.find((candidate) => candidate.id === presetId);
        if (!preset || !preset.supported || !preset.credentialAvailable) return false;
        const command: AssistantCommand = {
            type: "authorize", context: state.context, catalogRevision: state.catalogRevision,
            expectedBindingRevision: state.bindingRevision, presetId, model,
        };
        const reply = await this.mutate(command);
        if (!reply) return false;
        const receipt = reply.receipt;
        if (!receipt || receipt.operation !== "authorize" || receipt.requestId !== null || receipt.runId !== null) {
            this.protocolUnknown();
            return false;
        }
        const binding = reply.state.binding;
        if (!binding || binding.presetId !== presetId || binding.model !== model
            || !sameAssistantContext(binding.context, command.context)
            || binding.catalogRevision !== command.catalogRevision || !binding.transmissionAllowed
            || reply.state.bindingRevision === command.expectedBindingRevision) {
            this.protocolUnknown();
            return false;
        }
        return this.acceptState(reply.state);
    }

    /** 撤回发送允许：立即失效该绑定；已开始的运行由取消/来源变化另行处理。 */
    async revoke(): Promise<boolean> {
        const state = this.snapshot.state;
        if (!this.accepting(state) || !state.binding) return false;
        const command: AssistantCommand = {
            type: "revoke", context: state.binding.context, expectedBindingRevision: state.bindingRevision,
        };
        const reply = await this.mutate(command);
        if (!reply) return false;
        const receipt = reply.receipt;
        if (!receipt || receipt.operation !== "revoke" || receipt.requestId !== null || receipt.runId !== null
            || reply.state.binding !== null) {
            this.protocolUnknown();
            return false;
        }
        return this.acceptState(reply.state);
    }

    /**
     * 提交一次用户指令：先经 tools read_graph 同步当前实际图并取得新 context，
     * 再按已授权绑定提交。调用方还必须传入界面当前选择，与绑定不一致时禁发。
     * 未知回包不重发，保留 requestId 等待状态证明。
     */
    async submit(prompt: string, selection?: { presetId: string; model: string }): Promise<boolean> {
        let state = this.snapshot.state;
        if (!state || !this.accepting(state) || !isValidAssistantPrompt(prompt)) return false;
        if (this.snapshot.pendingSubmitRequestIds.length > 0 || this.committedRunIds(state).length > 0) return false;
        const initialBinding = state.binding;
        if (!state.context || !initialBinding || !initialBinding.transmissionAllowed
            || initialBinding.catalogRevision !== state.catalogRevision
            || !sameAssistantCanvas(initialBinding.context, state.context)) return false;
        if (selection && (selection.presetId !== initialBinding.presetId || selection.model !== initialBinding.model)) return false;
        // 提交前先经共用围栏同步当前实际图：任何本地未同步编辑都会推进图版本。
        if (!await this.syncCurrentGraph()) {
            if (!this.disposed) this.notify("warn", "暂时无法同步当前画布，指令没有发出。请稍后重试或先读取画布。");
            return false;
        }
        state = this.snapshot.state;
        if (!state || !state.context || !state.binding) return false;
        const binding = state.binding;
        if (!binding.transmissionAllowed || !sameAssistantCanvas(binding.context, state.context)
            || binding.catalogRevision !== state.catalogRevision) return false;
        if (selection && (selection.presetId !== binding.presetId || selection.model !== binding.model)) return false;
        const requestId = newRequestId();
        const command: AssistantCommand = {
            type: "submit", context: state.context, catalogRevision: state.catalogRevision,
            bindingRevision: state.bindingRevision, requestId, prompt,
        };
        const outcome = await this.perform(command);
        if (!outcome) return false;
        if (!outcome.ok) {
            if (UNKNOWN_OUTCOME_CODES.has(outcome.code)) {
                this.snapshot = { ...this.snapshot, lastFailureCode: outcome.code, pendingSubmitRequestIds: [...this.snapshot.pendingSubmitRequestIds, requestId] };
                this.emit();
                this.notify("warn", "提交结果待确认：运行可能已经登记。请读取状态核对，不要再次提交。");
            } else {
                this.notifyFailure("提交", outcome.code);
            }
            return false;
        }
        const reply = outcome.reply;
        const receipt = reply.receipt;
        const runId = receipt?.runId ?? null;
        if (!receipt || receipt.operation !== "submit" || receipt.requestId !== requestId || !runId
            || !reply.state.runs.some((run) => run.id === runId && run.requestId === requestId)) {
            this.protocolUnknown();
            return false;
        }
        this.snapshot = { ...this.snapshot, pendingSubmitRequestIds: this.snapshot.pendingSubmitRequestIds.filter((id) => id !== requestId) };
        return this.acceptState(reply.state);
    }

    /**
     * 停止该运行后续出站与结果接纳：退出处理期间同样允许，因为它是解除退出
     * 阻碍的入口；仍使用当前状态的 run.revision，由宿主 CAS 复验。
     */
    async cancel(runId: string): Promise<boolean> {
        const state = this.snapshot.state;
        if (!this.live(state)) return false;
        const run = state.runs.find((candidate) => candidate.id === runId);
        if (!run || !ACTIVE_RUN_STATUSES.has(run.status)) return false;
        const reply = await this.mutate(
            { type: "cancel", runId, expectedRunRevision: run.revision },
            { allowedDuringExit: true },
        );
        if (!reply) return false;
        const receipt = reply.receipt;
        const updated = reply.state.runs.find((candidate) => candidate.id === runId);
        if (!receipt || receipt.operation !== "cancel" || receipt.requestId !== null || receipt.runId !== runId
            || !updated || updated.status !== "cancelled") {
            this.protocolUnknown();
            return false;
        }
        return this.acceptState(reply.state);
    }

    /**
     * 明确确认：只清理本地的未知关注，不代表远端已停止或图已应用。
     * 退出处理期间同样允许；仍使用当前状态的 run.revision。
     */
    async acknowledge(runId: string): Promise<boolean> {
        const state = this.snapshot.state;
        if (!this.live(state)) return false;
        const run = state.runs.find((candidate) => candidate.id === runId);
        if (!run || ACTIVE_RUN_STATUSES.has(run.status) || run.acknowledged) return false;
        const reply = await this.mutate(
            { type: "acknowledge", runId, expectedRunRevision: run.revision },
            { allowedDuringExit: true },
        );
        if (!reply) return false;
        const receipt = reply.receipt;
        const updated = reply.state.runs.find((candidate) => candidate.id === runId);
        if (!receipt || receipt.operation !== "acknowledge" || receipt.requestId !== null || receipt.runId !== runId
            || !updated || !updated.acknowledged) {
            this.protocolUnknown();
            return false;
        }
        return this.acceptState(reply.state);
    }

    /** 读取状态并按已登记运行收口未知提交；查不到不证明未执行，仍保持待确认。 */
    async resolvePendingSubmits(): Promise<boolean> {
        await this.refreshState();
        if (this.disposed) return false;
        const runs = this.snapshot.state?.runs ?? [];
        const remaining = this.snapshot.pendingSubmitRequestIds.filter(
            (requestId) => !runs.some((run) => run.requestId === requestId),
        );
        if (remaining.length !== this.snapshot.pendingSubmitRequestIds.length) {
            this.snapshot = { ...this.snapshot, pendingSubmitRequestIds: remaining };
            this.emit();
        }
        return this.snapshot.connected;
    }

    /**
     * 用户明确放弃等待一次结果待确认的提交：只清理本地待确认标记，
     * 不证明请求未执行；已登记的运行仍会在状态中继续显示。
     */
    abandonPendingSubmit(requestId: string): boolean {
        if (!this.snapshot.pendingSubmitRequestIds.includes(requestId)) return false;
        this.snapshot = { ...this.snapshot, pendingSubmitRequestIds: this.snapshot.pendingSubmitRequestIds.filter((id) => id !== requestId) };
        this.emit();
        return true;
    }

    // ---- 内部 ----

    /**
     * 经共用 tools 围栏同步当前实际图，再刷新助手状态。
     * 本地未同步编辑会推进图版本；提交必须使用推进后的 context。
     */
    private async syncCurrentGraph(): Promise<boolean> {
        const tools = getToolsController();
        if (!tools || !tools.getStatus().connected) return false;
        const ok = await tools.requestLocalTool("graph");
        if (!ok || this.disposed) return false;
        await this.refreshState();
        return !this.disposed && this.snapshot.connected && !!this.snapshot.state?.context;
    }

    private async mutate(
        command: Exclude<AssistantCommand, { type: "submit" }>,
        options: { allowedDuringExit?: boolean } = {},
    ): Promise<AssistantReply | null> {
        const outcome = await this.perform(command, options);
        if (!outcome) return null;
        if (!outcome.ok) { this.notifyFailure(command.type, outcome.code); return null; }
        return outcome.reply;
    }

    private async perform(
        command: AssistantCommand,
        options: { allowedDuringExit?: boolean } = {},
    ): Promise<AssistantResultEnvelope | null> {
        const state = this.snapshot.state;
        if (!this.live(state)) return null;
        if (!options.allowedDuringExit && state.exitBlocked) return null;
        const session = this.delegate.currentSession();
        if (!session) return null;
        this.mutationDepth += 1;
        this.publishBusy();
        try {
            const result = await this.request(command);
            if (this.disposed) return null;
            if (this.delegate.currentSession() !== session) { this.sessionGone(); return null; }
            return result;
        } finally {
            this.mutationDepth = Math.max(0, this.mutationDepth - 1);
            this.publishBusy();
        }
    }

    private publishBusy(): void {
        this.snapshot = { ...this.snapshot, busy: this.mutationDepth > 0 };
        this.emit();
    }

    /** 已连接且状态属于当前 document：读取、取消、确认的最低资格。 */
    private live(state: AssistantState | null): state is AssistantState {
        if (this.disposed || !this.snapshot.connected || !state) return false;
        const session = this.delegate.currentSession();
        return !!session && state.documentSession === session;
    }

    /** 新授权/提交资格：在 live 之上，退出处理期间不再接受新的授权或提交。 */
    private accepting(state: AssistantState | null): state is AssistantState {
        return this.live(state) && !state.exitBlocked;
    }

    private committedRunIds(state: AssistantState): string[] {
        return state.runs.filter((run) => ACTIVE_RUN_STATUSES.has(run.status)).map((run) => run.id);
    }

    private acceptState(state: AssistantState): boolean {
        const session = this.delegate.currentSession();
        const fingerprint = JSON.stringify(state);
        if (!session || state.documentSession !== session) {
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
        const pendingSubmitRequestIds = this.snapshot.pendingSubmitRequestIds.filter(
            (requestId) => !state.runs.some((run) => run.requestId === requestId),
        );
        this.snapshot = { ...this.snapshot, connected: true, state, pendingSubmitRequestIds };
        this.emit();
        return true;
    }

    private stateForCurrentDocument(state: AssistantState): boolean {
        const session = this.delegate.currentSession();
        return !!session && state.documentSession === session;
    }

    /** 装载换代或断桥：旧会话的待确认请求不再属于当前页。 */
    private sessionGone(): void {
        this.snapshot = { ...this.snapshot, connected: false, state: null, pendingSubmitRequestIds: [] };
        this.emit();
    }

    private protocolUnknown(): void {
        this.snapshot = { ...this.snapshot, connected: false, state: null };
        this.emit();
    }

    private notifyFailure(operation: string, code: AssistantErrorCode): void {
        this.snapshot = { ...this.snapshot, lastFailureCode: code };
        if (UNKNOWN_OUTCOME_CODES.has(code)) {
            this.notify("warn", `助手操作（${operation}）${ERROR_TEXT[code]}，请读取状态确认，不要重复操作。`);
            return;
        }
        this.notify("error", `助手操作（${operation}）未能完成：${ERROR_TEXT[code]}`);
    }

    private notify(kind: "info" | "warn" | "error", text: string): void {
        useWorkbenchStore.getState().notify(kind, text);
    }

    private async request(command: AssistantCommand): Promise<AssistantResultEnvelope> {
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
            try { this.parent.postMessage(makeAssistantRequest(session, id, command), this.origin); }
            catch { this.settle(id, { ok: false, code: "unknown_result" }); }
        });
    }

    private settle(id: number, result: AssistantResultEnvelope): void {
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

function newRequestId(): string { return crypto.randomUUID(); }

let controllerRef: AssistantBridgeController | null = null;
export function getAssistantController(): AssistantBridgeController | null { return controllerRef; }

export function setupAssistantBridge(): void {
    if (controllerRef || window.parent === window) return;
    const parent = window.parent;
    const origin = window.location.origin;
    controllerRef = new AssistantBridgeController(parent, origin, {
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
