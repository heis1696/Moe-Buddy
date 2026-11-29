import { getDesktopController } from "./desktop-glue";
import { createProjectDocument, serializeProject } from "./project-format";
import { GENERATION_CHANNEL, isGenerationCommand, makeGenerationRequest, parseGenerationIncoming, type GenerationCommand, type GenerationErrorCode, type GenerationReply, type GenerationResultEnvelope, type GenerationState } from "./generation-protocol";
import { useWorkbenchStore } from "./workbench-store";

export type GenerationStatus = { connected: boolean; state: GenerationState | null; preview: GenerationReply["result"]; adoptionUnknown: boolean; recoveryProject: string | null; recoveryContext: GenerationState["context"]; recoveryDocumentRevision: number | null; recoveryStamp: { projectEpoch: number; editEpoch: number; session: string | null } | null; busy: boolean; unknownRequestId: string | null };
type Delegate = {
    currentStamp: () => { projectEpoch: number; editEpoch: number; session: string | null };
    serialize: () => { ok: true; text: string } | { ok: false; message: string };
    applyAdopted: (projectJson: string) => boolean;
};
type Pending = { resolve: (value: GenerationResultEnvelope) => void; timer: ReturnType<typeof setTimeout> };

const ERROR_TEXT: Record<GenerationErrorCode, string> = {
    invalid_command: "桌面没有接受这项操作", invalid_reply: "桌面回复无法识别", bridge_unavailable: "桌面桥暂不可用",
    bridge_busy: "桌面服务正忙", stale_session: "桌面会话已过期", unknown_result: "操作结果未知", request_timeout: "等待桌面回复超时",
    stale_context: "项目状态已变化，请重新读取", stale_catalog: "预设目录已变化，请重新读取", stale_binding: "当前用途授权已变化",
    stale_task: "任务状态已变化", invalid_project: "当前项目未通过校验", invalid_parameters: "生成参数不合法", unsupported_preset: "所选预设不支持此用途",
    credential_unavailable: "此预设没有可用凭据", transmission_denied: "发送许可已撤回", capacity_exceeded: "项目或任务已达到容量上限",
    duplicate_request: "这次提交已登记，请查看任务状态", task_unavailable: "任务当前不可操作", result_unavailable: "结果暂不可读取",
    resource_busy: "桌面资源正在使用", exit_in_progress: "正在处理退出请求",
};
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PENDING = 4;

export class GenerationBridgeController {
    private readonly parent: Window;
    private readonly origin: string;
    private readonly delegate: Delegate;
    private readonly listeners = new Set<() => void>();
    private readonly pending = new Map<number, Pending>();
    private nextId = 0;
    private disposed = false;
    private snapshot: GenerationStatus = { connected: false, state: null, preview: null, adoptionUnknown: false, recoveryProject: null, recoveryContext: null, recoveryDocumentRevision: null, recoveryStamp: null, busy: false, unknownRequestId: null };
    private activeAdoption = false;
    private acceptedRevision = 0;
    private acceptedFingerprint: string | null = null;
    private lastFailureCode: GenerationErrorCode | null = null;

    constructor(parent: Window, origin: string, delegate: Delegate) {
        this.parent = parent;
        this.origin = origin;
        this.delegate = delegate;
    }

    getStatus(): GenerationStatus { return this.snapshot; }
    subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    dismissPreview(): void { this.snapshot = { ...this.snapshot, preview: null }; this.emit(); }

    start(): void { void this.refreshState(); }
    dispose(): void {
        this.disposed = true;
        for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.resolve({ ok: false, code: "unknown_result" }); }
        this.pending.clear();
        this.activeAdoption = false;
        this.snapshot = { ...this.snapshot, connected: false, state: null, preview: null, busy: false };
        this.emit();
    }

    handleMessage(data: unknown): void {
        if (this.disposed) return;
        const message = parseGenerationIncoming(data);
        if (!message) {
            if (typeof data === "object" && data !== null && (data as Record<string, unknown>).channel === GENERATION_CHANNEL && (data as Record<string, unknown>).type === "reply") {
                const id = (data as Record<string, unknown>).id;
                if (typeof id === "number" && Number.isSafeInteger(id)) this.settle(id, { ok: false, code: "invalid_reply" });
            }
            return;
        }
        const session = this.delegate.currentStamp().session;
        if (!session || message.session !== session) return;
        if (message.type === "state") {
            if (message.state === null) { this.snapshot = { ...this.snapshot, connected: false, state: null, preview: null }; this.emit(); }
            else this.acceptState(message.state);
            return;
        }
        const waiting = this.pending.get(message.id);
        if (!waiting) return;
        this.settle(message.id, message.result);
    }

    async refreshState(): Promise<void> {
        const stamp = this.delegate.currentStamp();
        const result = await this.request({ type: "state" });
        if (!this.stampCurrent(stamp)) return;
        if (!result.ok) { this.snapshot = { ...this.snapshot, connected: false, state: null }; this.emit(); return; }
        const reply = result.reply;
        if (reply.receipt !== null || reply.result !== null || reply.project !== null || !this.isCurrentDocument(reply.state)) {
            this.protocolUnknown(); return;
        }
        if (!this.acceptState(reply.state)) return;
    }

    async authorize(purpose: "image" | "video", presetId: string, model: string): Promise<boolean> {
        if (this.activeAdoption || !await this.syncProject()) return false;
        const state = this.snapshot.state;
        if (!state?.context) return false;
        const preset = state.presets.find((item) => item.id === presetId);
        if (!preset?.supportedPurposes.includes(purpose)) return false;
        const binding = state.bindings.find((item) => item.purpose === purpose);
        return this.runMutation({ type: "authorize", context: state.context, catalogRevision: state.catalogRevision,
            expectedBindingRevision: binding?.bindingRevision ?? state.bindingEpochs[purpose], presetId, purpose, model });
    }

    async revoke(purpose: "image" | "video"): Promise<boolean> {
        // 撤销授权不是图写入：工具围栏（服务在途/待交付）期间仍须可操作，
        // 跳过本地图 sync，直接按当前已知状态发送，由宿主复验水位。
        const toolsLocked = useWorkbenchStore.getState().toolsEditLocked;
        if (this.activeAdoption || (!toolsLocked && !await this.syncProject())) return false;
        const state = this.snapshot.state;
        const binding = state?.bindings.find((item) => item.purpose === purpose);
        if (!state?.context) return false;
        return this.runMutation({ type: "revoke", context: state.context, purpose, expectedBindingRevision: binding?.bindingRevision ?? state.bindingEpochs[purpose] });
    }

    async submit(input: { purpose: "image" | "video"; prompt: string; size: string; seconds: number | null; sourceNodeId: string | null; requestId: string; presetId: string; model: string }): Promise<boolean> {
        if (this.activeAdoption || this.snapshot.adoptionUnknown || !await this.syncProject()) return false;
        const state = this.snapshot.state;
        const binding = state?.bindings.find((item) => item.purpose === input.purpose && item.transmissionAllowed);
        if (!state?.context || !binding || binding.presetId !== input.presetId || binding.model !== input.model || binding.catalogRevision !== state.catalogRevision) return false;
        this.lastFailureCode = null;
        this.snapshot = { ...this.snapshot, unknownRequestId: input.requestId };
        this.emit();
        const submitted = await this.runMutation({ type: "submit", context: state.context, bindingRevision: binding.bindingRevision,
            requestId: input.requestId, purpose: input.purpose, sourceNodeId: input.sourceNodeId, prompt: input.prompt, size: input.size, seconds: input.seconds });
        if (submitted) this.snapshot = { ...this.snapshot, unknownRequestId: null };
        else if (this.lastFailureCode !== "unknown_result" && this.lastFailureCode !== "request_timeout" && this.lastFailureCode !== "invalid_reply") {
            this.snapshot = { ...this.snapshot, unknownRequestId: this.snapshot.unknownRequestId === input.requestId ? null : this.snapshot.unknownRequestId };
        }
        this.emit();
        return submitted;
    }

    async taskCommand(type: "cancel" | "refresh" | "acknowledge", taskId: string): Promise<boolean> {
        if (this.activeAdoption) return false;
        const task = this.snapshot.state?.tasks.find((item) => item.id === taskId);
        if (!task) return false;
        return this.runMutation({ type, taskId, expectedTaskRevision: task.revision });
    }

    async loadResult(taskId: string): Promise<boolean> {
        if (this.activeAdoption || !await this.syncProject()) return false;
        const task = this.snapshot.state?.tasks.find((item) => item.id === taskId);
        const context = this.snapshot.state?.context;
        if (!task?.resultAvailable || !context || !sameOpenProject(task.source, context)) return false;
        const stamp = this.delegate.currentStamp();
        const result = await this.request({ type: "result", context, taskId, expectedTaskRevision: task.revision });
        if (!this.stampCurrent(stamp)) return false;
        if (!result.ok) { this.fail(result.code); return false; }
        const reply = result.reply;
        if (reply.receipt !== null || reply.project !== null || !reply.result || reply.result.taskId !== taskId || reply.result.purpose !== task.purpose || !sameOpenProject(reply.result.source, context)) {
            this.protocolUnknown(); return false;
        }
        if (!this.acceptState(reply.state)) return false;
        this.snapshot = { ...this.snapshot, state: reply.state, preview: reply.result };
        this.emit();
        return true;
    }

    async adoptPreview(position: { x: number; y: number }, naturalWidth: number, naturalHeight: number): Promise<boolean> {
        const preview = this.snapshot.preview;
        // 工具围栏（服务在途/待交付）期间生成采用被冻结，不允许两条外 deliver 并行。
        if (useWorkbenchStore.getState().toolsEditLocked) return false;
        if (!preview || this.activeAdoption || this.snapshot.adoptionUnknown || !await this.syncProject()) return false;
        if (!this.desktopProjectStable(this.delegate.currentStamp().session)) return false;
        const state = this.snapshot.state;
        const task = state?.tasks.find((item) => item.id === preview.taskId);
        const context = state?.context;
        if (!task || !context || !sameContext(preview.source, context) || !sameContext(task.source, context)) return false;
        const stamp = this.delegate.currentStamp();
        this.activeAdoption = true;
        useWorkbenchStore.getState().setGenerationEditLock(true);
        this.snapshot = { ...this.snapshot, busy: true };
        this.emit();
        // The graph commit also needs the normal W2a lease so undo and later
        // edits remain governed by the same edit gate after a clean-project adopt.
        const leased = await getDesktopController()?.prepareExternalEdit();
        if (!leased || !this.stampCurrent(stamp) || !this.desktopProjectStable(stamp.session)) {
            this.activeAdoption = false;
            useWorkbenchStore.getState().setGenerationEditLock(false);
            this.snapshot = { ...this.snapshot, busy: false };
            this.emit();
            return false;
        }
        const result = await this.request({ type: "adopt_result", context, taskId: task.id, expectedTaskRevision: task.revision, naturalWidth, naturalHeight, position });
        if (!this.stampCurrent(stamp)) { this.abandonStaleAdoption(stamp); return false; }
        if (!result.ok) {
            this.activeAdoption = false;
            this.snapshot = { ...this.snapshot, busy: false };
            if (result.code === "unknown_result" || result.code === "request_timeout" || result.code === "invalid_reply") this.finishAdoptionUnknown();
            else { useWorkbenchStore.getState().setGenerationEditLock(false); this.fail(result.code); }
            return false;
        }
        const reply = result.reply;
        if (!reply.receipt || reply.receipt.operation !== "adopt_result" || reply.receipt.taskId !== task.id || !reply.project
            || !sameContext(reply.receipt.context, reply.state.context) || !sameContext(reply.project.context, reply.state.context)
            || !sameProjectGeneration(reply.state.context, context) || reply.result !== null || !this.acceptState(reply.state)) {
            this.finishAdoptionUnknown(); return false;
        }
        if (!this.delegate.applyAdopted(reply.project.projectJson)) {
            this.finishAdoptionUnknown(); return false;
        }
        this.activeAdoption = false;
        useWorkbenchStore.getState().setGenerationEditLock(false);
        this.snapshot = { ...this.snapshot, state: reply.state, preview: null, busy: false, adoptionUnknown: false, recoveryProject: null };
        this.emit();
        return true;
    }

    async recoverAdoption(): Promise<boolean> {
        if (!this.snapshot.adoptionUnknown) return false;
        const stamp = this.delegate.currentStamp();
        const stateReply = await this.request({ type: "state" });
        if (!this.stampCurrent(stamp) || !stateReply.ok || stateReply.reply.receipt || stateReply.reply.result || stateReply.reply.project || !this.isCurrentDocument(stateReply.reply.state)) return false;
        if (!this.acceptState(stateReply.reply.state)) return false;
        const context = stateReply.reply.state.context;
        if (!context) return false;
        const projectReply = await this.request({ type: "read_project", context });
        if (!this.stampCurrent(stamp) || !projectReply.ok || projectReply.reply.receipt || projectReply.reply.result || !projectReply.reply.project
            || !sameContext(projectReply.reply.project.context, context)) return false;
        this.snapshot = { ...this.snapshot, recoveryProject: projectReply.reply.project.projectJson, recoveryContext: context,
            recoveryDocumentRevision: stateReply.reply.state.documentRevision, recoveryStamp: stamp };
        this.emit();
        return true;
    }

    chooseRecoveryProject(): boolean {
        const json = this.snapshot.recoveryProject;
        const candidateStamp = this.snapshot.recoveryStamp;
        const candidateContext = this.snapshot.recoveryContext;
        const candidateDocumentRevision = this.snapshot.recoveryDocumentRevision;
        const currentContext = this.snapshot.state?.context;
        if (!json || !candidateStamp || !candidateContext || candidateDocumentRevision === null || !sameContext(candidateContext, currentContext ?? null)
            || !this.stampCurrent(candidateStamp) || this.snapshot.state?.documentSession !== candidateStamp.session
            || this.snapshot.state?.documentRevision !== candidateDocumentRevision
            || !this.desktopProjectStable(candidateStamp.session)
            || !this.delegate.applyAdopted(json)) return false;
        this.snapshot = { ...this.snapshot, adoptionUnknown: false, recoveryProject: null, recoveryContext: null, recoveryDocumentRevision: null, recoveryStamp: null, preview: null };
        this.activeAdoption = false;
        useWorkbenchStore.getState().setGenerationEditLock(false);
        this.emit();
        return true;
    }

    private async syncProject(): Promise<boolean> {
        // The host may already hold the adopted graph. Until explicit recovery,
        // the old local graph must never replace that authoritative candidate.
        if (this.activeAdoption || this.snapshot.adoptionUnknown || useWorkbenchStore.getState().toolsEditLocked) return false;
        const desktop = getDesktopController()?.getStatus();
        const stamp = this.delegate.currentStamp();
        const serialized = this.delegate.serialize();
        if (!serialized.ok || !this.desktopProjectStable(stamp.session) || !desktop || !desktop.hostState) return false;
        const result = await this.request({ type: "sync_project", expectedProjectRevision: desktop.hostState.revision, expectedContext: this.snapshot.state?.context ?? null, projectJson: serialized.text });
        if (!this.stampCurrent(stamp) || !this.desktopProjectStable(stamp.session)
            || getDesktopController()?.getStatus().hostState?.revision !== desktop.hostState.revision) return false;
        if (!result.ok) { this.fail(result.code); return false; }
        const reply = result.reply;
        if (!reply.receipt || reply.receipt.operation !== "sync_project" || !reply.receipt.context || !sameContext(reply.receipt.context, reply.state.context)
            || reply.result !== null || reply.project !== null || !this.isCurrentDocument(reply.state)) { this.protocolUnknown(); return false; }
        return this.acceptState(reply.state);
    }

    private desktopProjectStable(session: string | null): boolean {
        const desktop = getDesktopController()?.getStatus();
        return !!session && !!desktop && desktop.phase === "connected" && desktop.session === session && !!desktop.hostState
            && !desktop.lockedForRecovery && !desktop.handshakePending
            && !desktop.opInFlight && !desktop.continueInFlight && !desktop.hostState.busy && !desktop.hostState.exitBlocked;
    }

    private async runMutation(command: Exclude<GenerationCommand, { type: "state" | "result" | "read_project" }>): Promise<boolean> {
        const stamp = this.delegate.currentStamp();
        const priorState = this.snapshot.state;
        const result = await this.request(command);
        if (!this.stampCurrent(stamp)) return false;
        if (!result.ok) { this.fail(result.code); return false; }
        const reply = result.reply;
        const receipt = reply.receipt;
        if (!receipt || receipt.operation !== command.type || reply.result !== null || reply.project !== null) { this.protocolUnknown(); return false; }
        if (command.type === "submit" && receipt.requestId !== command.requestId) { this.protocolUnknown(); return false; }
        if (command.type !== "submit" && receipt.requestId !== null) { this.protocolUnknown(); return false; }
        if (["cancel", "refresh", "acknowledge"].includes(command.type)) {
            const taskId = (command as { taskId: string }).taskId;
            const source = priorState?.tasks.find((task) => task.id === taskId)?.source ?? null;
            if (receipt.taskId !== taskId || !sameContext(receipt.context, source) || reply.state.tasks.some((task) => task.id === taskId && !sameContext(task.source, source))) { this.protocolUnknown(); return false; }
        }
        if (command.type === "submit") {
            const accepted = reply.state.tasks.find((task) => task.id === receipt.taskId);
            if (receipt.taskId === null || !sameContext(receipt.context, command.context) || !accepted || accepted.requestId !== command.requestId
                || !sameContext(accepted.source, command.context) || accepted.sourceNodeId !== command.sourceNodeId || accepted.purpose !== command.purpose
                || accepted.presetId !== (priorState?.bindings.find((binding) => binding.purpose === command.purpose)?.presetId ?? "")
                || accepted.model !== (priorState?.bindings.find((binding) => binding.purpose === command.purpose)?.model ?? "")) { this.protocolUnknown(); return false; }
        }
        if (["authorize", "revoke"].includes(command.type) && (receipt.context === null || !sameContext(receipt.context, reply.state.context)
            || !sameContext(receipt.context, (command as { context: NonNullable<GenerationState["context"]> }).context) || receipt.taskId !== null)) { this.protocolUnknown(); return false; }
        return this.acceptState(reply.state);
    }

    private acceptState(state: GenerationState): boolean {
        const session = this.delegate.currentStamp().session;
        const fingerprint = JSON.stringify(state);
        if (state.documentSession !== session) {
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
        this.snapshot = { ...this.snapshot, connected: !!session && state.documentSession === session && state.documentRevision > 0,
            state: !!session && state.documentSession === session ? state : null, busy: this.activeAdoption };
        if (this.snapshot.unknownRequestId && state.tasks.some((task) => task.requestId === this.snapshot.unknownRequestId)) {
            this.snapshot = { ...this.snapshot, unknownRequestId: null };
        }
        this.emit();
        return true;
    }
    private isCurrentDocument(state: GenerationState): boolean { return !!this.delegate.currentStamp().session && state.documentSession === this.delegate.currentStamp().session; }
    private stampCurrent(stamp: { projectEpoch: number; editEpoch: number; session: string | null }): boolean {
        const current = this.delegate.currentStamp();
        return !this.disposed && current.projectEpoch === stamp.projectEpoch && current.editEpoch === stamp.editEpoch && current.session === stamp.session;
    }
    private async request(command: GenerationCommand): Promise<GenerationResultEnvelope> {
        if (!isGenerationCommand(command)) return { ok: false, code: "invalid_command" };
        const session = this.delegate.currentStamp().session;
        if (!session || this.disposed) return { ok: false, code: "bridge_unavailable" };
        if (this.pending.size >= MAX_PENDING) return { ok: false, code: "bridge_busy" };
        const id = ++this.nextId;
        if (!Number.isSafeInteger(id)) return { ok: false, code: "bridge_busy" };
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (this.pending.delete(id)) resolve({ ok: false, code: "unknown_result" });
            }, REQUEST_TIMEOUT_MS);
            this.pending.set(id, { resolve, timer });
            try { this.parent.postMessage(makeGenerationRequest(session, id, command), this.origin); }
            catch { this.settle(id, { ok: false, code: "unknown_result" }); }
        });
    }
    private settle(id: number, result: GenerationResultEnvelope): void {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id); clearTimeout(pending.timer); pending.resolve(result);
    }
    private fail(code: GenerationErrorCode): void {
        this.lastFailureCode = code;
        if (["invalid_reply", "bridge_unavailable", "stale_session", "unknown_result", "request_timeout", "stale_context", "stale_catalog", "stale_binding", "stale_task", "transmission_denied", "task_unavailable", "result_unavailable", "exit_in_progress"].includes(code)) {
            this.snapshot = { ...this.snapshot, state: null, preview: code === "unknown_result" || code === "request_timeout" || code === "invalid_reply" ? null : this.snapshot.preview };
            this.emit();
        }
        useWorkbenchStore.getState().notify(code === "unknown_result" || code === "request_timeout" ? "warn" : "error", ERROR_TEXT[code]);
    }
    private protocolUnknown(): void {
        this.snapshot = { ...this.snapshot, connected: false, state: null, adoptionUnknown: this.activeAdoption || this.snapshot.adoptionUnknown };
        this.emit();
    }
    private finishAdoptionUnknown(): void {
        this.activeAdoption = false;
        this.snapshot = { ...this.snapshot, busy: false, adoptionUnknown: true, recoveryProject: null, recoveryContext: null, recoveryDocumentRevision: null, recoveryStamp: null };
        useWorkbenchStore.getState().setGenerationEditLock(true);
        useWorkbenchStore.getState().notify("warn", "采用结果未知，画布已锁定。请读取桌面项目并明确选择恢复。");
        this.emit();
    }
    private abandonStaleAdoption(stamp: { projectEpoch: number; editEpoch: number; session: string | null }): void {
        const current = this.delegate.currentStamp();
        if (current.projectEpoch !== stamp.projectEpoch || current.session !== stamp.session) {
            this.activeAdoption = false;
            useWorkbenchStore.getState().setGenerationEditLock(false);
            this.snapshot = { ...this.snapshot, state: null, preview: null, busy: false, adoptionUnknown: false, recoveryProject: null };
            this.emit();
            return;
        }
        this.finishAdoptionUnknown();
    }
    private emit(): void { this.snapshot = { ...this.snapshot }; for (const listener of [...this.listeners]) listener(); }
}

function sameContext(a: { projectId: string; openGeneration: number; graphVersion: number } | null, b: { projectId: string; openGeneration: number; graphVersion: number } | null): boolean {
    return !!a && !!b && a.projectId === b.projectId && a.openGeneration === b.openGeneration && a.graphVersion === b.graphVersion;
}
function sameOpenProject(a: { projectId: string; openGeneration: number; graphVersion: number } | null, b: { projectId: string; openGeneration: number; graphVersion: number } | null): boolean {
    return !!a && !!b && a.projectId === b.projectId && a.openGeneration === b.openGeneration;
}
function sameProjectGeneration(a: { projectId: string; openGeneration: number; graphVersion: number } | null, b: { projectId: string; openGeneration: number; graphVersion: number } | null): boolean {
    return !!a && !!b && a.projectId === b.projectId && a.openGeneration === b.openGeneration && a.graphVersion > b.graphVersion;
}

let controllerRef: GenerationBridgeController | null = null;
export function getGenerationController(): GenerationBridgeController | null { return controllerRef; }
export function setupGenerationBridge(): void {
    if (controllerRef || window.parent === window) return;
    const parent = window.parent;
    const origin = window.location.origin;
    controllerRef = new GenerationBridgeController(parent, origin, {
        currentStamp: () => {
            const state = useWorkbenchStore.getState();
            return { projectEpoch: state.projectEpoch, editEpoch: state.editEpoch, session: getDesktopController()?.getStatus().session ?? null };
        },
        serialize: () => {
            const state = useWorkbenchStore.getState();
            const project = createProjectDocument({ name: state.projectName, viewport: state.viewport, backgroundMode: state.backgroundMode, nodes: state.nodes, connections: state.connections });
            if (!project.ok) return { ok: false, message: project.errors[0]?.message || "项目内容不完整。" };
            const serialized = serializeProject(project.project);
            return serialized.ok ? { ok: true, text: serialized.text } : { ok: false, message: serialized.errors[0]?.message || "项目内容不完整。" };
        },
        applyAdopted: (json) => useWorkbenchStore.getState().applyGenerationProject(json),
    });
    const controller = controllerRef;
    const onMessage = (event: MessageEvent) => {
        if (event.source !== parent || event.origin !== origin) return;
        controller.handleMessage(event.data);
    };
    const onUnload = () => { window.removeEventListener("message", onMessage); controller.dispose(); controllerRef = null; };
    window.addEventListener("message", onMessage);
    window.addEventListener("pagehide", onUnload);
    void controller.start();
}
