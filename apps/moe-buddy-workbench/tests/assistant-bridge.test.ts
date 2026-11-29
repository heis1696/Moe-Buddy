// 助手桥控制器交错回归：严格回执、绑定/目录 CAS、提交前经共用工具同步当前图、
// 未知提交不重发、取消/确认水位、迟到回包与同版本异内容失败封闭。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    ASSISTANT_CHANNEL,
    parseAssistantIncoming,
    type AssistantCommand,
    type AssistantReceipt,
    type AssistantRun,
    type AssistantState,
} from "../src/workbench/assistant-protocol";

const tools = vi.hoisted(() => ({
    connected: true,
    result: true,
    reads: 0,
    onRead: null as null | (() => void),
}));

vi.mock("../src/workbench/tools-bridge", () => ({
    getToolsController: () => ({
        getStatus: () => ({ connected: tools.connected }),
        requestLocalTool: async () => {
            tools.reads += 1;
            tools.onRead?.();
            return tools.result;
        },
    }),
}));

vi.mock("../src/workbench/desktop-glue", () => ({
    getDesktopController: () => ({ getStatus: () => ({ session: "sess-assistant" }), subscribe: () => () => {} }),
}));

const { AssistantBridgeController, setupAssistantBridge, getAssistantController } = await import("../src/workbench/assistant-bridge");

const SESSION = "sess-assistant";
const CONTEXT = { projectId: "wp-1", openGeneration: 1, graphVersion: 3 };
const ORIGIN = "http://localhost";

function run(overrides: Partial<AssistantRun> = {}): AssistantRun {
    return {
        id: "arun-1", requestId: "req-1", revision: 1, source: null, presetId: "preset-1", model: "chat-model",
        status: "queued", delivery: "not_sent", resourceBusy: true, acknowledged: false, message: null, code: null,
        ...overrides,
    };
}

function host(overrides: Partial<AssistantState> = {}): AssistantState {
    return {
        revision: 1, documentRevision: 2, documentSession: SESSION, context: CONTEXT, catalogRevision: 4,
        presets: [{
            id: "preset-1", label: "本地预设", protocol: "openai-compatible", endpoint: "https://example.test/v1",
            defaultModel: "chat-model", credentialAvailable: true, supported: true,
        }],
        bindingRevision: 1, binding: null, runs: [], activeResources: 0, exitBlocked: false,
        ...overrides,
    };
}

function ok(state: AssistantState, receipt: AssistantReceipt | null) {
    return { ok: true, reply: { state, receipt } };
}

describe("assistant bridge controller", () => {
    let currentSession: string | null;
    let state: AssistantState;
    let sent: Array<{ id: number; command: AssistantCommand }>;
    let controller: InstanceType<typeof AssistantBridgeController>;
    let commandScript: (command: AssistantCommand) => unknown | undefined;

    function sendReply(id: number, result: unknown, session = currentSession) {
        controller.handleMessage({ channel: ASSISTANT_CHANNEL, type: "reply", session, id, result });
    }
    function pushState(next: AssistantState, session = currentSession) {
        controller.handleMessage({ channel: ASSISTANT_CHANNEL, type: "state", session, state: next });
    }
    async function flush() {
        for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const stateCommands = () => sent.filter((entry) => entry.command.type === "state");
    const submits = () => sent.filter((entry) => entry.command.type === "submit");
    const commands = (type: AssistantCommand["type"]) => sent.filter((entry) => entry.command.type === type);

    beforeEach(() => {
        currentSession = SESSION;
        state = host();
        sent = [];
        tools.connected = true;
        tools.result = true;
        tools.reads = 0;
        tools.onRead = null;
        commandScript = (command) => command.type === "state" ? ok(state, null) : undefined;
        const parent = {
            postMessage: (message: { id: number; command: AssistantCommand }) => {
                sent.push({ id: message.id, command: message.command });
                const scripted = commandScript(message.command);
                if (scripted !== undefined) queueMicrotask(() => sendReply(message.id, scripted));
            },
        } as unknown as Window;
        controller = new AssistantBridgeController(parent, ORIGIN, { currentSession: () => currentSession }, { timeoutMs: 1000 });
    });

    afterEach(() => { controller.dispose(); vi.useRealTimers(); });

    it("accepts pushed state monotonically and fails closed on same-revision conflict", async () => {
        pushState(host({ revision: 2 }));
        expect(controller.getStatus().connected).toBe(true);
        expect(controller.getStatus().state?.revision).toBe(2);
        // 低版本不回退，也不断开。
        pushState(host({ revision: 1, catalogRevision: 9 }));
        expect(controller.getStatus().state?.revision).toBe(2);
        expect(controller.getStatus().connected).toBe(true);
        // 同版本不同内容失败封闭。
        pushState(host({ revision: 2, catalogRevision: 9 }));
        expect(controller.getStatus().connected).toBe(false);
        expect(controller.getStatus().state).toBeNull();
    });

    it("rejects foreign sessions and document mismatches without publishing content", async () => {
        pushState(host({ revision: 2 }), "sess-other");
        expect(controller.getStatus().state).toBeNull();
        pushState(host({ revision: 3, documentSession: "sess-other" }));
        expect(controller.getStatus().connected).toBe(false);
        expect(controller.getStatus().state).toBeNull();
    });

    it("authorizes with exact context/catalog/binding CAS and validates the reply binding", async () => {
        state = host({ revision: 2, bindingRevision: 2 });
        commandScript = (command) => {
            if (command.type === "state") return ok(state, null);
            if (command.type !== "authorize") return undefined;
            state = host({
                revision: 3, bindingRevision: 3,
                binding: {
                    context: command.context, presetId: command.presetId, model: command.model,
                    endpoint: "https://example.test/v1/chat/completions", catalogRevision: command.catalogRevision,
                    transmissionAllowed: true,
                },
            });
            return ok(state, { operation: "authorize", requestId: null, runId: null });
        };
        await controller.refreshState();
        expect(await controller.authorize("preset-1", "chat-model")).toBe(true);
        const command = commands("authorize")[0]?.command as Extract<AssistantCommand, { type: "authorize" }>;
        expect(command.context).toEqual(CONTEXT);
        expect(command.catalogRevision).toBe(4);
        expect(command.expectedBindingRevision).toBe(2);
        expect(controller.getStatus().state?.binding?.endpoint).toBe("https://example.test/v1/chat/completions");
    });

    it("fails closed when the authorized binding does not match the command", async () => {
        state = host({ revision: 2 });
        commandScript = (command) => command.type === "state" ? ok(state, null) : ok(host({
            revision: 3, bindingRevision: 2,
            binding: {
                context: CONTEXT, presetId: "preset-2", model: "chat-model",
                endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true,
            },
        }), { operation: "authorize", requestId: null, runId: null });
        await controller.refreshState();
        expect(await controller.authorize("preset-1", "chat-model")).toBe(false);
        expect(controller.getStatus().connected).toBe(false);
    });

    it("syncs the actual graph through the tools fence before submitting with the new context", async () => {
        const bindingContext = { ...CONTEXT, graphVersion: 3 };
        state = host({
            revision: 2, bindingRevision: 2,
            binding: { context: bindingContext, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        });
        tools.onRead = () => { state = { ...state, context: { ...CONTEXT, graphVersion: 4 }, revision: state.revision + 1 }; };
        commandScript = (command) => {
            if (command.type === "state") return ok(state, null);
            if (command.type !== "submit") return undefined;
            state = {
                ...state, revision: state.revision + 1,
                runs: [run({ requestId: command.requestId, status: "queued" })],
            };
            return ok(state, { operation: "submit", requestId: command.requestId, runId: "arun-1" });
        };
        await controller.refreshState();
        expect(await controller.submit("调整标题")).toBe(true);
        expect(tools.reads).toBe(1);
        const command = submits()[0]?.command as Extract<AssistantCommand, { type: "submit" }>;
        expect(command.context).toEqual({ ...CONTEXT, graphVersion: 4 });
        expect(command.catalogRevision).toBe(4);
        expect(command.bindingRevision).toBe(2);
        expect(command.prompt).toBe("调整标题");
        expect(controller.getStatus().state?.runs[0]?.requestId).toBe(command.requestId);
        expect(controller.getStatus().pendingSubmitRequestIds).toEqual([]);
    });

    it("blocks submit when the binding is absent, denied, or from another catalog, without reading the graph", async () => {
        state = host({ revision: 2, bindingRevision: 2 });
        await controller.refreshState();
        expect(await controller.submit("调整标题")).toBe(false);
        expect(tools.reads).toBe(0);

        state = host({
            revision: 3, bindingRevision: 2,
            binding: { context: CONTEXT, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: false },
        });
        pushState(state);
        expect(await controller.submit("调整标题")).toBe(false);
        expect(tools.reads).toBe(0);

        state = host({
            revision: 4, bindingRevision: 2,
            binding: { context: CONTEXT, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 3, transmissionAllowed: true },
        });
        pushState(state);
        expect(await controller.submit("调整标题")).toBe(false);
        expect(tools.reads).toBe(0);
        expect(submits()).toHaveLength(0);
    });

    it("rejects a submission whose selection differs from the authorized binding", async () => {
        state = host({
            revision: 2, bindingRevision: 2,
            binding: { context: CONTEXT, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        });
        await controller.refreshState();
        expect(await controller.submit("调整标题", { presetId: "preset-2", model: "chat-model" })).toBe(false);
        expect(await controller.submit("调整标题", { presetId: "preset-1", model: "other-model" })).toBe(false);
        expect(tools.reads).toBe(0);
        expect(submits()).toHaveLength(0);
    });

    it("keeps an unknown submit pending, never resends it, and closes it by state evidence", async () => {
        state = host({
            revision: 2, bindingRevision: 2,
            binding: { context: CONTEXT, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        });
        commandScript = (command) => command.type === "state" ? ok(state, null) : { ok: false, code: "unknown_result" };
        await controller.refreshState();
        expect(await controller.submit("调整标题")).toBe(false);
        expect(submits()).toHaveLength(1);
        const requestId = (submits()[0].command as Extract<AssistantCommand, { type: "submit" }>).requestId;
        expect(controller.getStatus().pendingSubmitRequestIds).toEqual([requestId]);
        // 新的发送被阻止，也不自动重发同一请求。
        expect(await controller.submit("另一条指令")).toBe(false);
        expect(submits()).toHaveLength(1);
        // 状态仍查不到时不清理；查到了就以状态登记收口。
        expect(await controller.resolvePendingSubmits()).toBe(true);
        expect(controller.getStatus().pendingSubmitRequestIds).toEqual([requestId]);
        state = { ...state, revision: state.revision + 1, runs: [run({ requestId, status: "queued" })] };
        pushState(state);
        expect(controller.getStatus().pendingSubmitRequestIds).toEqual([]);
    });

    it("lets the user explicitly abandon an unknown submit waiting marker", async () => {
        state = host({
            revision: 2, bindingRevision: 2,
            binding: { context: CONTEXT, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        });
        commandScript = (command) => command.type === "state" ? ok(state, null) : { ok: false, code: "unknown_result" };
        await controller.refreshState();
        await controller.submit("调整标题");
        const requestId = controller.getStatus().pendingSubmitRequestIds[0];
        expect(controller.abandonPendingSubmit(requestId)).toBe(true);
        expect(controller.getStatus().pendingSubmitRequestIds).toEqual([]);
        expect(controller.abandonPendingSubmit(requestId)).toBe(false);
    });

    it("cancels and acknowledges only at matching run revisions", async () => {
        state = host({ revision: 2, runs: [run({ revision: 2, status: "running" })] });
        commandScript = (command) => {
            if (command.type === "state") return ok(state, null);
            if (command.type === "cancel") {
                state = { ...state, revision: state.revision + 1, runs: [run({ revision: 3, status: "cancelled" })] };
                return ok(state, { operation: "cancel", requestId: null, runId: command.runId });
            }
            if (command.type === "acknowledge") {
                state = { ...state, revision: state.revision + 1, runs: [run({ revision: state.runs[0].revision + 1, status: "unknown", acknowledged: true, code: "transport_unknown" })] };
                return ok(state, { operation: "acknowledge", requestId: null, runId: command.runId });
            }
            return undefined;
        };
        await controller.refreshState();
        expect(await controller.cancel("arun-1")).toBe(true);
        expect((commands("cancel")[0].command as Extract<AssistantCommand, { type: "cancel" }>).expectedRunRevision).toBe(2);
        // 终态不能再取消，也不会发送命令。
        expect(await controller.cancel("arun-1")).toBe(false);
        expect(commands("cancel")).toHaveLength(1);
        // 改成未知后必须显式确认。
        state = { ...state, revision: state.revision + 1, runs: [run({ revision: 3, status: "unknown", code: "transport_unknown" })] };
        pushState(state);
        expect(await controller.acknowledge("arun-1")).toBe(true);
        expect((commands("acknowledge")[0].command as Extract<AssistantCommand, { type: "acknowledge" }>).expectedRunRevision).toBe(3);
        expect(await controller.acknowledge("arun-1")).toBe(false);
    });

    it("cancels and acknowledges at current run revisions while exit is blocked", async () => {
        state = host({
            revision: 2, exitBlocked: true, bindingRevision: 2,
            binding: {
                context: CONTEXT, presetId: "preset-1", model: "chat-model",
                endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true,
            },
            runs: [run({ revision: 2, status: "running" })],
        });
        commandScript = (command) => {
            if (command.type === "state") return ok(state, null);
            if (command.type === "cancel") {
                state = { ...state, revision: state.revision + 1, runs: [run({ revision: 3, status: "cancelled" })] };
                return ok(state, { operation: "cancel", requestId: null, runId: command.runId });
            }
            if (command.type === "acknowledge") {
                state = {
                    ...state, revision: state.revision + 1,
                    runs: state.runs.map((entry) => entry.id === command.runId
                        ? { ...entry, revision: entry.revision + 1, acknowledged: true }
                        : entry),
                };
                return ok(state, { operation: "acknowledge", requestId: null, runId: command.runId });
            }
            return undefined;
        };
        await controller.refreshState();
        expect(controller.getStatus().state?.exitBlocked).toBe(true);
        // 新授权与新提交继续被退出门封锁，也不会读取画布。
        expect(await controller.authorize("preset-1", "chat-model")).toBe(false);
        expect(await controller.revoke()).toBe(false);
        expect(await controller.submit("调整标题")).toBe(false);
        expect(commands("authorize")).toHaveLength(0);
        expect(commands("revoke")).toHaveLength(0);
        expect(submits()).toHaveLength(0);
        expect(tools.reads).toBe(0);
        // 退出受阻时仍能按当前 run.revision 取消运行。
        expect(await controller.cancel("arun-1")).toBe(true);
        expect((commands("cancel")[0].command as Extract<AssistantCommand, { type: "cancel" }>).expectedRunRevision).toBe(2);
        expect(controller.getStatus().state?.runs[0]?.status).toBe("cancelled");
        // 已登记 unknown 的关注同样可在退出处理中显式确认。
        state = {
            ...state, revision: state.revision + 1, exitBlocked: true,
            runs: [run({ revision: 3, status: "unknown", code: "transport_unknown" })],
        };
        pushState(state);
        expect(controller.getStatus().state?.exitBlocked).toBe(true);
        expect(await controller.acknowledge("arun-1")).toBe(true);
        expect((commands("acknowledge")[0].command as Extract<AssistantCommand, { type: "acknowledge" }>).expectedRunRevision).toBe(3);
        expect(controller.getStatus().state?.runs[0]?.acknowledged).toBe(true);
    });

    it("keeps newer state when a late reply from an old run arrives during exit", async () => {
        state = host({
            revision: 2, exitBlocked: true,
            runs: [run({ revision: 2, status: "running" })],
        });
        commandScript = (command) => command.type === "state" ? ok(state, null) : undefined;
        await controller.refreshState();
        const cancelling = controller.cancel("arun-1");
        await flush();
        const cancelCommand = commands("cancel")[0];
        expect(cancelCommand).toBeDefined();
        // 取消在途时到达更新的权威状态：旧运行已取消，新运行开始。
        const newer = host({
            revision: 4, exitBlocked: true,
            runs: [
                run({ id: "arun-1", revision: 3, status: "cancelled" }),
                run({ id: "arun-2", requestId: "req-2", revision: 1, status: "running" }),
            ],
        });
        pushState(newer);
        expect(controller.getStatus().state?.revision).toBe(4);
        // 旧取消回包携带旧快照，不能回退或清空新的状态。
        sendReply(cancelCommand.id, ok(
            host({ revision: 3, exitBlocked: true, runs: [run({ id: "arun-1", revision: 3, status: "cancelled" })] }),
            { operation: "cancel", requestId: null, runId: "arun-1" },
        ));
        expect(await cancelling).toBe(false);
        const status = controller.getStatus();
        expect(status.connected).toBe(true);
        expect(status.state?.revision).toBe(4);
        expect(status.state?.exitBlocked).toBe(true);
        expect(status.state?.runs.map((entry) => entry.id)).toEqual(["arun-1", "arun-2"]);
        expect(status.state?.runs.find((entry) => entry.id === "arun-2")?.status).toBe("running");
    });

    it("re-verifies the current document before cancel or acknowledge", async () => {
        state = host({
            revision: 2,
            runs: [
                run({ revision: 2, status: "running" }),
                run({ id: "arun-2", requestId: "req-2", revision: 3, status: "unknown", code: "transport_unknown" }),
            ],
        });
        commandScript = (command) => command.type === "state" ? ok(state, null) : undefined;
        await controller.refreshState();
        currentSession = "sess-new-page";
        expect(await controller.cancel("arun-1")).toBe(false);
        expect(await controller.acknowledge("arun-2")).toBe(false);
        expect(commands("cancel")).toHaveLength(0);
        expect(commands("acknowledge")).toHaveLength(0);
    });

    it("ignores late replies after the document session changed", async () => {
        state = host({
            revision: 2, bindingRevision: 2,
            binding: { context: CONTEXT, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        });
        commandScript = (command) => command.type === "state" ? ok(state, null) : undefined;
        await controller.refreshState();
        const pending = controller.submit("调整标题");
        await flush();
        const requestId = (submits()[0].command as Extract<AssistantCommand, { type: "submit" }>).requestId;
        currentSession = "sess-new-page";
        const submitId = submits()[0].id;
        currentSession = "sess-new-page";
        const replyResult = ok({ ...state, revision: 3, runs: [run({ requestId, status: "queued" })] }, { operation: "submit", requestId, runId: "arun-1" });
        const message = { channel: ASSISTANT_CHANNEL, type: "reply", session: "sess-new-page", id: submitId, result: replyResult };
        expect(parseAssistantIncoming(message)).not.toBeNull();
        const pendingKeys = () => [...(controller as unknown as { pending: Map<number, unknown> }).pending.keys()];
        expect(pendingKeys()).toContain(submitId);
        const original = controller.handleMessage.bind(controller);
        let handled = 0;
        controller.handleMessage = (data: unknown) => { handled += 1; original(data); };
        controller.handleMessage(message);
        expect(handled).toBe(1);
        expect(pendingKeys()).not.toContain(submitId);
        expect(await pending).toBe(false);
        expect(controller.getStatus().state).toBeNull();
    });

    it("installs only a real parent, same-origin listener and ignores forged sources", async () => {
        const handlers = new Map<string, (event: Record<string, unknown>) => void>();
        const parent = {
            postMessage: (message: { id: number; command: AssistantCommand }) => {
                sent.push({ id: message.id, command: message.command });
                const next = host({ revision: 2 });
                queueMicrotask(() => handlers.get("message")?.({
                    source: parent, origin: ORIGIN,
                    data: { channel: ASSISTANT_CHANNEL, type: "state", session: SESSION, state: next },
                }));
            },
        };
        vi.stubGlobal("window", {
            parent,
            location: { origin: ORIGIN },
            addEventListener: (name: string, listener: (event: Record<string, unknown>) => void) => handlers.set(name, listener),
            removeEventListener: (name: string) => handlers.delete(name),
        });
        try {
            setupAssistantBridge();
            await flush();
            const live = getAssistantController();
            expect(live).not.toBeNull();
            expect(live?.getStatus().state?.revision).toBe(2);
            const forged = { channel: ASSISTANT_CHANNEL, type: "state", session: SESSION, state: host({ revision: 5 }) };
            handlers.get("message")?.({ source: {}, origin: ORIGIN, data: forged });
            expect(live?.getStatus().state?.revision).toBe(2);
            handlers.get("message")?.({ source: parent, origin: "http://evil.test", data: forged });
            expect(live?.getStatus().state?.revision).toBe(2);
            handlers.get("message")?.({
                source: parent, origin: ORIGIN,
                data: { channel: ASSISTANT_CHANNEL, type: "state", session: SESSION, state: host({ revision: 5 }) },
            });
            expect(live?.getStatus().state?.revision).toBe(5);
        } finally {
            handlers.get("pagehide")?.({});
            vi.unstubAllGlobals();
        }
        expect(getAssistantController()).toBeNull();
    });

    it("treats a state reply carrying a receipt as protocol failure", async () => {
        commandScript = (command) => command.type === "state"
            ? ok(host({ revision: 2 }), { operation: "authorize", requestId: null, runId: null })
            : undefined;
        await controller.refreshState();
        expect(controller.getStatus().connected).toBe(false);
    });

    it("restores the initial context through tools read_graph without inventing identity", async () => {
        state = host({ revision: 2, context: null });
        tools.onRead = () => { state = { ...state, revision: state.revision + 1, context: { ...CONTEXT } }; };
        await controller.refreshState();
        expect(controller.getStatus().state?.context).toBeNull();
        expect(await controller.ensureContext()).toBe(true);
        expect(tools.reads).toBe(1);
        expect(controller.getStatus().state?.context).toEqual(CONTEXT);
    });

    it("does not read the graph when the tools fence is unavailable", async () => {
        state = host({ revision: 2, context: null });
        tools.connected = false;
        await controller.refreshState();
        expect(await controller.ensureContext()).toBe(false);
        expect(tools.reads).toBe(0);
    });

    it("revokes only the current binding and validates receipt ids", async () => {
        state = host({
            revision: 2, bindingRevision: 2,
            binding: { context: CONTEXT, presetId: "preset-1", model: "chat-model", endpoint: "https://example.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        });
        commandScript = (command) => {
            if (command.type === "state") return ok(state, null);
            if (command.type !== "revoke") return undefined;
            state = host({ revision: 3, bindingRevision: 3 });
            return ok(state, { operation: "revoke", requestId: null, runId: null });
        };
        await controller.refreshState();
        expect(await controller.revoke()).toBe(true);
        expect((commands("revoke")[0].command as Extract<AssistantCommand, { type: "revoke" }>).expectedBindingRevision).toBe(2);
        expect(controller.getStatus().state?.binding).toBeNull();
    });
});
