// 工具桥控制器（子页侧）：channel moe-workbench-tools-v1 的请求回执匹配、
// pending 自动服务循环与按请求同步围栏（docs/GATEWAY.md「W2c 共用图工具施工契约」修订 2）。
// 时序安全规则：
// - 服务前结算连续输入/手势；requiresEdit 时先经 prepareExternalEdit 取得正常 W2a 租约，
//   握手重放后重新捕获代际，再冻结并序列化实际图；默认预览不取租约、不标脏。
// - 冻结按所有者令牌记账，与 W2b 采用冻结互不相认；服务在途、提交未知、待交付期间
//   所有本地图写入、撤销重做、导入完成与项目命令都被围栏拦下，只有显式恢复与明确丢弃可操作。
// - service/ack 未知不重发、不凭无 delivery 解冻；收口必须由 state 证明请求终态，
//   或同锁 reject 成功终结尚未服务的请求；已提交则进入恢复，由用户明确恢复或丢弃。
// - 每个异步阶段绑定发起 session/projectEpoch/editEpoch；旧回包不得写入新页或新项目。
import { getDesktopController } from "./desktop-glue";
import { getGenerationController } from "./generation-bridge";
import { createProjectDocument, serializeProject } from "./project-format";
import {
    TOOLS_CHANNEL,
    isToolsCommand,
    makeToolsRequest,
    parseToolsIncoming,
    sameProjectContext,
    type ProjectContext,
    type ToolsCommand,
    type ToolsErrorCode,
    type ToolsResultEnvelope,
    type ToolsState,
    type ToolOutput,
    type ToolRequestView,
} from "./tools-protocol";
import { useWorkbenchStore, type ToolsInstallationId } from "./workbench-store";

const ERROR_TEXT: Record<ToolsErrorCode, string> = {
    invalid_command: "工具命令未被接受", invalid_reply: "工具回复无法识别", bridge_unavailable: "工具桥暂不可用",
    bridge_busy: "工具服务正忙", stale_session: "工具会话已过期", unknown_result: "操作结果未知", request_timeout: "等待工具回复超时",
    stale_context: "项目状态已变化，请重新读取", stale_request: "请求已过期", stale_policy: "协作许可状态已变化",
    invalid_project: "当前项目未通过校验", invalid_patch: "修改内容未通过校验", capacity_exceeded: "项目或队列已达到容量上限",
    duplicate_request: "该请求已登记", duplicate_batch: "该批次已消费", editor_unavailable: "当前无法提供可执行图",
    collaboration_denied: "协作编辑未开启", recovery_required: "存在待恢复的已提交图", exit_in_progress: "正在处理退出请求",
};
// 结果不可判定类：已派发的 service/acknowledge 可能已执行，必须保持围栏，
// 只能通过 state 终态证据、显式恢复或明确丢弃收口。
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(["unknown_result", "request_timeout", "invalid_reply"]);
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PENDING = 4;
const TERMINAL_READ_STATUSES: ReadonlySet<string> = new Set(["read", "valid", "invalid", "preview", "rejected"]);

export type ToolsRecoveryCandidate = { requestId: string; context: ProjectContext; projectJson: string; beforeProjectJson: string };
export type ToolsStatus = {
    connected: boolean;
    state: ToolsState | null;
    servingRequestId: string | null;
    frozen: boolean;
    commitUnknown: boolean;
    awaitingAck: boolean;
    recoveryCandidate: ToolsRecoveryCandidate | null;
    graphView: { requestId: string; summary: ToolOutput["graph"] } | null;
    nodeTypesView: { requestId: string; types: ToolOutput["nodeTypes"] } | null;
    viewStale: boolean;
    /** 已请求应用的提案（含未知回包与失败）：均不可再次批准。 */
    approvedProposalIds: string[];
};

type Stamp = { projectEpoch: number; editEpoch: number; session: string | null };

export type ToolsDelegate = {
    currentStamp: () => Stamp;
    /** 结算连续输入与进行中手势（不重放仍在编辑门排队的意图）。 */
    settleInput: () => void;
    serialize: () => { ok: true; text: string } | { ok: false; message: string };
    /** 围栏内交付安装：beforeJson 为这一批整组撤销基线。 */
    applyDelivered: (beforeJson: string, afterJson: string, installation: ToolsInstallationId) => boolean;
    /** 恢复安装并确认交付后，经原有 ContinueEditing 取得正常编辑租约。 */
    continueEditing: () => void;
};

type Pending = { resolve: (value: ToolsResultEnvelope) => void; timer: ReturnType<typeof setTimeout> };

export class ToolsBridgeController {
    private readonly parent: Window;
    private readonly origin: string;
    private readonly delegate: ToolsDelegate;
    private readonly timeoutMs: number;
    private readonly listeners = new Set<() => void>();
    private readonly pending = new Map<number, Pending>();
    private readonly approvals = new Map<string, string>();
    private readonly localViewKinds = new Map<string, "graph" | "nodeTypes">();
    private readonly freezeOwner = "tools-controller";
    private nextId = 0;
    private disposed = false;
    private snapshot: ToolsStatus = {
        connected: false, state: null, servingRequestId: null, frozen: false, commitUnknown: false,
        awaitingAck: false, recoveryCandidate: null, graphView: null, nodeTypesView: null, viewStale: false, approvedProposalIds: [],
    };
    private acceptedRevision = 0;
    private acceptedFingerprint: string | null = null;
    private serviceInFlight = false;
    private pumping = false;
    private freezeHeld = false;
    /** 冻结时序列化的本地图；普通交付的 beforeProjectJson 必须与之精确一致。 */
    private frozenGraphJson: string | null = null;
    /** 未知收口等待 state 证明的请求。 */
    private unknownRequestId: string | null = null;
    /** 在途请求对应的本地视图种类（仅本地查看请求有值）。 */
    private pendingViewKind: "graph" | "nodeTypes" | null = null;
    private lastViewContext: ProjectContext | null = null;
    private refreshQueued = false;
    private refreshing = false;
    private recoveryLease: { requestId: string; session: string | null } | null = null;

    constructor(parent: Window, origin: string, delegate: ToolsDelegate, options: { timeoutMs?: number } = {}) {
        this.parent = parent;
        this.origin = origin;
        this.delegate = delegate;
        this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    }

    getStatus(): ToolsStatus { return this.snapshot; }
    subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

    start(): void { void this.refreshState(); }

    dispose(): void {
        this.disposed = true;
        for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.resolve({ ok: false, code: "unknown_result" }); }
        this.pending.clear();
        this.serviceInFlight = false;
        this.releaseFrozen();
        this.snapshot = { ...this.snapshot, connected: false, state: null, servingRequestId: null, frozen: false };
        this.emit();
    }

    handleMessage(data: unknown): void {
        if (this.disposed) return;
        const message = parseToolsIncoming(data);
        if (!message) {
            if (typeof data === "object" && data !== null && (data as Record<string, unknown>).channel === TOOLS_CHANNEL && (data as Record<string, unknown>).type === "reply") {
                const id = (data as Record<string, unknown>).id;
                if (typeof id === "number" && Number.isSafeInteger(id)) this.settle(id, { ok: false, code: "invalid_reply" });
            }
            return;
        }
        const session = this.delegate.currentStamp().session;
        if (!session || message.session !== session) return;
        if (message.type === "state") {
            if (message.state === null) { this.snapshot = { ...this.snapshot, connected: false, state: null }; this.emit(); return; }
            this.acceptState(message.state);
            return;
        }
        const waiting = this.pending.get(message.id);
        if (!waiting) return;
        this.settle(message.id, message.result);
    }

    /** 桌面桥或画布状态变化后的有限重判：只在有 pending 且可服务时推进，不轮询。 */
    handleEnvironmentChanged(): void {
        if (this.disposed || !this.snapshot.connected || !this.snapshot.state?.pending.length) return;
        void this.pump();
    }

    async refreshState(): Promise<void> {
        // 有界通知驱动：最多一个在途读取加一个待刷新标志，连续通知合并。
        if (this.refreshing) { this.refreshQueued = true; return; }
        this.refreshing = true;
        try {
            const stamp = this.delegate.currentStamp();
            const result = await this.request({ type: "state" });
            if (!this.stampCurrent(stamp) || this.disposed) return;
            if (!result.ok) { this.snapshot = { ...this.snapshot, connected: false, state: null }; this.emit(); return; }
            const reply = result.reply;
            if (reply.receipt !== null || reply.project !== null || !this.stateForCurrentDocument(reply.state)) { this.protocolUnknown(); return; }
            this.acceptState(reply.state);
        } finally {
            this.refreshing = false;
            if (this.refreshQueued && !this.disposed) {
                this.refreshQueued = false;
                void this.refreshState();
            } else if (!this.disposed) void this.pump();
        }
    }

    // ---- 本地受信入口：查看画布 / 节点能力 / 协作开关 / 提案应用与放弃 ----

    /** 发起一次本地只读工具请求；同样入队并经同步围栏服务。 */
    async requestLocalTool(kind: "graph" | "nodeTypes"): Promise<boolean> {
        const state = this.snapshot.state;
        if (!this.snapshot.connected || !state || state.exitBlocked) return false;
        const clientRequestId = newClientRequestId();
        // 视图种类保留到服务阶段转移给 pendingViewKind；上限防御异常路径下的残留。
        if (this.localViewKinds.size >= 8) {
            const oldest = this.localViewKinds.keys().next().value;
            if (oldest !== undefined) this.localViewKinds.delete(oldest);
        }
        this.localViewKinds.set(clientRequestId, kind);
        const call = kind === "graph"
            ? ({ name: "read_graph", arguments: { context: null, batchId: newBatchId() } } as const)
            : ({ name: "list_node_types", arguments: { context: null, batchId: newBatchId() } } as const);
        return this.runMutation({ type: "request", clientRequestId, call }, "request");
    }

    async setCollaboration(allowed: boolean): Promise<boolean> {
        if (this.serviceInFlight) return false;
        const state = this.snapshot.state;
        if (!state?.context) return false;
        return this.runMutation({ type: "set_collaboration", context: state.context, expectedPolicyRevision: state.policyRevision, allowed }, "set_collaboration");
    }

    /** 应用这组修改：批准入队即预留提案，重复点击或未知回包后再批准一律拒绝。 */
    async approveProposal(proposalId: string): Promise<boolean> {
        if (this.serviceInFlight || this.approvals.has(proposalId)) return false;
        const state = this.snapshot.state;
        const proposal = state?.proposals.find((item) => item.id === proposalId);
        if (!state || !proposal) return false;
        const stamp = this.delegate.currentStamp();
        const clientRequestId = newClientRequestId();
        this.approvals.set(proposalId, clientRequestId);
        this.publishApprovals();
        const result = await this.request({ type: "approve", clientRequestId, proposalId, context: proposal.context, expectedPolicyRevision: state.policyRevision });
        if (!this.stampCurrent(stamp)) return false;
        if (!result.ok) {
            // 原提案不因批准失败重新变成可重试；预留保留，需用户重新产生建议。
            this.notifyFailure("approve", result.code);
            return false;
        }
        const reply = result.reply;
        const receipt = reply.receipt;
        if (!receipt || receipt.operation !== "approve" || receipt.requestId === null
            || !(reply.state.pending.some((request) => request.id === receipt.requestId) || reply.state.outputs.some((output) => output.requestId === receipt.requestId))) {
            this.protocolUnknown();
            return false;
        }
        return this.acceptState(reply.state);
    }

    async dismissProposal(proposalId: string): Promise<boolean> {
        const state = this.snapshot.state;
        const proposal = state?.proposals.find((item) => item.id === proposalId);
        if (!state || !proposal) return false;
        const stamp = this.delegate.currentStamp();
        const result = await this.request({ type: "dismiss", proposalId, context: proposal.context });
        if (!this.stampCurrent(stamp)) return false;
        if (!result.ok) { this.notifyFailure("dismiss", result.code); return false; }
        const receipt = result.reply.receipt;
        if (!receipt || receipt.operation !== "dismiss" || receipt.requestId !== null) { this.protocolUnknown(); return false; }
        return this.acceptState(result.reply.state);
    }

    // ---- 恢复与明确丢弃（遮罩上的受信入口）----

    /** 提交未知或待交付时，丢弃入口保持可操作；服务在途与待确认期间除外。 */
    discardable(): boolean {
        if (this.disposed || this.serviceInFlight || this.snapshot.awaitingAck) return false;
        return this.snapshot.commitUnknown || !!this.snapshot.state?.delivery;
    }

    /** 明确丢弃：经宿主 discard 清除恢复记录，匹配回执后本地收口并解冻。 */
    async discardRecovery(): Promise<boolean> {
        if (!this.discardable()) return false;
        const delivery = this.snapshot.state?.delivery ?? null;
        const session = this.delegate.currentStamp().session;
        const desktop = getDesktopController();
        if (!desktop) return false;
        const receipt = await desktop.runDiscard();
        if (!receipt || receipt.session !== session || receipt.committedRevision <= receipt.expectedRevision) return false;
        await this.refreshState();
        // 丢弃收口本身会推进本地代际：这里只复验会话未跨越，图证据由 fresh state 提供。
        if (this.disposed || this.delegate.currentStamp().session !== session) return false;
        const state = this.snapshot.state;
        // 收口证据：宿主 discard 回执已落实本地清空，且保留图所在打开代际不再出现。
        const consumed = this.snapshot.connected && state !== null && !state.delivery && !this.snapshot.awaitingAck
            && (!delivery || !state.context
                || state.context.projectId !== delivery.context.projectId
                || state.context.openGeneration !== delivery.context.openGeneration);
        if (!consumed) return false;
        this.closeServedRequest();
        return true;
    }

    /** 读取已提交未交付的完整项目作为恢复候选；只读，不安装、不清锁。 */
    async recoverDelivery(): Promise<boolean> {
        const delivery = this.snapshot.state?.delivery;
        if (!delivery || this.serviceInFlight) return false;
        const stamp = this.delegate.currentStamp();
        const result = await this.request({ type: "recover", requestId: delivery.requestId });
        if (!this.stampCurrent(stamp)) return false;
        if (!result.ok) { this.notifyFailure("recover", result.code); return false; }
        const reply = result.reply;
        const project = reply.project;
        if (reply.receipt !== null || !project || project.requestId !== delivery.requestId
            || !sameProjectContext(project.context, reply.state.context)
            || !sameProjectContext(project.context, delivery.context)
            || !reply.state.delivery || reply.state.delivery.requestId !== delivery.requestId) {
            this.protocolUnknown();
            return false;
        }
        if (!this.acceptState(reply.state)) return false;
        this.snapshot = { ...this.snapshot, recoveryCandidate: { requestId: project.requestId, context: project.context, projectJson: project.projectJson, beforeProjectJson: project.beforeProjectJson } };
        this.emit();
        return true;
    }

    /** 用户明确恢复：安装受信前后项目并 acknowledge；确认交付后经 ContinueEditing 取得租约。 */
    chooseRecoveredProject(): boolean {
        const candidate = this.snapshot.recoveryCandidate;
        const state = this.snapshot.state;
        const stamp = this.delegate.currentStamp();
        if (!candidate || !state?.delivery || state.delivery.requestId !== candidate.requestId
            || !sameProjectContext(candidate.context, state.context)
            || !this.stampCurrent(stamp) || state.documentSession !== stamp.session) return false;
        if (!this.delegate.applyDelivered(candidate.beforeProjectJson, candidate.projectJson, {
            requestId: candidate.requestId, batchId: state.delivery.batchId,
            documentRevision: state.documentRevision, session: stamp.session!,
        })) {
            // 安装失败保留锁与候选；不伪造成功。
            return false;
        }
        this.snapshot = { ...this.snapshot, recoveryCandidate: null, awaitingAck: true };
        this.emit();
        void this.acknowledgeInstall(candidate.requestId, candidate.context, { viaContinueEditing: true });
        return true;
    }

    // ---- pending 自动服务循环 ----

    private async pump(): Promise<void> {
        if (this.pumping || this.disposed) return;
        this.pumping = true;
        try {
            for (;;) {
                if (this.disposed || this.serviceInFlight || this.refreshing) break;
                const state = this.snapshot.state;
                if (!this.snapshot.connected || !state || state.exitBlocked) break;
                if (state.delivery || this.snapshot.commitUnknown || this.snapshot.awaitingAck) break;
                const request = state.pending[0];
                if (!request) break;
                const verdict = this.evaluateServability();
                if (verdict === "wait") break;
                if (verdict !== "serve") {
                    if (!await this.rejectRequest(request.id, verdict.code)) break;
                    continue;
                }
                if (!await this.serve(request)) break;
            }
        } finally {
            this.pumping = false;
        }
    }

    /** "serve" 表示可执行；对象表示持久不可执行需 reject；"wait" 表示暂时等待。 */
    private evaluateServability(): "serve" | "wait" | { code: "editor_unavailable" | "stale_context" } {
        const stamp = this.delegate.currentStamp();
        const desktop = getDesktopController()?.getStatus();
        if (!desktop || desktop.phase !== "connected" || desktop.session !== stamp.session || !desktop.hostState) {
            return { code: "editor_unavailable" };
        }
        if (desktop.lockedForRecovery) return { code: "editor_unavailable" };
        const generation = getGenerationController()?.getStatus();
        if (generation?.adoptionUnknown) return { code: "editor_unavailable" };
        if (desktop.opInFlight || desktop.continueInFlight || desktop.handshakePending || desktop.hostState.busy) return "wait";
        if (desktop.hostState.exitBlocked) return "wait";
        if (generation?.busy) return "wait";
        if (useWorkbenchStore.getState().generationEditLocked) return "wait";
        return "serve";
    }

    private async rejectRequest(requestId: string, code: "editor_unavailable" | "stale_context"): Promise<boolean> {
        const stamp = this.delegate.currentStamp();
        const result = await this.request({ type: "reject", requestId, code });
        if (!this.stampCurrent(stamp)) return false;
        if (!result.ok) { this.notifyFailure("reject", result.code); return false; }
        const receipt = result.reply.receipt;
        if (!receipt || receipt.operation !== "reject" || receipt.requestId !== requestId) { this.protocolUnknown(); return false; }
        return this.acceptState(result.reply.state);
    }

    /** 返回 false 表示本轮未取得进展（含冻结安装失败），泵循环停止等待下一个事件。 */
    private async serve(request: ToolRequestView): Promise<boolean> {
        // 服务前结算连续输入与进行中手势：序列化的才是完整实际图。
        this.delegate.settleInput();
        const preStamp = this.delegate.currentStamp();
        if (request.requiresEdit) {
            const leased = await getDesktopController()?.prepareExternalEdit() ?? false;
            if (this.disposed) return false;
            const desktop = getDesktopController()?.getStatus();
            // 握手重放会推进本地编辑代际：此处只复验会话与桌面资格，代际随后重新捕获。
            if (!leased || !desktop || desktop.phase !== "connected" || desktop.session !== preStamp.session || desktop.lockedForRecovery) {
                return await this.rejectRequest(request.id, leased ? "stale_context" : "editor_unavailable");
            }
            const generation = getGenerationController()?.getStatus();
            if (generation?.busy || generation?.adoptionUnknown || useWorkbenchStore.getState().generationEditLocked) {
                return await this.rejectRequest(request.id, "editor_unavailable");
            }
        }
        // 握手重放可能已改图：重新捕获代际，再冻结并序列化实际图。
        const stamp = this.delegate.currentStamp();
        if (!this.ensureFrozen()) return false;
        const serialized = this.delegate.serialize();
        const desktop = getDesktopController()?.getStatus();
        if (!serialized.ok || !desktop?.hostState) {
            this.releaseFrozen();
            return await this.rejectRequest(request.id, "editor_unavailable");
        }
        const expectedContext = this.snapshot.state?.context ?? null;
        this.frozenGraphJson = serialized.text;
        this.pendingViewKind = request.clientRequestId ? this.localViewKinds.get(request.clientRequestId) ?? null : null;
        if (request.clientRequestId) this.localViewKinds.delete(request.clientRequestId);
        this.serviceInFlight = true;
        this.snapshot = { ...this.snapshot, servingRequestId: request.id, frozen: true };
        this.emit();
        const result = await this.request({
            type: "service", requestId: request.id,
            expectedProjectRevision: desktop.hostState.revision,
            expectedContext, projectJson: serialized.text,
        });
        this.serviceInFlight = false;
        await this.settleService(request, expectedContext, stamp, result);
        return true;
    }

    private async settleService(request: ToolRequestView, expectedContext: ProjectContext | null, stamp: Stamp, result: ToolsResultEnvelope): Promise<void> {
        if (this.disposed) return;
        if (!this.stampCurrent(stamp)) {
            // 围栏存续期间本地图不可能合法变化：代际错位按未知保锁处理。
            this.markCommitUnknown(request.id);
            return;
        }
        if (!result.ok) {
            this.markCommitUnknown(request.id);
            if (UNKNOWN_OUTCOME_CODES.has(result.code)) {
                this.notify("warn", `图工具${ERROR_TEXT[result.code]}：画布已锁定，请用「读取状态」或恢复入口处置，不要重新编辑。`);
            } else {
                this.notify("warn", `图工具请求被拒绝：${ERROR_TEXT[result.code]}。`);
                await this.closeByStateEvidence(request.id);
            }
            return;
        }
        const reply = result.reply;
        const receipt = reply.receipt;
        if (!receipt || receipt.operation !== "service" || receipt.requestId !== request.id || !this.stateForCurrentDocument(reply.state)) {
            this.markCommitUnknown(request.id);
            return;
        }
        if (!this.acceptState(reply.state)) {
            this.markCommitUnknown(request.id);
            this.resolveByState(request.id);
            return;
        }
        const state = reply.state;
        const output = [...state.outputs].reverse().find((item) => item.requestId === request.id);
        if (!output) { this.markCommitUnknown(request.id); return; }
        if (output.status === "committed" || output.status === "applied") {
            // 提交链：state.context、receipt.context、project.context、delivery.context 必须相同，
            // 提交前完整项目必须与冻结图精确一致，否则按未知保锁。
            const project = reply.project;
            const delivery = state.delivery;
            const committedContext = state.context;
            if (!project || project.requestId !== request.id || !delivery || delivery.requestId !== request.id
                || !committedContext
                || !sameProjectContext(receipt.context, committedContext) || !sameProjectContext(project.context, committedContext)
                || !sameProjectContext(delivery.context, committedContext)
                // 宿主接纳本地图可能推进图版本：expectedContext 只须证明项目身份未跨越围栏。
                || (expectedContext !== null && (committedContext.projectId !== expectedContext.projectId
                    || committedContext.openGeneration !== expectedContext.openGeneration))
                || this.frozenGraphJson === null || project.beforeProjectJson !== this.frozenGraphJson) {
                this.markCommitUnknown(request.id);
                return;
            }
            if (!this.delegate.applyDelivered(project.beforeProjectJson, project.projectJson, {
                requestId: request.id, batchId: request.batchId, documentRevision: state.documentRevision, session: stamp.session!,
            })) {
                this.markCommitUnknown(request.id);
                return;
            }
            this.captureViews(request.id, output);
            this.snapshot = { ...this.snapshot, awaitingAck: true };
            this.emit();
            await this.acknowledgeInstall(request.id, committedContext, { viaContinueEditing: false });
            return;
        }
        if (!TERMINAL_READ_STATUSES.has(output.status)) { this.markCommitUnknown(request.id); return; }
        this.captureViews(request.id, output);
        this.closeServedRequest();
    }

    private async acknowledgeInstall(requestId: string, context: ProjectContext, options: { viaContinueEditing: boolean }): Promise<void> {
        const stamp = this.delegate.currentStamp();
        if (options.viaContinueEditing) this.recoveryLease = { requestId, session: stamp.session };
        const result = await this.request({ type: "acknowledge", requestId, context });
        if (this.disposed) return;
        // 迟到的 acknowledge 结果不得重新加锁已被其他证据收口的请求。
        if (!this.freezeHeld && !this.unknownRequestId && !this.snapshot.awaitingAck) return;
        if (this.stampCurrent(stamp) && result.ok) {
            const reply = result.reply;
            const receipt = reply.receipt;
            if (receipt && receipt.operation === "acknowledge" && receipt.requestId === requestId
                && sameProjectContext(receipt.context, context) && this.stateForCurrentDocument(reply.state)
                && !reply.state.delivery) {
                this.acceptState(reply.state);
                this.closeInstalledRequest(requestId);
                return;
            }
            // 回包形状或 state 不符合：不能当作已确认，交由读取状态收口。
        }
        this.snapshot = { ...this.snapshot, awaitingAck: false };
        this.markCommitUnknown(requestId);
        await this.closeByStateEvidence(requestId);
    }

    /** 未知结果后的唯一收口通路：state 证明终态，或已提交进入恢复。 */
    private async closeByStateEvidence(requestId: string): Promise<void> {
        await this.refreshState();
        if (this.snapshot.state?.pending.some(item => item.id === requestId)) {
            await this.rejectRequest(requestId, "editor_unavailable");
        }
        this.resolveByState(requestId);
    }

    /** 遮罩上的「读取状态」：重读 state 并按终态证据收口未知；查询本身不清锁。 */
    async resolveUnknown(): Promise<boolean> {
        const requestId = this.unknownRequestId ?? this.snapshot.servingRequestId ?? this.snapshot.state?.delivery?.requestId ?? null;
        await this.refreshState();
        if (this.disposed) return false;
        if (requestId && this.snapshot.state?.pending.some(item => item.id === requestId)) {
            await this.rejectRequest(requestId, "editor_unavailable");
        }
        if (requestId) this.resolveByState(requestId);
        return this.snapshot.connected;
    }

    private resolveByState(requestId: string): void {
        const state = this.snapshot.state;
        if (!state) return;
        const outputs = state.outputs.filter((item) => item.requestId === requestId);
        // 同请求存在 committed/applied 时取最新匹配状态；低版本不回退。
        const commit = [...outputs].reverse().find((item) => item.status === "committed" || item.status === "applied");
        if (commit) {
            if (commit.status === "applied") {
                // 前端此前的安装已被确认（ack 回包丢失场景）：直接收口。
                this.snapshot = { ...this.snapshot, awaitingAck: false };
                this.closeInstalledRequest(requestId);
                return;
            }
            if (state.delivery && state.delivery.requestId === requestId) {
                this.markCommitUnknown(requestId);
                this.notify("warn", "图工具已提交但交付未确认：画布已锁定，请在遮罩上恢复或明确丢弃。");
                return;
            }
            this.markCommitUnknown(requestId);
            return;
        }
        const newest = outputs[outputs.length - 1];
        if (newest && TERMINAL_READ_STATUSES.has(newest.status)) {
            this.captureViews(requestId, newest);
            this.closeServedRequest();
            return;
        }
        // 查不到请求/输出不证明它未执行：保持冻结。
    }

    private markCommitUnknown(requestId: string): void {
        this.unknownRequestId = requestId;
        this.snapshot = {
            ...this.snapshot,
            servingRequestId: this.serviceInFlight ? this.snapshot.servingRequestId : requestId,
            commitUnknown: true, frozen: true, recoveryCandidate: null,
        };
        this.ensureFrozen();
        this.emit();
    }

    private closeServedRequest(): void {
        this.releaseFrozen();
        this.frozenGraphJson = null;
        this.unknownRequestId = null;
        this.pendingViewKind = null;
        this.recoveryLease = null;
        this.snapshot = {
            ...this.snapshot, servingRequestId: null, commitUnknown: false, awaitingAck: false, recoveryCandidate: null,
        };
        this.emit();
        void this.pump();
    }

    private closeInstalledRequest(requestId: string): void {
        const resume = this.recoveryLease?.requestId === requestId && this.recoveryLease.session === this.delegate.currentStamp().session;
        this.closeServedRequest();
        if (resume) this.delegate.continueEditing();
    }

    // ---- 通用命令与状态接受 ----

    private async runMutation(command: Exclude<ToolsCommand, { type: "state" } | { type: "recover" }>, operation: ToolsCommand["type"] & string): Promise<boolean> {
        if (!this.snapshot.connected) return false;
        const stamp = this.delegate.currentStamp();
        const result = await this.request(command);
        if (!this.stampCurrent(stamp) || this.disposed) return false;
        if (!result.ok) { this.notifyFailure(operation, result.code); return false; }
        const reply = result.reply;
        if (reply.project !== null) { this.protocolUnknown(); return false; }
        const receipt = reply.receipt;
        if (!receipt || receipt.operation !== operation) { this.protocolUnknown(); return false; }
        return this.acceptState(reply.state);
    }

    private acceptState(state: ToolsState): boolean {
        const session = this.delegate.currentStamp().session;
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
        // 已不在队列中的提案解除本地批准预留（宿主已收口该提案）。
        for (const proposalId of [...this.approvals.keys()]) {
            if (!state.proposals.some((proposal) => proposal.id === proposalId)) this.approvals.delete(proposalId);
        }
        this.publishApprovals();
        // 待交付记录出现即保持围栏；记录消失仅在无未知/待确认时释放。
        if (state.delivery) this.ensureFrozen();
        else if (this.freezeHeld && !this.snapshot.commitUnknown && !this.snapshot.awaitingAck && !this.serviceInFlight && !this.unknownRequestId) {
            this.releaseFrozen();
        }
        let viewStale = this.snapshot.viewStale;
        if (this.snapshot.graphView && !sameProjectContext(this.lastViewContext, state.context)) viewStale = true;
        this.lastViewContext = state.context;
        this.snapshot = { ...this.snapshot, connected: true, state, viewStale, frozen: this.freezeHeld || this.serviceInFlight };
        this.emit();
        // 队列、批准或恢复变化都可能让 pending 变为可服务；泵自带合并守卫。
        void this.pump();
        return true;
    }

    private stateForCurrentDocument(state: ToolsState): boolean {
        const session = this.delegate.currentStamp().session;
        return !!session && state.documentSession === session;
    }

    private stampCurrent(stamp: Stamp): boolean {
        const current = this.delegate.currentStamp();
        return !this.disposed && current.projectEpoch === stamp.projectEpoch && current.editEpoch === stamp.editEpoch && current.session === stamp.session;
    }

    private captureViews(requestId: string, output: ToolOutput): void {
        if (!this.pendingViewKind) return;
        const stamp = this.delegate.currentStamp();
        const current = useWorkbenchStore.getState();
        const stale = stamp.projectEpoch !== current.projectEpoch || stamp.editEpoch !== current.editEpoch;
        if (this.pendingViewKind === "graph") {
            this.snapshot = { ...this.snapshot, graphView: { requestId, summary: output.graph }, viewStale: stale };
            this.lastViewContext = output.context;
        } else {
            this.snapshot = { ...this.snapshot, nodeTypesView: { requestId, types: output.nodeTypes }, viewStale: stale };
        }
    }

    private ensureFrozen(): boolean {
        if (this.freezeHeld) return true;
        if (!useWorkbenchStore.getState().acquireToolsFreeze(this.freezeOwner)) return false;
        this.freezeHeld = true;
        this.snapshot = { ...this.snapshot, frozen: true };
        this.emit();
        return true;
    }

    private releaseFrozen(): void {
        if (!this.freezeHeld) return;
        this.freezeHeld = false;
        useWorkbenchStore.getState().releaseToolsFreeze(this.freezeOwner);
        this.snapshot = { ...this.snapshot, frozen: this.serviceInFlight };
        this.emit();
    }

    private protocolUnknown(): void {
        this.snapshot = { ...this.snapshot, connected: false, state: null };
        this.emit();
    }

    private publishApprovals(): void {
        this.snapshot = { ...this.snapshot, approvedProposalIds: [...this.approvals.keys()] };
    }

    private notifyFailure(operation: string, code: ToolsErrorCode): void {
        if (UNKNOWN_OUTCOME_CODES.has(code)) {
            this.notify("warn", `图工具操作（${operation}）${ERROR_TEXT[code]}，请用「读取状态」确认，不要重复操作。`);
            return;
        }
        this.notify("error", `图工具操作（${operation}）被拒绝：${ERROR_TEXT[code]}`);
    }

    // 桥自身的提示与画布共用同一通知出口。
    private notify(kind: "info" | "warn" | "error", text: string): void {
        useWorkbenchStore.getState().notify(kind, text);
    }

    private async request(command: ToolsCommand): Promise<ToolsResultEnvelope> {
        if (!isToolsCommand(command)) return { ok: false, code: "invalid_command" };
        const session = this.delegate.currentStamp().session;
        if (!session || this.disposed) return { ok: false, code: "bridge_unavailable" };
        if (this.pending.size >= MAX_PENDING) return { ok: false, code: "bridge_busy" };
        const id = ++this.nextId;
        if (!Number.isSafeInteger(id)) return { ok: false, code: "bridge_busy" };
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (this.pending.delete(id)) resolve({ ok: false, code: "unknown_result" });
            }, this.timeoutMs);
            this.pending.set(id, { resolve, timer });
            try { this.parent.postMessage(makeToolsRequest(session, id, command), this.origin); }
            catch { this.settle(id, { ok: false, code: "unknown_result" }); }
        });
    }

    private settle(id: number, result: ToolsResultEnvelope): void {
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

function newClientRequestId(): string { return crypto.randomUUID(); }
function newBatchId(): string { return `wb-${crypto.randomUUID()}`; }

let controllerRef: ToolsBridgeController | null = null;
export function getToolsController(): ToolsBridgeController | null { return controllerRef; }

export function setupToolsBridge(): void {
    if (controllerRef || window.parent === window) return;
    const parent = window.parent;
    const origin = window.location.origin;
    controllerRef = new ToolsBridgeController(parent, origin, {
        currentStamp: () => {
            const state = useWorkbenchStore.getState();
            return { projectEpoch: state.projectEpoch, editEpoch: state.editEpoch, session: getDesktopController()?.getStatus().session ?? null };
        },
        settleInput: () => useWorkbenchStore.getState().settlePendingInput(),
        serialize: () => {
            const state = useWorkbenchStore.getState();
            const document = createProjectDocument({ name: state.projectName, viewport: state.viewport, backgroundMode: state.backgroundMode, nodes: state.nodes, connections: state.connections });
            if (!document.ok) return { ok: false, message: document.errors[0]?.message || "项目内容不完整。" };
            const serialized = serializeProject(document.project);
            return serialized.ok ? { ok: true, text: serialized.text } : { ok: false, message: serialized.errors[0]?.message || "项目内容不完整。" };
        },
        applyDelivered: (beforeJson, afterJson, installation) => useWorkbenchStore.getState().applyToolsDelivery(beforeJson, afterJson, installation),
        continueEditing: () => { void getDesktopController()?.runContinueEditing(); },
    });
    const controller = controllerRef;
    const onMessage = (event: MessageEvent) => {
        if (event.source !== parent || event.origin !== origin) return;
        controller.handleMessage(event.data);
    };
    // 桌面桥与画布锁变化后的有限重判：只推进可服务的 pending，不做轮询。
    const onEnvironmentChanged = () => controller.handleEnvironmentChanged();
    const unsubscribeStore = useWorkbenchStore.subscribe(onEnvironmentChanged);
    const unsubscribeDesktop = getDesktopController()?.subscribe(onEnvironmentChanged) ?? null;
    const unsubscribeGeneration = getGenerationController()?.subscribe(onEnvironmentChanged) ?? null;
    const onUnload = () => {
        window.removeEventListener("message", onMessage);
        unsubscribeStore();
        unsubscribeDesktop?.();
        unsubscribeGeneration?.();
        controller.dispose();
        controllerRef = null;
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("pagehide", onUnload);
    void controller.start();
}
