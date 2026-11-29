// 桌面桥控制器（子页侧）：ready/init 握手、请求回执匹配、状态/主题跟随、
// 编辑租约与在途锁。协议细节在 desktop-protocol.ts；window/postMessage 接线在
// desktop-glue.ts（负责 event.source 与同源 origin 校验）。本模块不接触 DOM，
// 测试以合成 transport/delegate 驱动故障与交错路径。
//
// 时序安全规则（docs/GATEWAY.md「W2a 桌面桥接施工契约」）：
// - 握手与项目操作携带完整代际：操作开始即作废在途握手，迟到回复整体忽略；
//   只有"仍是当前代际 + 回执状态确实推进 + 宿主已置脏"的 begin_edit 成功才授予租约。
// - 未知类结果（unknown_result/request_timeout/invalid_reply）保持独立恢复锁并清空租约；
//   状态查询与推送只跟随版本，不解除任何锁。
// - 门在放行前复验宿主当前限制：busy、退出阻断、恢复/继续编辑在途。
import type { WorkbenchEditGate, WorkbenchEditIntent } from "./workbench-store";
import {
    DESKTOP_CHANNEL,
    desktopErrorText,
    isUnknownOutcomeCode,
    makeReadyMessage,
    makeRequestMessage,
    parseIncomingMessage,
    type DesktopCommand,
    type DesktopIncomingMessage,
    type DesktopOutgoingMessage,
    type DesktopProjectState,
    type DesktopReplyResult,
    type DesktopTheme,
} from "./desktop-protocol";

export type DesktopOpKind = "save" | "discard" | "replace";

export type DesktopBridgeStatus = {
    phase: "connecting" | "connected";
    session: string | null;
    hostState: DesktopProjectState | null;
    theme: DesktopTheme | null;
    lockedForRecovery: boolean;
    leaseGranted: boolean;
    handshakePending: boolean;
    opInFlight: DesktopOpKind | null;
    continueInFlight: boolean;
    lastFailureCode: string | null;
    savedStatus: "saved" | "cancelled" | "failed" | "unknown" | null;
    savedFileName: string | null;
};

export type DesktopDelegate = {
    notify: (kind: "info" | "warn" | "error", text: string) => void;
    toolsEditLocked?: () => boolean;
    // 工具围栏存续时 discard 仍须可操作（显式丢弃是唯一能清除保留恢复记录的入口）；
    // 只有围栏所有者（tools-bridge）在存在待恢复记录且无服务在途时才放行。
    toolsDiscardable?: () => boolean;
    // 保存前按 W1 项目格式与硬预算序列化当前画布；失败时不发起请求。
    serializeForSave: () => { ok: true; text: string } | { ok: false; message: string };
    // discard 匹配成功回执后才清空本地图/选择/历史。
    resetLocalProject: () => void;
};

export type DesktopTransport = {
    post: (message: DesktopOutgoingMessage) => void;
};

export type DesktopScheduler = {
    delay: (fn: () => void, ms: number) => () => void;
};

const defaultScheduler: DesktopScheduler = {
    delay: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
    },
};

const READY_RETRY_DELAYS_MS = [1_500, 3_000, 4_500];
// 变更/查询请求的回执等待上界：超时按 unknown_result 收口（不能假定未执行），不自动重发。
export const REQUEST_TIMEOUT_MS = 10_000;
// 待握手的编辑意图队列上界：离散意图按序排队，超出后拒绝新意图而不是静默丢弃旧意图。
export const MAX_CAPTURED_INTENTS = 32;
// 同时未决的请求上界（正常至多一两个；防御性上限）。
const MAX_PENDING_REQUESTS = 16;

type PendingOp = {
    kind: DesktopOpKind;
    requestRevision: number;
    superseded: boolean;
    applyImport?: () => void;
};

function sameProjectState(a: DesktopProjectState, b: DesktopProjectState): boolean {
    return a.revision === b.revision && a.dirty === b.dirty && a.exitBlocked === b.exitBlocked && a.busy === b.busy;
}

export class DesktopBridgeController {
    readonly gate: WorkbenchEditGate;

    private readonly transport: DesktopTransport;
    private readonly delegate: DesktopDelegate;
    private readonly scheduler: DesktopScheduler;
    private readonly listeners = new Set<() => void>();
    private readonly pendingReplies = new Map<number, (result: DesktopReplyResult) => void>();

    private session: string | null = null;
    private nextRequestId = 0;
    private retryCancel: (() => void) | null = null;
    private retryIndex = 0;
    private disposed = false;
    private denyNotified = false;
    private lastDeniedText: string | null = null;
    private revisionConflictNotified = false;
    // 门代际：项目操作/继续编辑开始即递增，作废在途握手，迟到回复不得授予租约或解锁。
    private gateGeneration = 0;
    // 待握手的编辑意图：离散意图按序排队，连续输入/手势按 key 合并保留最新。
    private captured: Array<{ key: string | null; intent: WorkbenchEditIntent }> = [];
    private handshakeInFlight = false;
    private stateQuery: Promise<void> | null = null;
    private op: PendingOp | null = null;
    private snapshot: DesktopBridgeStatus;

    constructor(options: { transport: DesktopTransport; delegate: DesktopDelegate; scheduler?: DesktopScheduler }) {
        this.transport = options.transport;
        this.delegate = options.delegate;
        this.scheduler = options.scheduler ?? defaultScheduler;
        this.snapshot = {
            phase: "connecting",
            session: null,
            hostState: null,
            theme: null,
            lockedForRecovery: false,
            leaseGranted: false,
            handshakePending: false,
            opInFlight: null,
            continueInFlight: false,
            lastFailureCode: null,
            savedStatus: null,
            savedFileName: null,
        };
        this.gate = {
            admit: (intent) => this.admitIntent(intent),
            cancelGestureIntents: () => {
                this.captured = this.captured.filter((entry) => entry.key === null || !entry.key.startsWith("gesture:"));
            },
            resetCaptured: () => {
                this.captured = [];
            },
            dropPending: (key) => {
                // 撤回到已提交值时按字段 key 丢弃待握手意图：旧值不得在租约到达后重放。
                this.captured = this.captured.filter((entry) => entry.key !== key);
            },
        };
    }

    getStatus(): DesktopBridgeStatus {
        return this.snapshot;
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    start(): void {
        this.sendReady();
        this.scheduleReadyRetry();
    }

    dispose(): void {
        this.disposed = true;
        if (this.retryCancel) {
            this.retryCancel();
            this.retryCancel = null;
        }
        // 卸载只使前端请求失效（按 unknown_result 收口，等待方由 disposed 守卫吞掉），
        // 不代表宿主变更未执行；宿主侧未收口记录由父页保留。
        const pending = [...this.pendingReplies.values()];
        this.pendingReplies.clear();
        for (const resolve of pending) resolve({ ok: false, code: "unknown_result" });
        if (this.op) this.op.superseded = true;
        this.op = null;
        this.captured = [];
        this.handshakeInFlight = false;
        this.snapshot.handshakePending = false;
        this.snapshot.opInFlight = null;
        this.snapshot.continueInFlight = false;
    }

    // glue 已校验 event.source 与同源 origin；这里负责精确字段与 session。
    handleMessage(data: unknown): void {
        if (this.disposed) return;
        const message: DesktopIncomingMessage | null = parseIncomingMessage(data);
        if (!message) {
            this.settleUnparseableReply(data);
            return;
        }
        switch (message.type) {
            case "init":
                this.handleInit(message);
                break;
            case "reply":
                this.handleReply(message);
                break;
            case "state":
                if (this.isCurrentSession(message.session)) this.applyState(message.state);
                break;
            case "theme":
                if (this.isCurrentSession(message.session)) {
                    this.snapshot.theme = message.theme;
                    this.emit();
                }
                break;
        }
    }

    // 严格解析失败但呈 reply 形状的消息：若属于当前会话且命中待决请求，立即按 invalid_reply
    // 收口（未知保锁），不等超时；其余形状不明的消息仍整体忽略。
    private settleUnparseableReply(data: unknown): void {
        if (typeof data !== "object" || data === null || Array.isArray(data)) return;
        const record = data as Record<string, unknown>;
        if (record.channel !== DESKTOP_CHANNEL || record.type !== "reply") return;
        if (typeof record.session !== "string" || !this.isCurrentSession(record.session)) return;
        if (typeof record.id !== "number" || !Number.isSafeInteger(record.id) || record.id < 1) return;
        const resolve = this.pendingReplies.get(record.id);
        if (!resolve) return;
        this.pendingReplies.delete(record.id);
        resolve({ ok: false, code: "invalid_reply" });
    }

    // ---- 命令入口（UI 调用）----

    async runSave(): Promise<void> {
        if (this.delegate.toolsEditLocked?.()) return;
        if (!this.ensureCommandable("保存")) return;
        if (this.snapshot.continueInFlight) {
            this.delegate.notify("warn", "正在恢复编辑许可，请稍后再保存。");
            return;
        }
        // 恢复锁只由显式 continue_editing / 清空 / 确认替换成功解除，期间不得编辑或保存。
        if (this.snapshot.lockedForRecovery) {
            this.notifyLockedOnce("上次会话存在未收口的编辑，请先「继续编辑」再保存。");
            return;
        }
        if (this.op) {
            this.notifyLockedOnce("已有保存/清空/替换在进行中，请等待完成。");
            return;
        }
        if (this.handshakeInFlight || this.captured.length) {
            this.delegate.notify("warn", "正在同步编辑许可，请稍后再保存。");
            return;
        }
        const serialized = this.delegate.serializeForSave();
        if (!serialized.ok) {
            this.delegate.notify("error", `保存失败：${serialized.message}`);
            return;
        }
        const revision = this.requireRevision();
        if (revision === null) return;
        const dirtyAtStart = this.snapshot.hostState!.dirty;
        const op: PendingOp = { kind: "save", requestRevision: revision, superseded: false };
        this.beginOp(op);
        const result = await this.request({ type: "save", expectedRevision: revision, projectJson: serialized.text });
        if (this.settleOp(op)) return;
        if (!result.ok) {
            const unknown = this.noteResultCode(result.code);
            this.snapshot.savedStatus = unknown ? "unknown" : "failed";
            if (unknown) {
                this.delegate.notify("error", `保存结果未知：${desktopErrorText(result.code)}。已锁定编辑，请先「查询状态」或「继续编辑」。`);
            } else {
                this.delegate.notify("error", `保存被拒绝：${desktopErrorText(result.code)}，画布草稿已保留。`);
                void this.refreshState();
            }
            this.emit();
            return;
        }
        const receipt = result.reply.receipt;
        const returned = result.reply.state;
        if (!receipt || receipt.expectedRevision !== revision || receipt.committedRevision !== returned.revision
            || returned.revision <= revision || returned.busy || (receipt.status === "written" && returned.exitBlocked)
            || returned.dirty !== (receipt.status === "cancelled" ? dirtyAtStart : false)
            || !this.applyState(returned)) {
            this.snapshot.savedStatus = "failed";
            this.rejectInvalidReply("保存回复与本次操作不一致", "保存");
            return;
        }
        if (receipt.status === "cancelled") {
            this.snapshot.savedStatus = "cancelled";
            this.delegate.notify("info", "已取消保存，画布内容保留。");
            this.emit();
            return;
        }
        // written：必须与本次请求的发起版本、回执 state.revision 一致，且只更新保存状态，绝不清图/历史。
        this.snapshot.savedStatus = "saved";
        this.snapshot.savedFileName = receipt.fileName;
        // 宿主已清 dirty；下一次实际修改需重新握手取得租约。
        this.snapshot.leaseGranted = false;
        this.delegate.notify("info", `已保存到 ${receipt.fileName}`);
        this.emit();
    }

    async runDiscard(): Promise<{ session: string; expectedRevision: number; committedRevision: number } | null> {
        // 工具围栏期间普通新建被冻结拦下；显式丢弃（存在待恢复记录）仍可操作，
        // 由围栏所有者经 toolsDiscardable 准许，避免待恢复入口被永久锁死。
        if (this.delegate.toolsEditLocked?.() && !this.delegate.toolsDiscardable?.()) return null;
        if (!this.ensureCommandable("新建")) return null;
        if (this.snapshot.continueInFlight) {
            this.delegate.notify("warn", "正在恢复编辑许可，请稍后再新建。");
            return null;
        }
        if (this.op) {
            this.notifyLockedOnce("已有保存/清空/替换在进行中，请等待完成。");
            return null;
        }
        const session = this.snapshot.session;
        if (session === null) return null;
        const revision = this.requireRevision();
        if (revision === null) return null;
        const op: PendingOp = { kind: "discard", requestRevision: revision, superseded: false };
        this.beginOp(op);
        const result = await this.request({ type: "discard", expectedRevision: revision });
        if (this.settleOp(op)) return null;
        if (!result.ok) {
            this.noteResultCode(result.code);
            if (isUnknownOutcomeCode(result.code)) {
                this.delegate.notify("error", `新建结果未知：${desktopErrorText(result.code)}。已锁定编辑，请先「查询状态」或「继续编辑」。`);
            } else {
                this.delegate.notify("error", `新建被拒绝：${desktopErrorText(result.code)}，当前画布保留。`);
                void this.refreshState();
            }
            this.emit();
            return null;
        }
        // 普通命令回执 receipt 必须为 null；形状不符按无效回包保留未知锁。
        if (result.reply.receipt || !this.acceptMutationState(result.reply.state, revision, false)) {
            this.rejectInvalidReply("新建", "新建");
            return null;
        }
        this.snapshot.lockedForRecovery = false;
        this.snapshot.leaseGranted = false;
        this.snapshot.savedStatus = null;
        this.snapshot.savedFileName = null;
        this.captured = [];
        this.clearDeniedNotice();
        // 匹配成功回执后才清空本地图/选择/历史。
        this.delegate.resetLocalProject();
        this.delegate.notify("info", "已新建空项目。");
        this.emit();
        return { session, expectedRevision: revision, committedRevision: result.reply.state.revision };
    }

    async runReplace(projectName: string, applyImport: () => void): Promise<void> {
        if (this.delegate.toolsEditLocked?.()) return;
        if (!this.ensureCommandable("导入")) return;
        if (this.snapshot.continueInFlight) {
            this.delegate.notify("warn", "正在恢复编辑许可，请稍后再导入。");
            return;
        }
        if (this.op) {
            this.notifyLockedOnce("已有保存/清空/替换在进行中，请等待完成。");
            return;
        }
        const revision = this.requireRevision();
        if (revision === null) return;
        const op: PendingOp = { kind: "replace", requestRevision: revision, superseded: false, applyImport };
        this.beginOp(op);
        const result = await this.request({ type: "replace", expectedRevision: revision });
        if (this.settleOp(op)) return;
        if (!result.ok) {
            this.noteResultCode(result.code);
            if (isUnknownOutcomeCode(result.code)) {
                this.delegate.notify("error", `导入「${projectName}」结果未知：${desktopErrorText(result.code)}。已锁定编辑，请先「查询状态」或「继续编辑」。`);
            } else {
                this.delegate.notify("error", `导入「${projectName}」被拒绝：${desktopErrorText(result.code)}，当前画布保留。`);
                void this.refreshState();
            }
            this.emit();
            return;
        }
        if (result.reply.receipt || !this.acceptMutationState(result.reply.state, revision, true)) {
            this.rejectInvalidReply("导入", "导入");
            return;
        }
        this.snapshot.lockedForRecovery = false;
        // replace 推进版本并标 dirty，导入后即持租约；提示仍需保存。
        this.snapshot.leaseGranted = true;
        this.snapshot.savedStatus = null;
        this.snapshot.savedFileName = null;
        this.captured = [];
        this.clearDeniedNotice();
        applyImport();
        this.delegate.notify("warn", `已导入「${projectName}」，尚未保存。`);
        this.emit();
    }

    /** Acquire the same edit lease before a confirmed external operation edits the graph. */
    async prepareExternalEdit(): Promise<boolean> {
        const session = this.snapshot.session;
        const eligible = () => !this.disposed && !!session && this.snapshot.session === session
            && this.snapshot.phase === "connected" && !this.snapshot.lockedForRecovery
            && !this.op && !this.snapshot.continueInFlight && !this.snapshot.hostState?.busy
            && !this.snapshot.hostState?.exitBlocked;
        if (!eligible() || this.handshakeInFlight) return false;
        if (!this.snapshot.leaseGranted) await this.beginEditHandshake();
        return eligible() && this.snapshot.leaseGranted;
    }

    async runContinueEditing(): Promise<void> {
        if (this.delegate.toolsEditLocked?.()) return;
        if (this.disposed || this.snapshot.phase !== "connected") return;
        if (this.snapshot.continueInFlight) return;
        const revision = this.requireRevision();
        if (revision === null) return;
        this.snapshot.continueInFlight = true;
        // 用户明确保留本地图时立即封住旧变更的本地完成回调；不能等恢复回复才封住清空。
        if (this.op) this.op.superseded = true;
        this.op = null;
        this.snapshot.opInFlight = null;
        this.snapshot.lockedForRecovery = true;
        this.snapshot.leaseGranted = false;
        // 作废在途握手：继续编辑推进版本后，旧握手回复不得再授予租约。
        this.invalidateHandshake();
        this.emit();
        const result = await this.request({ type: "continue_editing", expectedRevision: revision });
        if (this.disposed) return;
        this.snapshot.continueInFlight = false;
        if (!result.ok) {
            this.noteResultCode(result.code);
            if (isUnknownOutcomeCode(result.code)) {
                this.snapshot.leaseGranted = false;
                this.delegate.notify("error", `继续编辑结果未知：${desktopErrorText(result.code)}。恢复锁保留，请先「查询状态」再试。`);
            } else {
                this.delegate.notify("error", `继续编辑被拒绝：${desktopErrorText(result.code)}。`);
                void this.refreshState();
            }
            this.emit();
            return;
        }
        // 普通命令回执 receipt 必须为 null。
        if (result.reply.receipt || !this.acceptMutationState(result.reply.state, revision, true)) {
            this.rejectInvalidReply("继续编辑", "继续编辑");
            return;
        }
        // 已在发起恢复时封住旧操作；匹配回复后才解除当前恢复锁。
        this.snapshot.lockedForRecovery = false;
        this.snapshot.leaseGranted = true;
        this.snapshot.savedStatus = null;
        this.clearDeniedNotice();
        this.drainCapturedIntents();
        this.delegate.notify("info", "已继续编辑，当前画布标记为未保存。");
        this.emit();
    }

    refreshState(): Promise<void> {
        // 状态查询合并并发；查询失败/超时只保持现状，不解除任何锁。
        if (this.stateQuery) return this.stateQuery;
        this.stateQuery = (async () => {
            try {
                if (this.disposed || this.snapshot.phase !== "connected") return;
                const result = await this.request({ type: "state" });
                if (this.disposed) return;
                if (result.ok) this.applyState(result.reply.state);
            } finally {
                this.stateQuery = null;
            }
        })();
        return this.stateQuery;
    }

    // ---- 编辑门（workbench-store 调用）----

    private admitIntent(intent: WorkbenchEditIntent): "allow" | "defer" | "deny" {
        if (this.disposed || this.snapshot.phase !== "connected") {
            this.notifyLockedOnce("桌面桥未连接，编辑已锁定。");
            return "deny";
        }
        if (this.snapshot.lockedForRecovery) {
            this.notifyLockedOnce("上次会话存在未收口的编辑或保存，请先「继续编辑」或新建/导入项目。");
            return "deny";
        }
        if (this.op) {
            this.notifyLockedOnce(this.op.kind === "save" ? "正在保存，画布已锁定。" : "项目操作进行中，画布已锁定。");
            return "deny";
        }
        if (this.snapshot.continueInFlight) {
            this.notifyLockedOnce("正在恢复编辑许可，请稍候再修改画布。");
            return "deny";
        }
        // 持有租约也必须复验宿主当前限制：busy、退出阻断期间一律拒绝。
        const host = this.snapshot.hostState;
        if (host?.busy) {
            this.notifyLockedOnce("应用正在处理保存或项目操作，画布已锁定。");
            return "deny";
        }
        if (host?.exitBlocked) {
            this.notifyLockedOnce("退出确认进行中，请先处理退出提示，或「继续编辑」取消退出。");
            return "deny";
        }
        if (this.snapshot.leaseGranted) {
            this.clearDeniedNotice();
            return "allow";
        }
        if (!this.captureIntent(intent)) {
            this.notifyLockedOnce("待确认的编辑过多，请等待当前编辑许可同步完成。");
            return "deny";
        }
        void this.beginEditHandshake();
        return "defer";
    }

    // 队列有界：keyed 意图合并不占新名额，新离散意图超出上界后拒绝。
    private captureIntent(intent: WorkbenchEditIntent): boolean {
        if (intent.key) {
            const existing = this.captured.find((entry) => entry.key === intent.key);
            if (existing) {
                existing.intent = intent;
                return true;
            }
        }
        if (this.captured.length >= MAX_CAPTURED_INTENTS) {
            return false;
        }
        this.captured.push({ key: intent.key, intent });
        return true;
    }

    private drainCapturedIntents(): void {
        const captured = this.captured;
        this.captured = [];
        for (const entry of captured) entry.intent.replay();
    }

    private async beginEditHandshake(): Promise<void> {
        if (this.handshakeInFlight || this.snapshot.leaseGranted) return;
        const revision = this.requireRevision();
        if (revision === null) {
            this.captured = [];
            return;
        }
        const generation = this.gateGeneration;
        this.handshakeInFlight = true;
        this.snapshot.handshakePending = true;
        this.emit();
        const result = await this.request({ type: "begin_edit", expectedRevision: revision });
        if (this.disposed) return;
        // 迟到/被取代的握手：期间的项目操作已推进代际并吸收其宿主效果，
        // 任何结果都不得授予租约、清图或解锁（P1 迟到握手恢复旧许可）。
        if (generation !== this.gateGeneration) {
            this.emit();
            return;
        }
        this.handshakeInFlight = false;
        this.snapshot.handshakePending = false;
        if (result.ok) {
            // 必须推进发起版本；允许事件先到的同版同内容回执，仍只由匹配回复授予许可。
            if (!result.reply.receipt && this.acceptMutationState(result.reply.state, revision, true)) {
                this.snapshot.leaseGranted = true;
                this.clearDeniedNotice();
                this.drainCapturedIntents();
            } else {
                this.captured = [];
                this.rejectInvalidReply("编辑回复与本次操作不一致", "编辑");
            }
        } else {
            this.captured = [];
            const unknown = this.noteResultCode(result.code);
            if (unknown) {
                this.delegate.notify("error", `编辑许可结果未知：${desktopErrorText(result.code)}。已锁定编辑，请先「继续编辑」。`);
            } else {
                this.delegate.notify("error", `编辑许可被拒绝：${desktopErrorText(result.code)}，改动未提交，请重试。`);
                void this.refreshState();
            }
        }
        this.emit();
    }

    // ---- 内部 ----

    private sendReady(): void {
        if (this.disposed || this.snapshot.phase === "connected") return;
        this.transport.post(makeReadyMessage());
    }

    private scheduleReadyRetry(): void {
        if (this.retryIndex >= READY_RETRY_DELAYS_MS.length) return;
        const delay = READY_RETRY_DELAYS_MS[this.retryIndex];
        this.retryIndex += 1;
        this.retryCancel = this.scheduler.delay(() => {
            this.retryCancel = null;
            if (this.disposed || this.snapshot.phase === "connected") return;
            this.sendReady();
            this.scheduleReadyRetry();
        }, delay);
    }

    private isCurrentSession(session: string): boolean {
        return this.snapshot.phase === "connected" && this.session === session;
    }

    private handleInit(message: Extract<DesktopIncomingMessage, { type: "init" }>): void {
        if (this.snapshot.phase === "connected") {
            if (!this.isCurrentSession(message.session)) return;
            // 同 session 重发：只更新状态/主题，不重置编辑与待决请求；恢复锁只升不降。
            this.applyState(message.state);
            this.snapshot.theme = message.theme;
            if (message.recoveryRequired || message.state.busy) this.snapshot.lockedForRecovery = true;
            this.emit();
            return;
        }
        this.session = message.session;
        this.snapshot.phase = "connected";
        this.snapshot.session = message.session;
        this.snapshot.lockedForRecovery = message.recoveryRequired || message.state.busy;
        this.snapshot.leaseGranted = message.state.dirty && !this.snapshot.lockedForRecovery;
        this.applyState(message.state);
        this.snapshot.theme = message.theme;
        if (this.retryCancel) {
            this.retryCancel();
            this.retryCancel = null;
        }
        this.emit();
    }

    private handleReply(message: Extract<DesktopIncomingMessage, { type: "reply" }>): void {
        if (!this.isCurrentSession(message.session)) return;
        const resolve = this.pendingReplies.get(message.id);
        if (!resolve) return;
        this.pendingReplies.delete(message.id);
        resolve(message.result);
    }

    // 状态按 revision 单调接收；同修订不同内容拒绝，查询与推送都不解除任何锁。
    // 相同状态也可作为匹配命令的证据：事件先到不能吃掉随后返回的命令回执。
    private applyState(next: DesktopProjectState): boolean {
        const current = this.snapshot.hostState;
        if (current) {
            if (next.revision < current.revision) return false;
            if (next.revision === current.revision) {
                if (!sameProjectState(next, current) && !this.revisionConflictNotified) {
                    this.revisionConflictNotified = true;
                    this.delegate.notify("error", "桌面状态版本冲突，已忽略该次更新。");
                }
                return sameProjectState(next, current);
            }
        }
        this.snapshot.hostState = next;
        // 宿主转 clean 即本地租约失效（写入回执/丢弃已收口）；恢复锁不受状态更新影响。
        if (!next.dirty) this.snapshot.leaseGranted = false;
        this.emit();
        return true;
    }

    private request(command: DesktopCommand): Promise<DesktopReplyResult> {
        const id = (this.nextRequestId += 1);
        return new Promise((resolve) => {
            if (!Number.isSafeInteger(id) || this.pendingReplies.size >= MAX_PENDING_REQUESTS) {
                resolve({ ok: false, code: "bridge_busy" });
                return;
            }
            const cancelTimeout = this.scheduler.delay(() => {
                // 超时按未知结果收口：不能假定宿主未执行，也不自动重发变更。
                if (this.pendingReplies.delete(id)) resolve({ ok: false, code: "unknown_result" });
            }, REQUEST_TIMEOUT_MS);
            this.pendingReplies.set(id, (result) => {
                cancelTimeout();
                resolve(result);
            });
            try {
                this.transport.post(makeRequestMessage(this.session as string, id, command));
            } catch {
                const settle = this.pendingReplies.get(id);
                this.pendingReplies.delete(id);
                settle?.({ ok: false, code: "unknown_result" });
            }
        });
    }

    private acceptMutationState(state: DesktopProjectState, expectedRevision: number, dirty: boolean): boolean {
        return state.revision > expectedRevision && state.dirty === dirty && !state.busy && !state.exitBlocked
            && this.applyState(state);
    }

    private beginOp(op: PendingOp): void {
        // 项目操作与未结握手不得无保护交错：操作开始即作废在途握手。
        this.invalidateHandshake();
        this.op = op;
        this.snapshot.opInFlight = op.kind;
        this.emit();
    }

    private invalidateHandshake(): void {
        this.gateGeneration += 1;
        this.handshakeInFlight = false;
        this.snapshot.handshakePending = false;
        this.captured = [];
    }

    // 返回 true 表示该操作已被继续编辑收口，其迟到回执必须整体忽略。
    private settleOp(op: PendingOp): boolean {
        if (op.superseded || this.op !== op) return true;
        this.op = null;
        this.snapshot.opInFlight = null;
        this.clearDeniedNotice();
        this.emit();
        return false;
    }

    // 未知类结果保持独立恢复锁并清空租约；确定性拒绝只记录码，不改变锁。
    private noteResultCode(code: string): boolean {
        this.snapshot.lastFailureCode = code;
        if (!isUnknownOutcomeCode(code)) return false;
        this.snapshot.lockedForRecovery = true;
        this.snapshot.leaseGranted = false;
        return true;
    }

    // 回包形状/回执与请求不匹配：结果未知，保持恢复锁并重查状态；label 用于提示文案。
    private rejectInvalidReply(description: string, label: string): void {
        this.noteResultCode("invalid_reply");
        this.delegate.notify("error", `${description}，${label}结果未知，已锁定编辑，请先「查询状态」或「继续编辑」。`);
        void this.refreshState();
        this.emit();
    }

    private requireRevision(): number | null {
        if (this.disposed || this.snapshot.phase !== "connected" || !this.snapshot.hostState) {
            this.delegate.notify("warn", "桌面桥未连接，操作不可用。");
            return null;
        }
        return this.snapshot.hostState.revision;
    }

    private ensureCommandable(label: string): boolean {
        if (this.disposed || this.snapshot.phase !== "connected") {
            this.delegate.notify("warn", `桌面桥未连接，无法${label}。`);
            return false;
        }
        return true;
    }

    private notifyLockedOnce(text: string): void {
        // 同一原因只提示一次；拒绝原因变化时重新提示，避免静默换锁。
        if (this.denyNotified && this.lastDeniedText === text) return;
        this.denyNotified = true;
        this.lastDeniedText = text;
        this.delegate.notify("warn", text);
    }

    private clearDeniedNotice(): void {
        this.denyNotified = false;
        this.lastDeniedText = null;
    }

    private emit(): void {
        this.snapshot = { ...this.snapshot };
        for (const listener of [...this.listeners]) listener();
    }
}

export { DESKTOP_CHANNEL };
