// W2c 工具桥控制器交错回归：真实 store + 合成父页驱动。
// 覆盖：pending 自动服务与围栏冻结窗口、requiresEdit 先租约后重捕获、
// 提交链核对与一次整组撤销、未知保锁与 state 终态收口、恢复/明确丢弃、
// 批准预留、会话与代际隔离、不同锁所有者互不相认。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkbenchEditGate, setWorkbenchEditGate, useWorkbenchStore } from "../src/workbench/workbench-store";
import { ToolsBridgeController, setupToolsBridge } from "../src/workbench/tools-bridge";
import { TOOLS_CHANNEL, type ToolsCommand, type ToolsState, type ToolOutput, type ToolRequestView } from "../src/workbench/tools-protocol";
import { createProjectDocument, parseProject, serializeProject } from "../src/workbench/project-format";
import { makeImageNode, makeProject, makeTextNode } from "./fixtures";

const mocks = vi.hoisted(() => ({
    hostStatus: null as Record<string, unknown> | null,
    prepareLease: true,
    leaseCalls: 0,
    onLease: null as null | (() => void),
    generationStatus: { busy: false, adoptionUnknown: false } as Record<string, unknown> | null,
    discardCalls: 0,
    onDiscard: null as null | (() => void),
    generationListeners: new Set<() => void>(),
}));

vi.mock("../src/workbench/desktop-glue", () => ({
    getDesktopController: () => ({
        getStatus: () => mocks.hostStatus,
        subscribe: () => () => {},
        prepareExternalEdit: async () => {
            mocks.leaseCalls += 1;
            mocks.onLease?.();
            return mocks.prepareLease;
        },
        runDiscard: async () => {
            mocks.discardCalls += 1;
            if (!mocks.onDiscard) return null;
            mocks.onDiscard?.();
            return { session: SESSION, expectedRevision: 4, committedRevision: 5 };
        },
    }),
}));
vi.mock("../src/workbench/generation-bridge", () => ({
    getGenerationController: () => ({ getStatus: () => mocks.generationStatus, subscribe: (listener: () => void) => {
        mocks.generationListeners.add(listener);
        return () => mocks.generationListeners.delete(listener);
    } }),
}));

const SESSION = "sess-tools";
const CONTEXT = { projectId: "project-1", openGeneration: 1, graphVersion: 1 };
const ORIGIN = "http://localhost";

const allowGate: WorkbenchEditGate = { admit: () => "allow", cancelGestureIntents: () => {}, resetCaptured: () => {}, dropPending: () => {} };

function store() {
    return useWorkbenchStore.getState();
}

function serializeCurrent(): string {
    const state = useWorkbenchStore.getState();
    const document = createProjectDocument({ name: state.projectName, viewport: state.viewport, backgroundMode: state.backgroundMode, nodes: state.nodes, connections: state.connections });
    if (!document.ok) throw new Error("store not serializable");
    const serialized = serializeProject(document.project);
    if (!serialized.ok) throw new Error("store not serializable");
    return serialized.text;
}

function request(overrides: Partial<ToolRequestView> = {}): ToolRequestView {
    return { id: "req-1", clientRequestId: "cr-1", batchId: "batch-1", name: "read_graph", origin: "assistant", requiresEdit: false, ...overrides };
}

function output(requestId: string, status: ToolOutput["status"], overrides: Partial<ToolOutput> = {}): ToolOutput {
    return { requestId, batchId: "batch-1", context: CONTEXT, status, graph: null, nodeTypes: null, issues: [], proposalId: null, code: null, ...overrides };
}

function hostState(overrides: Partial<ToolsState> = {}): ToolsState {
    return {
        revision: 1, documentRevision: 2, documentSession: SESSION, context: CONTEXT,
        policyRevision: 1, collaborationAllowed: false, pending: [], proposals: [], delivery: null, outputs: [], exitBlocked: false,
        ...overrides,
    };
}

function ok(reply: unknown) {
    return { ok: true, reply };
}

describe("tools bridge controller", () => {
    let host: ToolsState;
    let sent: Array<{ id: number; command: ToolsCommand }>;
    let controller: ToolsBridgeController;
    let continueEditing: ReturnType<typeof vi.fn>;
    /** service 回包脚本：函数在回包时求值，可读取当次命令；undefined 表示不应答。 */
    let serviceScript: { result?: unknown };
    let commandScript: (command: ToolsCommand) => unknown | undefined;

    function sendReply(id: number, result: unknown, sessionValue = SESSION) {
        controller.handleMessage({ channel: TOOLS_CHANNEL, type: "reply", session: sessionValue, id, result });
    }

    function pushState(state: ToolsState) {
        controller.handleMessage({ channel: TOOLS_CHANNEL, type: "state", session: SESSION, state });
    }

    async function flush() {
        for (let round = 0; round < 4; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    }

    function serviceCommands() {
        return sent.filter((item) => item.command.type === "service");
    }

    function lastService() {
        const entry = serviceCommands().at(-1);
        if (!entry) throw new Error("no service command sent");
        return entry;
    }

    beforeEach(() => {
        mocks.hostStatus = {
            phase: "connected", session: SESSION,
            hostState: { revision: 4, dirty: true, exitBlocked: false, busy: false },
            opInFlight: null, continueInFlight: false, lockedForRecovery: false, handshakePending: false,
        };
        mocks.prepareLease = true;
        mocks.leaseCalls = 0;
        mocks.onLease = null;
        mocks.discardCalls = 0;
        mocks.onDiscard = null;
        mocks.generationStatus = { busy: false, adoptionUnknown: false };
        useWorkbenchStore.getState().setToolsEditLock(false);
        useWorkbenchStore.getState().setGenerationEditLock(false);
        useWorkbenchStore.getState().releaseToolsFreeze("tools-controller");
        setWorkbenchEditGate(allowGate);
        useWorkbenchStore.getState().resetProject();
        useWorkbenchStore.setState({ nodes: [makeTextNode("text-1")], connections: [], projectName: "合成项目" });

        host = hostState();
        sent = [];
        serviceScript = {};
        // 默认 state 查询返回当前宿主投影；其余命令按测试覆写。
        commandScript = (command) => (command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined);
        continueEditing = vi.fn();

        const parent = {
            postMessage: (message: { id: number; command: ToolsCommand }) => {
                sent.push({ id: message.id, command: message.command });
                if (message.command.type === "service") {
                    const script = serviceScript.result;
                    if (script !== undefined) {
                        queueMicrotask(() => sendReply(message.id, typeof script === "function" ? (script as () => unknown)() : script));
                    }
                    return;
                }
                const scripted = commandScript(message.command);
                if (scripted !== undefined) queueMicrotask(() => sendReply(message.id, scripted));
            },
        } as unknown as Window;

        controller = new ToolsBridgeController(parent, ORIGIN, {
            currentStamp: () => ({
                projectEpoch: useWorkbenchStore.getState().projectEpoch,
                editEpoch: useWorkbenchStore.getState().editEpoch,
                session: (mocks.hostStatus?.session as string | null) ?? null,
            }),
            settleInput: () => useWorkbenchStore.getState().settlePendingInput(),
            serialize: () => ({ ok: true, text: serializeCurrent() }),
            applyDelivered: (beforeJson, afterJson, installation) => useWorkbenchStore.getState().applyToolsDelivery(beforeJson, afterJson, installation),
            continueEditing,
        }, { timeoutMs: 60 });
    });

    afterEach(() => {
        controller.dispose();
        useWorkbenchStore.getState().setToolsEditLock(false);
        useWorkbenchStore.getState().setGenerationEditLock(false);
        useWorkbenchStore.getState().releaseToolsFreeze("tools-controller");
        setWorkbenchEditGate(null);
    });

    it("auto-serves a pending read inside a fence window without taking the edit lease", async () => {
        const frozenText = serializeCurrent();
        host = hostState({ pending: [request()] });
        serviceScript.result = () => {
            host = { ...host, revision: 2, pending: [], outputs: [output("req-1", "read")] };
            return ok({ state: host, receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null });
        };
        pushState(host);
        await flush();

        const command = lastService().command as Extract<ToolsCommand, { type: "service" }>;
        expect(command.requestId).toBe("req-1");
        expect(command.expectedProjectRevision).toBe(4);
        expect(command.expectedContext).toEqual(CONTEXT);
        expect(command.projectJson).toBe(frozenText);
        expect(mocks.leaseCalls).toBe(0);
        // 终态到达后围栏释放，图未变、未记历史。
        expect(store().toolsEditLocked).toBe(false);
        expect(store().nodes.map((node) => node.id)).toEqual(["text-1"]);
        expect(store().history.past).toHaveLength(0);
        expect(controller.getStatus().state?.outputs[0]?.status).toBe("read");
    });

    it("keeps the recovery fence when discard and the following state read fail", async () => {
        host = hostState({ delivery: { requestId: "req-1", batchId: "batch-1", context: CONTEXT }, outputs: [output("req-1", "committed")] });
        pushState(host);
        commandScript = () => ({ ok: false, code: "unknown_result" });
        expect(await controller.discardRecovery()).toBe(false);
        expect(store().toolsEditLocked).toBe(true);
    });

    it("settles an older service reply against newer terminal state evidence", async () => {
        host = hostState({ pending: [request()] });
        pushState(host);
        await flush();
        const old = hostState({ revision: 2, outputs: [output("req-1", "read")] });
        host = { ...old, revision: 3 };
        pushState(host);
        sendReply(lastService().id, ok({ state: old, receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null }));
        await flush();
        expect(store().toolsEditLocked).toBe(false);
        expect(controller.getStatus().servingRequestId).toBeNull();
    });

    it("wakes the pending service pump when an explicit state read finishes", async () => {
        host = hostState({ pending: [request()] });
        serviceScript.result = () => {
            host = hostState({ revision: 2, outputs: [output("req-1", "read")] });
            return ok({ state: host, receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null });
        };
        await controller.refreshState();
        await flush();
        expect(serviceCommands()).toHaveLength(1);
        expect(store().toolsEditLocked).toBe(false);
    });

    it("wakes through the real generation subscription and releases it on pagehide", async () => {
        controller.dispose();
        const handlers = new Map<string, (event: unknown) => void>();
        const calls: ToolsCommand[] = [];
        host = hostState({ pending: [request()] });
        mocks.generationStatus = { busy: true, adoptionUnknown: false };
        const parent = { postMessage: (message: { id: number; command: ToolsCommand }) => {
            calls.push(message.command);
            let result: unknown;
            if (message.command.type === "state") result = ok({ state: host, receipt: null, project: null });
            else if (message.command.type === "service") {
                host = hostState({ revision: 2, outputs: [output("req-1", "read")] });
                result = ok({ state: host, receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null });
            } else throw new Error("unexpected command");
            queueMicrotask(() => handlers.get("message")?.({ source: parent, origin: ORIGIN,
                data: { channel: TOOLS_CHANNEL, type: "reply", session: SESSION, id: message.id, result } }));
        } };
        vi.stubGlobal("window", { parent, location: { origin: ORIGIN },
            addEventListener: (name: string, listener: (event: unknown) => void) => handlers.set(name, listener),
            removeEventListener: (name: string) => handlers.delete(name) });
        try {
            setupToolsBridge();
            await flush();
            expect(calls.filter(command => command.type === "service")).toHaveLength(0);
            store().setGenerationEditLock(false); // The last store notification still observes busy=true.
            mocks.generationStatus = { busy: false, adoptionUnknown: false };
            for (const listener of mocks.generationListeners) listener();
            await flush();
            expect(calls.filter(command => command.type === "service")).toHaveLength(1);
            expect(store().toolsEditLocked).toBe(false);
            expect(mocks.generationListeners.size).toBe(1);
        } finally {
            handlers.get("pagehide")?.({});
            vi.unstubAllGlobals();
        }
        expect(mocks.generationListeners.size).toBe(0);
    });

    it("reacquires the edit lease when a recovered install is acknowledged only by state", async () => {
        const before = serializeCurrent();
        const project = serializeProject(makeProject({ nodes: [makeTextNode("restored")], connections: [] }));
        if (!project.ok) throw new Error("bad fixture");
        host = hostState({ delivery: { requestId: "req-1", batchId: "batch-1", context: CONTEXT }, outputs: [output("req-1", "committed")] });
        pushState(host);
        commandScript = (command) => command.type === "state" ? ok({ state: host, receipt: null, project: null })
            : command.type === "recover" ? ok({ state: host, receipt: null, project: { requestId: "req-1", context: CONTEXT,
                projectJson: project.text, beforeProjectJson: before } }) : undefined;
        expect(await controller.recoverDelivery()).toBe(true);
        expect(controller.chooseRecoveredProject()).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 90));
        host = hostState({ revision: 2, outputs: [output("req-1", "applied")] });
        await controller.resolveUnknown();
        await flush();
        expect(store().toolsEditLocked).toBe(false);
        expect(continueEditing).toHaveBeenCalledTimes(1);
    });

    it("keeps the fence held while the service is in flight and blocks all graph writes", async () => {
        host = hostState({ pending: [request()] });
        pushState(host);
        await flush();
        expect(serviceCommands()).toHaveLength(1);
        expect(store().toolsEditLocked).toBe(true);
        expect(controller.getStatus().servingRequestId).toBe("req-1");

        expect(store().addNodeAt("text", { x: 5, y: 5 })).toBeNull();
        expect(store().undo()).toBeUndefined();
        const other = serializeProject(makeProject());
        expect(other.ok).toBe(true);
        if (other.ok) expect(store().applyGenerationProject(other.text)).toBe(false);

        host = { ...host, revision: 2, pending: [], outputs: [output("req-1", "read")] };
        sendReply(lastService().id, ok({ state: host, receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null }));
        await flush();
        expect(store().toolsEditLocked).toBe(false);
        expect(store().addNodeAt("text", { x: 5, y: 5 })).not.toBeNull();
    });

    it("does not take the lease for a default edit preview", async () => {
        host = hostState({ pending: [request({ id: "req-2", name: "edit_graph", requiresEdit: false })] });
        serviceScript.result = () => {
            host = { ...host, revision: 2, pending: [], outputs: [output("req-2", "preview", { proposalId: "prop-1" })] };
            return ok({ state: host, receipt: { operation: "service", requestId: "req-2", context: CONTEXT }, project: null });
        };
        pushState(host);
        await flush();
        expect(serviceCommands()).toHaveLength(1);
        expect(mocks.leaseCalls).toBe(0);
        expect(store().toolsEditLocked).toBe(false);
    });

    it("takes the lease, recaptures after handshake replay, delivers one grouped undo and acknowledges", async () => {
        // 模拟握手重放：租约取得时一条排队意图落图，编辑代际推进。
        mocks.onLease = () => {
            const current = useWorkbenchStore.getState();
            if (!current.nodes.some((node) => node.id === "replayed-1")) {
                useWorkbenchStore.setState({ nodes: [...current.nodes, makeTextNode("replayed-1")], editEpoch: current.editEpoch + 1 });
            }
        };
        host = hostState({ pending: [request({ id: "req-9", clientRequestId: "cr-9", batchId: "batch-9", name: "apply_proposal", requiresEdit: true })] });

        let frozenText = "";
        const committedContext = { ...CONTEXT, graphVersion: CONTEXT.graphVersion + 1 };
        serviceScript.result = () => {
            const command = lastService().command as Extract<ToolsCommand, { type: "service" }>;
            frozenText = command.projectJson;
            const parsed = parseProject(frozenText);
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error("bad frozen graph");
            // 握手重放的编辑已包含在冻结图里。
            expect(parsed.project.nodes.map((node) => node.id)).toContain("replayed-1");
            const after = makeProject({ name: "助手修改后", nodes: [...parsed.project.nodes, makeImageNode("added-1")], connections: [] });
            const serialized = serializeProject(after);
            expect(serialized.ok).toBe(true);
            if (!serialized.ok) throw new Error("bad after graph");
            host = {
                ...host, revision: 2, context: committedContext, pending: [],
                delivery: { requestId: "req-9", batchId: "batch-9", context: committedContext },
                outputs: [output("req-9", "committed", { batchId: "batch-9" })],
            };
            return ok({
                state: host,
                receipt: { operation: "service", requestId: "req-9", context: committedContext },
                project: { requestId: "req-9", context: committedContext, projectJson: serialized.text, beforeProjectJson: frozenText },
            });
        };
        commandScript = (command) => {
            if (command.type !== "acknowledge") return command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined;
            host = { ...host, revision: host.revision + 1, delivery: null, outputs: [...host.outputs, output("req-9", "applied", { batchId: "batch-9" })] };
            return ok({ state: host, receipt: { operation: "acknowledge", requestId: command.requestId, context: command.context }, project: null });
        };

        pushState(host);
        await flush();

        expect(mocks.leaseCalls).toBe(1);
        expect(store().nodes.map((node) => node.id)).toEqual(["text-1", "replayed-1", "added-1"]);
        expect(store().history.past).toHaveLength(1);
        expect(store().toolsEditLocked).toBe(false);
        expect(sent.some((item) => item.command.type === "acknowledge")).toBe(true);
        // 普通交付路径不走 ContinueEditing（租约在服务前已取得）。
        expect(continueEditing).not.toHaveBeenCalled();
        // 一次整组撤销回到冻结时的受信前图（含重放编辑）。
        store().undo();
        const undone = parseProject(serializeCurrent());
        expect(undone.ok).toBe(true);
        if (undone.ok) expect(undone.project.nodes.map((node) => node.id)).toEqual(["text-1", "replayed-1"]);
    });

    it("keeps the fence and skips apply when beforeProjectJson does not match the frozen graph", async () => {
        host = hostState({ pending: [request({ id: "req-9", clientRequestId: "cr-9", batchId: "batch-9", name: "apply_proposal", requiresEdit: true })] });
        serviceScript.result = () => {
            const command = lastService().command as Extract<ToolsCommand, { type: "service" }>;
            const committedContext = { ...CONTEXT, graphVersion: CONTEXT.graphVersion + 1 };
            const after = makeProject({ nodes: [makeImageNode("added-1")], connections: [] });
            const serialized = serializeProject(after);
            if (!serialized.ok) throw new Error("bad after graph");
            host = {
                ...host, revision: 2, context: committedContext, pending: [],
                delivery: { requestId: "req-9", batchId: "batch-9", context: committedContext },
                outputs: [output("req-9", "committed", { batchId: "batch-9" })],
            };
            return ok({
                state: host,
                receipt: { operation: "service", requestId: "req-9", context: committedContext },
                project: { requestId: "req-9", context: committedContext, projectJson: serialized.text, beforeProjectJson: `${command.projectJson} ` },
            });
        };
        pushState(host);
        await flush();

        // 前图不一致：不安装、不确认、保持未知锁。
        expect(store().nodes.map((node) => node.id)).toEqual(["text-1"]);
        expect(sent.some((item) => item.command.type === "acknowledge")).toBe(false);
        expect(store().toolsEditLocked).toBe(true);
        expect(controller.getStatus().commitUnknown).toBe(true);
    });

    it("keeps the fence after a service timeout and closes only on state terminal evidence", async () => {
        host = hostState({ pending: [request()] });
        pushState(host);
        await flush();
        expect(store().toolsEditLocked).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(controller.getStatus().commitUnknown).toBe(true);
        expect(store().toolsEditLocked).toBe(true);

        // 查询拿到 rejected 终态后收口；不得重发 service。
        host = { ...host, revision: 2, pending: [], outputs: [output("req-1", "rejected", { code: "stale_context" })] };
        expect(await controller.resolveUnknown()).toBe(true);
        await flush();
        expect(serviceCommands()).toHaveLength(1);
        expect(store().toolsEditLocked).toBe(false);
        expect(controller.getStatus().commitUnknown).toBe(false);
    });

    it("recovers a committed delivery with the trusted pre-image baseline and continues editing", async () => {
        const committedContext = { ...CONTEXT, graphVersion: CONTEXT.graphVersion + 1 };
        const beforeText = serializeCurrent();
        const after = makeProject({ name: "恢复项目", nodes: [makeImageNode("committed-1")], connections: [] });
        const afterSerialized = serializeProject(after);
        if (!afterSerialized.ok) throw new Error("bad after");

        host = hostState({ pending: [request()] });
        pushState(host);
        await flush();
        // service 未知：保锁。
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(controller.getStatus().commitUnknown).toBe(true);

        // 查询显示已提交且有待交付记录：进入恢复，不解锁。
        host = {
            ...host, revision: 2, context: committedContext, pending: [],
            delivery: { requestId: "req-1", batchId: "batch-1", context: committedContext },
            outputs: [output("req-1", "committed")],
        };
        expect(await controller.resolveUnknown()).toBe(true);
        await flush();
        expect(store().toolsEditLocked).toBe(true);

        commandScript = (command) => {
            if (command.type === "recover") {
                return ok({
                    state: host, receipt: null,
                    project: { requestId: "req-1", context: committedContext, projectJson: afterSerialized.text, beforeProjectJson: beforeText },
                });
            }
            if (command.type === "acknowledge") {
                host = { ...host, revision: host.revision + 1, delivery: null, outputs: [...host.outputs, output("req-1", "applied")] };
                return ok({ state: host, receipt: { operation: "acknowledge", requestId: command.requestId, context: command.context }, project: null });
            }
            return command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined;
        };
        expect(await controller.recoverDelivery()).toBe(true);
        expect(controller.getStatus().recoveryCandidate?.projectJson).toBe(afterSerialized.text);
        expect(controller.chooseRecoveredProject()).toBe(true);
        await flush();

        // 安装受信前图作为该批撤销基线；确认交付后经 ContinueEditing 取得租约。
        expect(store().nodes.map((node) => node.id)).toEqual(["committed-1"]);
        expect(store().projectName).toBe("恢复项目");
        expect(store().history.past).toHaveLength(1);
        expect(store().toolsEditLocked).toBe(false);
        expect(continueEditing).toHaveBeenCalledTimes(1);
        store().undo();
        expect(store().nodes.map((node) => node.id)).toEqual(["text-1"]);
    });

    it("rejects an unserved request with editor_unavailable when the desktop cannot provide a graph", async () => {
        mocks.hostStatus = { ...(mocks.hostStatus as Record<string, unknown>), phase: "connecting" };
        host = hostState({ pending: [request()] });
        commandScript = (command) => {
            if (command.type === "reject") {
                host = { ...host, revision: 2, pending: [], outputs: [output("req-1", "rejected", { code: "editor_unavailable" })] };
                return ok({ state: host, receipt: { operation: "reject", requestId: command.requestId, context: null }, project: null });
            }
            return command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined;
        };
        pushState(host);
        await flush();
        const reject = sent.find((item) => item.command.type === "reject");
        expect(reject).toBeDefined();
        expect((reject!.command as Extract<ToolsCommand, { type: "reject" }>).code).toBe("editor_unavailable");
        expect(serviceCommands()).toHaveLength(0);
        expect(store().toolsEditLocked).toBe(false);
    });

    it("waits while the desktop is busy and serves after the environment clears", async () => {
        host = hostState({ pending: [request()] });
        serviceScript.result = () => {
            host = { ...host, revision: 2, pending: [], outputs: [output("req-1", "read")] };
            return ok({ state: host, receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null });
        };
        mocks.hostStatus = { ...(mocks.hostStatus as Record<string, unknown>), hostState: { revision: 4, dirty: true, exitBlocked: false, busy: true } };
        pushState(host);
        await flush();
        expect(serviceCommands()).toHaveLength(0);
        expect(store().toolsEditLocked).toBe(false);

        mocks.hostStatus = { ...(mocks.hostStatus as Record<string, unknown>), hostState: { revision: 4, dirty: true, exitBlocked: false, busy: false } };
        controller.handleEnvironmentChanged();
        await flush();
        expect(serviceCommands()).toHaveLength(1);
        expect(store().toolsEditLocked).toBe(false);
    });

    it("keeps unrelated freeze owners holding the lock after the service fence releases", async () => {
        store().setToolsEditLock(true);
        host = hostState({ pending: [request()] });
        serviceScript.result = () => {
            host = { ...host, revision: 2, pending: [], outputs: [output("req-1", "read")] };
            return ok({ state: host, receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null });
        };
        pushState(host);
        await flush();
        expect(serviceCommands()).toHaveLength(1);
        // 服务围栏已释放，但旧式开关所有者仍持有：冻结不解除。
        expect(store().toolsEditLocked).toBe(true);
        store().setToolsEditLock(false);
        expect(store().toolsEditLocked).toBe(false);
    });

    it("serves an approved proposal as a requiresEdit request exactly once", async () => {
        const proposal = { id: "prop-1", requestId: "req-0", batchId: "batch-0", context: CONTEXT, origin: "assistant" as const, patch: { updateNodes: [{ id: "text-1", title: "改" }] } };
        host = hostState({ proposals: [proposal] });
        pushState(host);
        await flush();

        let approveCount = 0;
        serviceScript.result = () => {
            host = { ...host, revision: host.revision + 1, pending: [], outputs: [output("req-5", "rejected", { code: "editor_unavailable" })] };
            return ok({ state: host, receipt: { operation: "service", requestId: "req-5", context: CONTEXT }, project: null });
        };
        commandScript = (command) => {
            if (command.type === "approve") {
                approveCount += 1;
                host = { ...host, revision: host.revision + 1, pending: [request({ id: "req-5", name: "apply_proposal", requiresEdit: true })] };
                return ok({ state: host, receipt: { operation: "approve", requestId: "req-5", context: null }, project: null });
            }
            return command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined;
        };
        expect(await controller.approveProposal("prop-1")).toBe(true);
        expect(approveCount).toBe(1);
        expect(controller.getStatus().approvedProposalIds).toContain("prop-1");
        // 预留后重复点击不再入队。
        expect(await controller.approveProposal("prop-1")).toBe(false);
        expect(approveCount).toBe(1);
        await flush();
        expect((lastService().command as Extract<ToolsCommand, { type: "service" }>).requestId).toBe("req-5");
        expect(mocks.leaseCalls).toBe(1);
        expect(store().toolsEditLocked).toBe(false);
    });

    it("keeps the approval reservation after an unknown approve reply and never resends", async () => {
        const proposal = { id: "prop-1", requestId: "req-0", batchId: "batch-0", context: CONTEXT, origin: "assistant" as const, patch: { updateNodes: [{ id: "text-1", title: "改" }] } };
        host = hostState({ proposals: [proposal] });
        pushState(host);
        await flush();
        // approve 永不应答 → 超时未知；预留保留，不重发、不可再批。
        const approved = controller.approveProposal("prop-1");
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(await approved).toBe(false);
        expect(controller.getStatus().approvedProposalIds).toContain("prop-1");
        expect(sent.filter((item) => item.command.type === "approve")).toHaveLength(1);
        expect(await controller.approveProposal("prop-1")).toBe(false);
        expect(sent.filter((item) => item.command.type === "approve")).toHaveLength(1);
    });

    it("dismisses a proposal and clears its reservation with the host state", async () => {
        const proposal = { id: "prop-1", requestId: "req-0", batchId: "batch-0", context: CONTEXT, origin: "assistant" as const, patch: { updateNodes: [{ id: "text-1", title: "改" }] } };
        host = hostState({ proposals: [proposal] });
        pushState(host);
        await flush();
        commandScript = (command) => {
            if (command.type === "dismiss") {
                host = { ...host, revision: host.revision + 1, proposals: [] };
                return ok({ state: host, receipt: { operation: "dismiss", requestId: null, context: null }, project: null });
            }
            return command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined;
        };
        expect(await controller.dismissProposal("prop-1")).toBe(true);
        expect(controller.getStatus().state?.proposals).toHaveLength(0);
        expect(controller.getStatus().approvedProposalIds).toHaveLength(0);
    });

    it("toggles collaboration with the CAS policy revision", async () => {
        pushState(host);
        await flush();
        commandScript = (command) => {
            if (command.type === "set_collaboration") {
                expect(command.expectedPolicyRevision).toBe(1);
                expect(command.allowed).toBe(true);
                host = { ...host, revision: host.revision + 1, policyRevision: 2, collaborationAllowed: true };
                return ok({ state: host, receipt: { operation: "set_collaboration", requestId: null, context: CONTEXT }, project: null });
            }
            return command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined;
        };
        expect(await controller.setCollaboration(true)).toBe(true);
        expect(controller.getStatus().state?.collaborationAllowed).toBe(true);
    });

    it("captures local view outputs and marks them stale when the project identity changes", async () => {
        host = hostState();
        pushState(host);
        await flush();
        serviceScript.result = () => {
            const summary = { nodes: [], connections: [], counts: { nodes: 0, connections: 0, media: 0, rules: 0 }, truncated: false };
            host = { ...host, revision: host.revision + 1, pending: [], outputs: [output("req-v", "read", { graph: summary })] };
            return ok({ state: host, receipt: { operation: "service", requestId: "req-v", context: CONTEXT }, project: null });
        };
        commandScript = (command) => {
            if (command.type === "request") {
                host = { ...host, revision: host.revision + 1, pending: [request({ id: "req-v", clientRequestId: (command as Extract<ToolsCommand, { type: "request" }>).clientRequestId })] };
                return ok({ state: host, receipt: { operation: "request", requestId: "req-v", context: null }, project: null });
            }
            return command.type === "state" ? ok({ state: host, receipt: null, project: null }) : undefined;
        };
        expect(await controller.requestLocalTool("graph")).toBe(true);
        await flush();
        expect(controller.getStatus().graphView?.summary?.counts.nodes).toBe(0);
        expect(controller.getStatus().viewStale).toBe(false);

        // 换项目身份后视图标记过期。
        pushState({ ...host, revision: host.revision + 1, context: { projectId: "project-2", openGeneration: 1, graphVersion: 1 } });
        await flush();
        expect(controller.getStatus().viewStale).toBe(true);
    });

    it("ignores replies from a foreign session and stays frozen when the document session moves", async () => {
        host = hostState({ pending: [request()] });
        pushState(host);
        await flush();
        expect(serviceCommands()).toHaveLength(1);
        // 旧会话回包整体忽略：服务继续在途，超时后按未知保锁。
        sendReply(lastService().id, ok({ state: hostState({ revision: 2, pending: [], outputs: [output("req-1", "read")] }), receipt: { operation: "service", requestId: "req-1", context: CONTEXT }, project: null }), "other-session");
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(controller.getStatus().commitUnknown).toBe(true);
        expect(store().toolsEditLocked).toBe(true);

        // documentSession 漂移：视图断开但锁保留（恢复入口仍可操作）。
        pushState(hostState({ revision: 3, documentSession: "next-session" }));
        await flush();
        expect(controller.getStatus().connected).toBe(false);
        expect(store().toolsEditLocked).toBe(true);
    });

    it("rejects same-revision different-content states and never rolls back to lower revisions", async () => {
        pushState(hostState({ revision: 5 }));
        await flush();
        expect(controller.getStatus().state?.revision).toBe(5);
        // 低版本不回退。
        pushState(hostState({ revision: 4 }));
        await flush();
        expect(controller.getStatus().state?.revision).toBe(5);
        // 同版本不同内容失败封闭。
        pushState(hostState({ revision: 5, exitBlocked: true }));
        await flush();
        expect(controller.getStatus().connected).toBe(false);
    });

    it("closes a committed-unknown lock through the explicit discard path", async () => {
        host = hostState({ pending: [request()] });
        pushState(host);
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 90));
        host = {
            ...host, revision: 2, pending: [],
            delivery: { requestId: "req-1", batchId: "batch-1", context: CONTEXT },
            outputs: [output("req-1", "committed")],
        };
        expect(await controller.resolveUnknown()).toBe(true);
        await flush();
        expect(store().toolsEditLocked).toBe(true);
        expect(controller.discardable()).toBe(true);

        // 宿主 discard 收口：清空本地图（围栏所有者准许）并推进打开代际。
        mocks.onDiscard = () => {
            useWorkbenchStore.getState().discardLocalProject();
            host = hostState({ revision: 3, context: { projectId: CONTEXT.projectId, openGeneration: 2, graphVersion: 1 } });
        };
        expect(await controller.discardRecovery()).toBe(true);
        expect(mocks.discardCalls).toBe(1);
        expect(store().nodes).toHaveLength(0);
        expect(store().toolsEditLocked).toBe(false);
        expect(controller.getStatus().commitUnknown).toBe(false);
    });

    it("closes an acknowledged install whose ack reply was lost via the applied output", async () => {
        const committedContext = { ...CONTEXT, graphVersion: CONTEXT.graphVersion + 1 };
        host = hostState({ pending: [request()] });
        serviceScript.result = () => {
            const command = lastService().command as Extract<ToolsCommand, { type: "service" }>;
            const after = makeProject({ nodes: [makeImageNode("added-1")], connections: [] });
            const serialized = serializeProject(after);
            if (!serialized.ok) throw new Error("bad after");
            host = {
                ...host, revision: 2, context: committedContext, pending: [],
                delivery: { requestId: "req-1", batchId: "batch-1", context: committedContext },
                outputs: [output("req-1", "committed")],
            };
            return ok({
                state: host,
                receipt: { operation: "service", requestId: "req-1", context: committedContext },
                project: { requestId: "req-1", context: committedContext, projectJson: serialized.text, beforeProjectJson: command.projectJson },
            });
        };
        pushState(host);
        await flush();
        // acknowledge 永不应答：超时后进入未知保锁，此时 state 仍是已提交。
        await new Promise((resolve) => setTimeout(resolve, 90));
        expect(store().toolsEditLocked).toBe(true);
        // state 显示 applied 且交付记录已清：唯一收口通路，不重发 acknowledge。
        host = { ...host, revision: 3, delivery: null, outputs: [...host.outputs, output("req-1", "applied")] };
        expect(await controller.resolveUnknown()).toBe(true);
        await flush();
        expect(store().toolsEditLocked).toBe(false);
        expect(store().nodes.map((node) => node.id)).toEqual(["added-1"]);
        expect(sent.filter((item) => item.command.type === "acknowledge")).toHaveLength(1);
    });
});
