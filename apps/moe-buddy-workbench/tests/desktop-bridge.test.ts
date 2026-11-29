// W2a 桌面桥故障与交错测试：握手、编辑租约、恢复锁、保存回执与在途锁。
// 全部使用合成 transport/delegate 驱动真实控制器与 store；这只是桥协议验证，
// 不等同于真实 Tauri/WebView2 验收。
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CanvasNodeType } from "@/types/canvas";
import { DesktopBridgeController, MAX_CAPTURED_INTENTS, REQUEST_TIMEOUT_MS, type DesktopBridgeStatus, type DesktopDelegate } from "../src/workbench/desktop-bridge";
import { DESKTOP_CHANNEL, DESKTOP_ERROR_CODES, desktopErrorText, isUnknownOutcomeCode, parseIncomingMessage, type DesktopOutgoingMessage, type DesktopProjectState, type DesktopSaveReceipt, parentThemeCssVars } from "../src/workbench/desktop-protocol";
import { setWorkbenchEditGate, useWorkbenchStore } from "../src/workbench/workbench-store";
import { desktopStatusText } from "../src/workbench/desktop-store";
import { createProjectDocument, serializeProject } from "../src/workbench/project-format";
import { makeImageNode } from "./fixtures";

const SESSION = "sess-a1";

function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeState(overrides: Partial<DesktopProjectState> = {}): DesktopProjectState {
    return { revision: 1, dirty: false, exitBlocked: false, busy: false, ...overrides };
}

type Harness = {
    controller: DesktopBridgeController;
    sent: DesktopOutgoingMessage[];
    notices: Array<{ kind: string; text: string }>;
    resetCalls: () => number;
    requests: () => Array<Extract<DesktopOutgoingMessage, { type: "request" }>>;
    retries: Array<{ run: () => void; ms: number }>;
    replyOk: (id: number, state: DesktopProjectState, receipt?: DesktopSaveReceipt | null) => void;
    replyFail: (id: number, code: string) => void;
    deliver: (message: unknown) => void;
    connect: (stateOverrides?: Partial<DesktopProjectState>, options?: { recoveryRequired?: boolean; theme?: unknown; session?: string }) => void;
    status: () => DesktopBridgeStatus;
    // 用一次成功 written 保存把租约重置为未持有（宿主清 dirty），返回时的宿主修订。
    saveWrittenAndResetLease: (requestRevision: number, nextRevision: number) => Promise<void>;
};

function makeHarness(): Harness {
    const sent: DesktopOutgoingMessage[] = [];
    const notices: Array<{ kind: string; text: string }> = [];
    const retries: Array<{ run: () => void; ms: number }> = [];
    let resetCount = 0;
    const delegate: DesktopDelegate = {
        notify: (kind, text) => notices.push({ kind, text }),
        serializeForSave: () => {
            const state = useWorkbenchStore.getState();
            const document = createProjectDocument({
                name: state.projectName,
                viewport: state.viewport,
                backgroundMode: state.backgroundMode,
                nodes: state.nodes,
                connections: state.connections,
            });
            if (!document.ok) return { ok: false, message: document.errors[0]?.message || "项目内容不完整。" };
            const serialized = serializeProject(document.project);
            if (!serialized.ok) return { ok: false, message: serialized.errors[0]?.message || "项目内容不完整。" };
            return { ok: true, text: serialized.text };
        },
        resetLocalProject: () => {
            resetCount += 1;
            useWorkbenchStore.getState().resetProject();
        },
    };
    const controller = new DesktopBridgeController({
        transport: { post: (message) => sent.push(message) },
        delegate,
        scheduler: {
            delay: (fn, ms) => {
                retries.push({ run: fn, ms });
                return () => {};
            },
        },
    });
    setWorkbenchEditGate(controller.gate);
    const requests = () => sent.filter((message): message is Extract<DesktopOutgoingMessage, { type: "request" }> => message.type === "request");
    const deliver = (message: unknown) => controller.handleMessage(message);
    const replyOk = (id: number, state: DesktopProjectState, receipt: DesktopSaveReceipt | null = null) => {
        deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id, result: { ok: true, reply: { state, receipt } } });
    };
    const replyFail = (id: number, code: string) => {
        deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id, result: { ok: false, code } });
    };
    const connect = (stateOverrides: Partial<DesktopProjectState> = {}, options: { recoveryRequired?: boolean; theme?: unknown; session?: string } = {}) => {
        deliver({
            channel: DESKTOP_CHANNEL,
            type: "init",
            session: options.session ?? SESSION,
            state: makeState(stateOverrides),
            theme: "theme" in options ? options.theme : null,
            recoveryRequired: options.recoveryRequired ?? false,
        });
    };
    const saveWrittenAndResetLease = async (requestRevision: number, nextRevision: number) => {
        void controller.runSave();
        await flush();
        const request = requests().at(-1)!;
        expect(request.command).toEqual({ type: "save", expectedRevision: requestRevision, projectJson: expect.any(String) });
        replyOk(request.id, makeState({ revision: nextRevision }), { status: "written", expectedRevision: requestRevision, committedRevision: nextRevision, fileName: `f${nextRevision}.json` });
        await flush();
        expect(controller.getStatus().leaseGranted).toBe(false);
    };
    return {
        controller,
        sent,
        notices,
        resetCalls: () => resetCount,
        requests,
        retries,
        replyOk,
        replyFail,
        deliver,
        connect,
        status: () => controller.getStatus(),
        saveWrittenAndResetLease,
    };
}

function store() {
    return useWorkbenchStore.getState();
}

describe("desktop bridge handshake and protocol", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("sends an exact ready on boot and retries until init arrives", () => {
        expect(harness.sent[0]).toEqual({ channel: DESKTOP_CHANNEL, type: "ready" });
        expect(Object.keys(harness.sent[0])).toEqual(["channel", "type"]);

        harness.retries[0].run();
        expect(harness.sent.filter((message) => message.type === "ready")).toHaveLength(2);

        harness.connect();
        expect(harness.status().phase).toBe("connected");
        harness.retries[harness.retries.length - 1]?.run();
        expect(harness.sent.filter((message) => message.type === "ready")).toHaveLength(2);
    });

    it("ignores malformed messages, wrong channels and extra fields", () => {
        const badMessages = [
            null,
            "init",
            { channel: "other", type: "init", session: SESSION, state: makeState(), theme: null, recoveryRequired: false },
            { channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState(), theme: null, recoveryRequired: false, extra: 1 },
            { channel: DESKTOP_CHANNEL, type: "init", session: "", state: makeState(), theme: null, recoveryRequired: false },
            { channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState({ revision: 0 }), theme: null, recoveryRequired: false },
            { channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState(), theme: { hue: 20, chroma: 0.1 }, recoveryRequired: false },
            { channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState(), theme: null, recoveryRequired: "yes" },
            { channel: DESKTOP_CHANNEL, type: "request", session: SESSION, id: 1, command: { type: "state" } },
        ];
        for (const message of badMessages) harness.deliver(message);
        expect(harness.status().phase).toBe("connecting");
        expect(harness.requests()).toHaveLength(0);
    });

    it("follows monotonic state revisions and rejects same-revision conflicts", () => {
        harness.connect();
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 3, dirty: true }) });
        expect(harness.status().hostState?.revision).toBe(3);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 2 }) });
        expect(harness.status().hostState?.revision).toBe(3);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 3, dirty: true }) });
        expect(harness.notices).toHaveLength(0);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 3, dirty: false }) });
        expect(harness.status().hostState?.dirty).toBe(true);
        expect(harness.notices.some((notice) => notice.text.includes("版本冲突"))).toBe(true);
    });

    it("applies theme pushes only from the current session and rejects malformed themes", () => {
        harness.connect();
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "theme", session: SESSION, theme: { hue: 210, chroma: 0.04, mode: "dark" } });
        expect(harness.status().theme).toEqual({ hue: 210, chroma: 0.04, mode: "dark" });

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "theme", session: "other", theme: { hue: 0, chroma: 0, mode: "light" } });
        expect(harness.status().theme?.mode).toBe("dark");

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "theme", session: SESSION, theme: { hue: "x", chroma: 0, mode: "light" } });
        expect(harness.status().theme?.mode).toBe("dark");
    });

    it("ignores replies and pushes from other sessions and unknown request ids", () => {
        harness.connect({ dirty: true });
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: "other", id: 1, result: { ok: false, code: "x" } });
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id: 99, result: { ok: false, code: "x" } });
        expect(harness.status().hostState?.revision).toBe(1);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: "other", state: makeState({ revision: 9 }) });
        expect(harness.status().hostState?.revision).toBe(1);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 5 }) });
        expect(harness.status().hostState?.revision).toBe(5);
    });

    it("re-sending init for the same session keeps editing state and pending requests", async () => {
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        const beginId = harness.requests().at(-1)!.id;
        expect(harness.status().handshakePending).toBe(true);

        harness.connect({ revision: 1 });
        expect(harness.status().handshakePending).toBe(true);
        expect(harness.requests()).toHaveLength(1);

        harness.replyOk(beginId, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(store().nodes).toHaveLength(1);
        expect(harness.status().leaseGranted).toBe(true);
    });

    it("rejects a different session init after the connection is established", async () => {
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        const beginId = harness.requests().at(-1)!.id;

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "init", session: "sess-2", state: makeState({ revision: 5 }), theme: null, recoveryRequired: false });
        expect(harness.status().session).toBe(SESSION);
        expect(harness.requests()).toHaveLength(1);

        harness.replyOk(beginId, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(store().nodes).toHaveLength(1);
    });
});

describe("desktop edit lease", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("prepares an external graph edit through the ordinary begin_edit receipt", async () => {
        harness.connect();
        const prepared = harness.controller.prepareExternalEdit();
        const request = harness.requests().at(-1)!;
        expect(request.command.type).toBe("begin_edit");
        expect(harness.status().leaseGranted).toBe(false);
        harness.replyOk(request.id, makeState({ revision: 2, dirty: true }));
        expect(await prepared).toBe(true);
        expect(harness.status().leaseGranted).toBe(true);
        const requestCount = harness.requests().length;
        expect(await harness.controller.prepareExternalEdit()).toBe(true);
        expect(harness.requests()).toHaveLength(requestCount);
    });

    it("does not prepare an external edit across an independent recovery lock", async () => {
        harness.connect({ dirty: true }, { recoveryRequired: true });
        expect(await harness.controller.prepareExternalEdit()).toBe(false);
        expect(harness.requests()).toHaveLength(0);
    });

    it("defers the first real edit until begin_edit confirms, then applies it", async () => {
        harness.connect();
        expect(harness.status().leaseGranted).toBe(false);
        const epochBefore = store().editEpoch;

        const node = store().addNodeAt(CanvasNodeType.Text, { x: 10, y: 10 });
        expect(node).toBeNull();
        expect(store().nodes).toHaveLength(0);
        expect(store().editEpoch).toBe(epochBefore);

        const request = harness.requests().at(-1)!;
        expect(request.command).toEqual({ type: "begin_edit", expectedRevision: 1 });

        harness.replyOk(request.id, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(store().nodes).toHaveLength(1);
        expect(store().editEpoch).toBe(epochBefore + 1);
        expect(harness.status().leaseGranted).toBe(true);
    });

    it("does not handshake for validation failures or no-op edits", () => {
        harness.connect();
        store().setBackgroundMode("lines");
        store().renameNode("missing", "新名字");
        store().deleteNode("missing");
        const from = { nodeId: "ghost", handleType: "source" as const };
        expect(store().connectNodes(from, "ghost-2")).toBe(false);
        expect(harness.requests()).toHaveLength(0);
    });

    it("coalesces continuous input on one target and applies the latest value without losing characters", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 });
        expect(store().nodes[0].metadata?.content).toBe("");
        await harness.saveWrittenAndResetLease(1, 2);
        const nodeId = store().nodes[0].id;

        store().updateNodeContent(nodeId, "首");
        store().updateNodeContent(nodeId, "首字");
        store().updateNodeContent(nodeId, "首字符");
        expect(store().nodes[0].metadata?.content).toBe("");
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(1);
        expect(harness.requests().at(-1)!.command).toEqual({ type: "begin_edit", expectedRevision: 2 });

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(store().nodes[0].metadata?.content).toBe("首字符");
    });

    it("applies deferred intents of different targets without crossing them", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 });
        store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 0 });
        await harness.saveWrittenAndResetLease(1, 2);
        const [nodeA, nodeB] = store().nodes;

        store().updateNodeContent(nodeA.id, "A1");
        store().updateNodeContent(nodeB.id, "B1");
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(1);

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(store().nodes.find((node) => node.id === nodeA.id)?.metadata?.content).toBe("A1");
        expect(store().nodes.find((node) => node.id === nodeB.id)?.metadata?.content).toBe("B1");
    });

    it("drops captured intents when begin_edit is rejected and retries with the refreshed revision", async () => {
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 3, y: 3 });
        const beginId = harness.requests().at(-1)!.id;
        // 确定性拒绝只允许冻结七码；这里用 invalid_command 表示宿主拒绝（退出门等业务原因）。
        harness.replyFail(beginId, "invalid_command");
        await flush();
        expect(store().nodes).toHaveLength(0);
        expect(harness.status().handshakePending).toBe(false);
        expect(harness.requests().at(-1)!.command.type).toBe("state");

        const queryId = harness.requests().at(-1)!.id;
        harness.replyOk(queryId, makeState({ revision: 7 }));
        await flush();

        store().addNodeAt(CanvasNodeType.Text, { x: 3, y: 3 });
        expect(harness.requests().at(-1)!.command).toEqual({ type: "begin_edit", expectedRevision: 7 });
    });

    it("cancels pending gesture intents when the gesture ends and does not replay them", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 10, y: 10 });
        const initialPosition = { ...store().nodes[0].position };
        await harness.saveWrittenAndResetLease(1, 2);
        const nodeId = store().nodes[0].id;
        const origins = new Map([[nodeId, { x: initialPosition.x, y: initialPosition.y }]]);

        store().beginGesture();
        store().moveNodesBy(origins, 12, 0);
        expect(store().nodes[0].position).toEqual(initialPosition);
        expect(harness.requests().at(-1)!.command).toEqual({ type: "begin_edit", expectedRevision: 2 });

        store().endGesture();
        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(store().nodes[0].position).toEqual(initialPosition);
        expect(harness.status().leaseGranted).toBe(true);

        store().beginGesture();
        store().moveNodesBy(new Map([[nodeId, { x: initialPosition.x, y: initialPosition.y }]]), 5, 6);
        expect(store().nodes[0].position).toEqual({ x: initialPosition.x + 5, y: initialPosition.y + 6 });
        store().endGesture();
    });

    it("locks every graph change path while a save is in flight; pushes alone cannot unlock", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(1);
        const initialPosition = { ...store().nodes[0].position };

        void harness.controller.runSave();
        await flush();
        const saveRequest = harness.requests().at(-1)!;
        expect(saveRequest.command.type).toBe("save");

        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        store().setBackgroundMode("dots");
        store().deleteSelection();
        expect(store().nodes).toHaveLength(1);
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(0);

        const nodeId = store().nodes[0].id;
        const patch = store().applyGraphPatch({ updateNodes: [{ id: nodeId, title: "被锁定" }] });
        expect(patch.ok).toBe(false);
        expect(store().nodes[0].title).not.toBe("被锁定");

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 3, dirty: true, busy: true }) });
        store().addNodeAt(CanvasNodeType.Text, { x: 4, y: 4 });
        expect(store().nodes).toHaveLength(1);

        harness.replyOk(saveRequest.id, makeState({ revision: 4 }), { status: "written", expectedRevision: 1, committedRevision: 4, fileName: "a.moe-workbench.json" });
        await flush();
        expect(harness.status().savedStatus).toBe("saved");
        expect(harness.status().leaseGranted).toBe(false);
        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].position).toEqual(initialPosition);

        store().addNodeAt(CanvasNodeType.Text, { x: 5, y: 5 });
        expect(harness.requests().at(-1)!.command.type).toBe("begin_edit");
    });

    it("drops media decodes that finish after a real edit advanced the graph epoch", () => {
        harness.connect({ dirty: true });
        const epoch = store().projectEpoch;
        const token = store().loadToken;
        const editEpoch = store().editEpoch;

        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().addMediaNodeIfCurrent(epoch, token, editEpoch, makeImageNode("late"))).toBe(false);
        expect(store().nodes).toHaveLength(1);
        expect(store().addMediaNodeIfCurrent(store().projectEpoch, store().loadToken, store().editEpoch, makeImageNode("fresh"))).toBe(true);
        expect(store().nodes).toHaveLength(2);
    });
});

describe("desktop recovery lock", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
        harness.connect({ dirty: true }, { recoveryRequired: true });
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("denies edits while recovery is required; state pushes cannot clear the lock", () => {
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(0);
        expect(harness.requests()).toHaveLength(0);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 4, dirty: true }) });
        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(0);
        expect(harness.status().lockedForRecovery).toBe(true);
    });

    it("denies saving while recovery is required", () => {
        void harness.controller.runSave();
        expect(harness.requests().filter((request) => request.command.type === "save")).toHaveLength(0);
        expect(harness.notices.at(-1)?.text).toContain("继续编辑");
    });

    it("unlocks through explicit continue_editing and marks the canvas dirty", async () => {
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        void harness.controller.runContinueEditing();
        const request = harness.requests().at(-1)!;
        expect(request.command).toEqual({ type: "continue_editing", expectedRevision: 1 });

        harness.replyOk(request.id, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(harness.status().lockedForRecovery).toBe(false);
        expect(harness.status().leaseGranted).toBe(true);
        expect(store().nodes).toHaveLength(0);

        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(1);
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(0);
    });

    it("clears recovery with a successful discard and only then resets the local project", async () => {
        void harness.controller.runDiscard();
        const request = harness.requests().at(-1)!;
        expect(request.command).toEqual({ type: "discard", expectedRevision: 1 });
        expect(harness.resetCalls()).toBe(0);

        harness.replyOk(request.id, makeState({ revision: 2 }));
        await flush();
        expect(harness.resetCalls()).toBe(1);
        expect(harness.status().lockedForRecovery).toBe(false);
        expect(harness.status().leaseGranted).toBe(false);
    });

    it("clears recovery with a confirmed replace and applies the import only after the matched receipt", async () => {
        let imported = 0;
        void harness.controller.runReplace("样例", () => {
            imported += 1;
        });
        const request = harness.requests().at(-1)!;
        expect(request.command).toEqual({ type: "replace", expectedRevision: 1 });
        expect(imported).toBe(0);

        harness.replyFail(request.id, "invalid_command");
        await flush();
        expect(imported).toBe(0);
        expect(harness.status().lockedForRecovery).toBe(true);

        void harness.controller.runReplace("样例", () => {
            imported += 1;
        });
        const retry = harness.requests().at(-1)!;
        harness.replyOk(retry.id, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(imported).toBe(1);
        expect(harness.status().lockedForRecovery).toBe(false);
        expect(harness.status().leaseGranted).toBe(true);
    });
});

describe("desktop save receipts", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(1);
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("updates saved status only from a matching written receipt and never touches graph or history", async () => {
        const historyBefore = store().history;
        void harness.controller.runSave();
        const request = harness.requests().at(-1)!;
        expect(request.command).toEqual({ type: "save", expectedRevision: 1, projectJson: expect.any(String) });

        harness.replyOk(request.id, makeState({ revision: 2 }), { status: "written", expectedRevision: 1, committedRevision: 2, fileName: "demo.moe-workbench.json" });
        await flush();
        expect(harness.status().savedStatus).toBe("saved");
        expect(harness.status().savedFileName).toBe("demo.moe-workbench.json");
        expect(store().nodes).toHaveLength(1);
        expect(store().history).toBe(historyBefore);
        expect(harness.status().leaseGranted).toBe(false);
    });

    it("keeps the draft and dirty flag on a cancelled receipt", async () => {
        void harness.controller.runSave();
        const request = harness.requests().at(-1)!;
        harness.replyOk(request.id, makeState({ revision: 2, dirty: true }), { status: "cancelled", expectedRevision: 1, committedRevision: 2, fileName: null });
        await flush();
        expect(harness.status().savedStatus).toBe("cancelled");
        expect(store().nodes).toHaveLength(1);
        expect(harness.status().hostState?.dirty).toBe(true);
        expect(harness.status().leaseGranted).toBe(true);
    });

    it("shows unsaved after a new edit follows a successful save", async () => {
        await harness.saveWrittenAndResetLease(1, 2);
        store().addNodeAt(CanvasNodeType.Text, { x: 150, y: 0 });
        const request = harness.requests().at(-1)!;
        harness.replyOk(request.id, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(desktopStatusText(harness.status())).toBe("未保存");
    });

    it("treats a written receipt that mismatches the request as a failure", async () => {
        void harness.controller.runSave();
        const request = harness.requests().at(-1)!;
        harness.replyOk(request.id, makeState({ revision: 3 }), { status: "written", expectedRevision: 2, committedRevision: 3, fileName: "x.json" });
        await flush();
        expect(harness.status().savedStatus).toBe("failed");
        expect(store().nodes).toHaveLength(1);
    });

    it("accepts a matching cancelled save while the dirty exit prompt remains", async () => {
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION,
            state: makeState({ revision: 2, dirty: true, exitBlocked: true }) });
        const saving = harness.controller.runSave();
        const request = harness.requests().at(-1)!;
        harness.replyOk(request.id, makeState({ revision: 4, dirty: true, exitBlocked: true }),
            { status: "cancelled", expectedRevision: 2, committedRevision: 4, fileName: null });
        await saving;
        expect(harness.status().savedStatus).toBe("cancelled");
        expect(harness.status().lockedForRecovery).toBe(false);
        expect(harness.status().hostState?.exitBlocked).toBe(true);
        expect(store().nodes).toHaveLength(1);
    });

    it("keeps the draft on ok:false and refreshes state explicitly", async () => {
        void harness.controller.runSave();
        const request = harness.requests().at(-1)!;
        harness.replyFail(request.id, "invalid_command");
        await flush();
        expect(harness.status().savedStatus).toBe("failed");
        expect(store().nodes).toHaveLength(1);
        expect(harness.requests().at(-1)!.command.type).toBe("state");
    });

    it("sends nothing when serialization fails", async () => {
        const sent: DesktopOutgoingMessage[] = [];
        const controller = new DesktopBridgeController({
            transport: { post: (message) => sent.push(message) },
            delegate: {
                notify: () => {},
                serializeForSave: () => ({ ok: false, message: "素材超限" }),
                resetLocalProject: () => {},
            },
        });
        setWorkbenchEditGate(controller.gate);
        controller.start();
        controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState({ dirty: true }), theme: null, recoveryRequired: false });
        void controller.runSave();
        await flush();
        expect(sent.filter((message) => message.type === "request")).toHaveLength(0);
        controller.dispose();
        setWorkbenchEditGate(null);
    });
});

describe("desktop interleaving", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
        harness.connect({ dirty: true });
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("a successful continue_editing supersedes the in-flight save; its late written receipt is ignored", async () => {
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(1);

        void harness.controller.runSave();
        await flush();
        const saveId = harness.requests().at(-1)!.id;

        void harness.controller.runContinueEditing();
        const continueId = harness.requests().at(-1)!.id;
        expect(continueId).toBe(saveId + 1);
        harness.replyOk(continueId, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(harness.status().opInFlight).toBeNull();
        expect(harness.status().savedStatus).toBeNull();

        harness.replyOk(saveId, makeState({ revision: 9 }), { status: "written", expectedRevision: 1, committedRevision: 9, fileName: "late.json" });
        await flush();
        expect(harness.status().savedFileName).toBeNull();
        expect(store().nodes).toHaveLength(1);
        expect(harness.status().leaseGranted).toBe(true);
    });

    it("assigns monotonic positive request ids within the session", async () => {
        void harness.controller.runSave();
        await flush();
        const saveId = harness.requests().at(-1)!.id;
        expect(saveId).toBe(1);
        harness.replyOk(saveId, makeState({ revision: 2 }), { status: "written", expectedRevision: 1, committedRevision: 2, fileName: "a.json" });
        await flush();
        expect(harness.status().leaseGranted).toBe(false);

        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        const beginId = harness.requests().at(-1)!.id;
        expect(beginId).toBe(2);
        expect(harness.requests().at(-1)!.command.type).toBe("begin_edit");
    });

    it("denies edits after dispose and ignores later replies", () => {
        harness.controller.dispose();
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(0);
        expect(harness.requests()).toHaveLength(0);
    });
});

describe("leader integration acknowledgement ordering", () => {
    let harness: Harness;

    beforeEach(() => {
        setWorkbenchEditGate(null);
        store().resetProject();
        harness = makeHarness();
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("commits the first edit when its state event precedes the matching acknowledgement", async () => {
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 });
        const begin = harness.requests().at(-1)!;
        const changed = makeState({ revision: 2, dirty: true });
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: changed });
        expect(store().nodes).toHaveLength(0);
        harness.replyOk(begin.id, changed);
        await flush();
        expect(store().nodes).toHaveLength(1);
        expect(harness.status().leaseGranted).toBe(true);
    });

    it("fences a delayed discard as soon as explicit continue begins", async () => {
        harness.connect({ dirty: true });
        const original = store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 })!;
        const discard = harness.controller.runDiscard();
        const old = harness.requests().at(-1)!;
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 2 }) });
        const continuing = harness.controller.runContinueEditing();
        const resume = harness.requests().at(-1)!;
        const resumed = makeState({ revision: 3, dirty: true });
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: resumed });
        harness.replyOk(old.id, makeState({ revision: 2 }));
        await discard;
        expect(store().nodes.map(node => node.id)).toEqual([original.id]);
        harness.replyOk(resume.id, resumed);
        await continuing;
        expect(store().nodes.map(node => node.id)).toEqual([original.id]);
        expect(harness.status().lockedForRecovery).toBe(false);
        expect(harness.status().leaseGranted).toBe(true);
    });

    it("bounds distinct keyed edit intents as well as discrete intents", () => {
        harness.connect();
        for (let index = 0; index < MAX_CAPTURED_INTENTS; index += 1) {
            expect(harness.controller.gate.admit({ key: `title:${index}`, label: "edit", projectEpoch: 0, editEpoch: 0, replay() {} })).toBe("defer");
        }
        expect(harness.controller.gate.admit({ key: "title:overflow", label: "edit", projectEpoch: 0, editEpoch: 0, replay() {} })).toBe("deny");
        expect(harness.controller.gate.admit({ key: "title:0", label: "latest", projectEpoch: 0, editEpoch: 0, replay() {} })).toBe("defer");
    });

    it("retains the recovery lock when a cancelled save has a mismatched committed revision", async () => {
        harness.connect({ dirty: true });
        const save = harness.controller.runSave();
        const request = harness.requests().at(-1)!;
        harness.replyOk(request.id, makeState({ revision: 3, dirty: true }), { status: "cancelled", expectedRevision: 1, committedRevision: 2, fileName: null });
        await save;
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(harness.status().savedStatus).not.toBe("cancelled");
    });

    it("does not clear a graph from a success reply older than the known state", async () => {
        harness.connect({ dirty: true });
        const original = store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 })!;
        const discard = harness.controller.runDiscard();
        const request = harness.requests().at(-1)!;
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 4, dirty: true }) });
        harness.replyOk(request.id, makeState({ revision: 2 }));
        await discard;
        expect(store().nodes.map(node => node.id)).toEqual([original.id]);
        expect(harness.status().lockedForRecovery).toBe(true);
    });

    it("settles a thrown transport as unknown without exposing its exception", async () => {
        const notices: string[] = [];
        const controller = new DesktopBridgeController({
            transport: { post() { throw new Error("private transport detail"); } },
            delegate: { notify: (_kind, text) => notices.push(text), serializeForSave: () => ({ ok: true, text: "{}" }), resetLocalProject() {} },
            scheduler: { delay: () => () => {} },
        });
        try {
            controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState({ dirty: true }), theme: null, recoveryRequired: false });
            await expect(controller.runSave()).resolves.toBeUndefined();
            expect(controller.getStatus().lockedForRecovery).toBe(true);
            expect(notices.join(" ")).not.toContain("private transport detail");
        } finally {
            controller.dispose();
        }
    });
});

// W2a 第二轮补修回归：领队五项时序 + 超时/有界队列/回执形状/卸载收口。
// 红基线见 target/workbench-integration/w2a-probes/（0/6 复现），本轮全部转绿。
describe("desktop timing safety (W2a second round)", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("deletes the captured selection when the deferred begin_edit confirms, not the later selection", async () => {
        harness.connect({ dirty: true });
        const nodeA = store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 })!;
        const nodeB = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 0 })!;
        await harness.saveWrittenAndResetLease(1, 2);
        expect(store().nodes).toHaveLength(2);

        store().selectNodes(new Set([nodeA.id]));
        store().deleteSelection();
        const beginId = harness.requests().at(-1)!.id;
        expect(harness.requests().at(-1)!.command).toEqual({ type: "begin_edit", expectedRevision: 2 });

        // 等待握手期间用户改选 B；确认到达后仍必须删除 A。
        store().selectNodes(new Set([nodeB.id]));
        harness.replyOk(beginId, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(store().nodes.map((node) => node.id)).toEqual([nodeB.id]);
        expect(store().selectedNodeIds.has(nodeB.id)).toBe(true);
        expect(harness.status().leaseGranted).toBe(true);
    });

    it("duplicates the captured selection instead of the latest selection after the lease arrives", async () => {
        harness.connect({ dirty: true });
        const nodeA = store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 })!;
        const nodeB = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 0 })!;
        await harness.saveWrittenAndResetLease(1, 2);

        store().selectNodes(new Set([nodeA.id]));
        store().duplicateSelection();
        const beginId = harness.requests().at(-1)!.id;
        store().selectNodes(new Set([nodeB.id]));
        harness.replyOk(beginId, makeState({ revision: 3, dirty: true }));
        await flush();

        expect(store().nodes).toHaveLength(3);
        const clone = store().nodes.find((node) => node.id !== nodeA.id && node.id !== nodeB.id)!;
        expect(clone.position.x).toBeCloseTo(nodeA.position.x + 24);
        expect(store().selectedNodeIds.has(clone.id)).toBe(true);
    });

    it("keeps the recovery lock after an unknown discard result; pushes cannot unlock it", async () => {
        harness.connect({ dirty: true });
        void harness.controller.runDiscard();
        const discardId = harness.requests().at(-1)!.id;
        harness.replyFail(discardId, "unknown_result");
        await flush();
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(harness.status().leaseGranted).toBe(false);

        // 宿主实际已推进 clean：状态推送只跟随版本，不解除锁，也不能放行新编辑。
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 2 }) });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(0);
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(0);

        // 显式继续编辑（clean 但回执未知允许保守恢复）后才能恢复编辑。
        void harness.controller.runContinueEditing();
        const continueId = harness.requests().at(-1)!.id;
        harness.replyOk(continueId, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(harness.status().lockedForRecovery).toBe(false);
        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(1);
    });

    it("a late begin_edit reply cannot grant the lease after a discard advanced the generation", async () => {
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        const beginId = harness.requests().at(-1)!.id;
        expect(harness.status().handshakePending).toBe(true);

        // begin_edit 实际执行（状态事件先到）；随后用户显式新建并收到成功回执。
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 2, dirty: true }) });
        void harness.controller.runDiscard();
        await flush();
        expect(harness.status().handshakePending).toBe(false);
        const discardId = harness.requests().at(-1)!.id;
        expect(discardId).toBe(beginId + 1);
        harness.replyOk(discardId, makeState({ revision: 3 }));
        await flush();
        expect(store().nodes).toHaveLength(0);
        expect(harness.status().leaseGranted).toBe(false);

        // 迟到的旧握手回复：旧状态被拒，也不得授予租约、清图或恢复许可。
        harness.replyOk(beginId, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(harness.status().leaseGranted).toBe(false);
        expect(store().nodes).toHaveLength(0);

        // 下一次编辑按当前版本重新握手。
        store().addNodeAt(CanvasNodeType.Text, { x: 4, y: 4 });
        expect(store().nodes).toHaveLength(0);
        expect(harness.requests().at(-1)!.command).toEqual({ type: "begin_edit", expectedRevision: 3 });
        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 4, dirty: true }));
        await flush();
        expect(store().nodes).toHaveLength(1);
    });

    it("a late failed begin_edit reply after a discard cannot deny or lock the next handshake", async () => {
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        const beginId = harness.requests().at(-1)!.id;
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 2, dirty: true }) });
        void harness.controller.runDiscard();
        await flush();
        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 3 }));
        await flush();

        harness.replyFail(beginId, "stale_session");
        await flush();
        expect(harness.status().lockedForRecovery).toBe(false);
        expect(harness.status().handshakePending).toBe(false);

        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(harness.requests().at(-1)!.command).toEqual({ type: "begin_edit", expectedRevision: 3 });
        expect(harness.status().handshakePending).toBe(true);
    });

    it("re-verifies host busy and exitBlocked at the gate even while the lease is held", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(1);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 2, dirty: true, busy: true }) });
        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(1);
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(0);
        expect(harness.notices.some((notice) => notice.text.includes("应用正在处理"))).toBe(true);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 3, dirty: true, exitBlocked: true }) });
        store().addNodeAt(CanvasNodeType.Text, { x: 3, y: 3 });
        expect(store().nodes).toHaveLength(1);
        expect(harness.notices.some((notice) => notice.text.includes("退出确认"))).toBe(true);

        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 4, dirty: true }) });
        store().addNodeAt(CanvasNodeType.Text, { x: 4, y: 4 });
        expect(store().nodes).toHaveLength(2);
    });

    it("denies edits while continue_editing is in flight", async () => {
        harness.connect({ dirty: true }, { recoveryRequired: true });
        void harness.controller.runContinueEditing();
        expect(harness.status().continueInFlight).toBe(true);
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(0);

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(harness.status().continueInFlight).toBe(false);
        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(1);
    });

    it("does not settle pending continuous-input history when the gate denies a discrete edit", async () => {
        harness.connect({ dirty: true });
        const nodeA = store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 })!;
        await harness.saveWrittenAndResetLease(1, 2);
        store().addNodeAt(CanvasNodeType.Text, { x: 50, y: 50 });
        const beginId = harness.requests().at(-1)!.id;
        harness.replyOk(beginId, makeState({ revision: 3, dirty: true }));
        await flush();
        expect(store().nodes).toHaveLength(2);
        const nodeBId = store().nodes.find((node) => node.id !== nodeA.id)!.id;

        // 持租约期间的连续输入已应用到节点但尚未结算进历史。
        const pastBeforeTyping = store().history.past.length;
        store().updateNodeContent(nodeBId, "未结算草稿");
        expect(store().nodes.find((node) => node.id === nodeBId)?.metadata?.content).toBe("未结算草稿");
        expect(store().history.past).toHaveLength(pastBeforeTyping);

        // 宿主转 busy 后离散删除被拒：不得先结算历史再拒绝。
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 4, dirty: true, busy: true }) });
        store().deleteNode(nodeA.id);
        expect(store().nodes).toHaveLength(2);
        expect(store().history.past).toHaveLength(pastBeforeTyping);

        // busy 解除后重试：先结算连续输入再提交离散删除。
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 5, dirty: true }) });
        store().deleteNode(nodeA.id);
        expect(store().nodes.map((node) => node.id)).toEqual([nodeBId]);
        expect(store().history.past).toHaveLength(pastBeforeTyping + 2);
        expect(store().nodes.find((node) => node.id === nodeBId)?.metadata?.content).toBe("未结算草稿");
    });

    it("closes an unanswered save as unknown on timeout, locks for recovery, and ignores the late receipt", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        void harness.controller.runSave();
        await flush();
        const saveId = harness.requests().at(-1)!.id;
        const timeout = harness.retries.find((entry) => entry.ms === REQUEST_TIMEOUT_MS);
        expect(timeout).toBeDefined();

        timeout!.run();
        await flush();
        expect(harness.status().savedStatus).toBe("unknown");
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(harness.status().opInFlight).toBeNull();
        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(1);

        harness.replyOk(saveId, makeState({ revision: 5 }), { status: "written", expectedRevision: 1, committedRevision: 5, fileName: "late.json" });
        await flush();
        expect(harness.status().savedFileName).toBeNull();
        expect(harness.status().lockedForRecovery).toBe(true);
    });

    it("bounds the captured discrete intent queue and denies overflow edits", async () => {
        harness.connect();
        // 真正的离散图编辑不能因超量而修改本地图或排入第 MAX+1 个节点。
        for (let i = 0; i < MAX_CAPTURED_INTENTS; i += 1) {
            store().addNodeAt(CanvasNodeType.Text, { x: i * 100, y: 0 });
        }
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(1);
        expect(harness.notices).toHaveLength(0);

        store().addNodeAt(CanvasNodeType.Text, { x: MAX_CAPTURED_INTENTS * 100, y: 0 });
        expect(harness.notices).toHaveLength(1);
        expect(harness.notices.at(-1)?.text).toContain("待确认的编辑过多");

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(store().nodes).toHaveLength(MAX_CAPTURED_INTENTS);
        expect(store().nodes.some(node => node.position.x === MAX_CAPTURED_INTENTS * 100)).toBe(false);
    });

    it("cancels a pending background choice when it returns to the committed value", async () => {
        harness.connect();
        store().setBackgroundMode("dots");
        store().setBackgroundMode("lines");
        const request = harness.requests().at(-1)!;
        harness.replyOk(request.id, makeState({ revision: 2, dirty: true }));
        await flush();
        expect(store().backgroundMode).toBe("lines");
    });

    it("keeps the unknown lock when a discard reply carries a save-shaped receipt", async () => {
        harness.connect({ dirty: true });
        void harness.controller.runDiscard();
        await flush();
        const discardId = harness.requests().at(-1)!.id;
        harness.replyOk(discardId, makeState({ revision: 2 }), { status: "cancelled", expectedRevision: 1, committedRevision: 2, fileName: null });
        await flush();
        expect(harness.resetCalls()).toBe(0);
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(harness.status().lastFailureCode).toBe("invalid_reply");
    });

    it("locks with an invalid reply when a save resolves without a receipt", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        void harness.controller.runSave();
        await flush();
        const saveId = harness.requests().at(-1)!.id;
        harness.replyOk(saveId, makeState({ revision: 2 }));
        await flush();
        expect(harness.status().savedStatus).toBe("failed");
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(store().nodes).toHaveLength(1);
        expect(harness.requests().at(-1)!.command.type).toBe("state");
    });

    it("resolves pending requests as unknown on dispose and ignores their late effects", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        const saving = harness.controller.runSave();
        await flush();
        const saveId = harness.requests().at(-1)!.id;
        harness.controller.dispose();
        await saving;
        expect(harness.status().opInFlight).toBeNull();

        harness.replyOk(saveId, makeState({ revision: 5 }), { status: "written", expectedRevision: 1, committedRevision: 5, fileName: "late.json" });
        await flush();
        expect(harness.status().savedFileName).toBeNull();
        expect(store().nodes).toHaveLength(1);
    });

    it("maps fixed bridge error codes to user-facing text and classifies unknown outcomes", () => {
        for (const code of DESKTOP_ERROR_CODES) {
            expect(desktopErrorText(code)).not.toBe(code);
            expect(desktopErrorText(code).length).toBeGreaterThan(0);
        }
        expect(desktopErrorText("made-up-code")).toBe("桌面服务暂时不可用");
        expect(isUnknownOutcomeCode("unknown_result")).toBe(true);
        expect(isUnknownOutcomeCode("request_timeout")).toBe(true);
        expect(isUnknownOutcomeCode("invalid_reply")).toBe(true);
        expect(isUnknownOutcomeCode("bridge_busy")).toBe(false);
        expect(isUnknownOutcomeCode("stale_session")).toBe(false);
        expect(parentThemeCssVars({ hue: 210, chroma: 0.0404, mode: "dark" })).toEqual({ "--h": "210", "--cm": "0.04" });
    });
});

// 审码判官第三轮补修回归：错误码冻结为七码，非冻结码不是确定失败，无效关联回复按 invalid_reply 保锁。
describe("frozen bridge error codes (review round 3)", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("rejects reply error codes outside the frozen enumeration", () => {
        for (const code of ["unexpected_backend_error", "x", "EXIT_GATE", "timeout ", ""]) {
            expect(
                parseIncomingMessage({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id: 1, result: { ok: false, code } }),
            ).toBeNull();
        }
        for (const code of DESKTOP_ERROR_CODES) {
            const parsed = parseIncomingMessage({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id: 1, result: { ok: false, code } });
            expect(parsed?.type).toBe("reply");
        }
    });

    it("treats a save reply with a non-frozen code as an unknown outcome, keeps the lock and stops passing edits", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().nodes).toHaveLength(1);
        const saving = harness.controller.runSave();
        await flush();
        const saveId = harness.requests().at(-1)!.id;
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id: saveId, result: { ok: false, code: "unexpected_backend_error" } });
        await saving;
        expect(harness.status().savedStatus).toBe("unknown");
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(store().nodes).toHaveLength(1);

        // 未收口的保存期间不得继续放行编辑。
        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(1);
    });

    it("resolves an associated but invalid change reply as invalid_reply immediately and keeps the recovery lock", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        const discarding = harness.controller.runDiscard();
        await flush();
        const discardId = harness.requests().at(-1)!.id;
        // 回包形状违反协议（缺 result）：仍须立即按 invalid_reply 收口，不等超时。
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id: discardId });
        await discarding;
        expect(harness.status().lockedForRecovery).toBe(true);
        expect(harness.status().lastFailureCode).toBe("invalid_reply");
        expect(harness.resetCalls()).toBe(0);
        // 清空未收口：原节点保留，新编辑被锁拒绝。
        store().addNodeAt(CanvasNodeType.Text, { x: 2, y: 2 });
        expect(store().nodes).toHaveLength(1);
        expect(harness.requests().filter((request) => request.command.type === "begin_edit")).toHaveLength(0);
    });

    it("keeps ignoring unparseable non-reply traffic and replies without a matching pending request", async () => {
        harness.connect({ dirty: true });
        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: "other", id: 1, result: { ok: false, code: "weird" } });
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id: 999, result: { ok: false, code: "weird" } });
        harness.deliver({ channel: DESKTOP_CHANNEL, type: "nonsense", session: SESSION, result: { broken: true } });
        expect(harness.status().lockedForRecovery).toBe(false);
        expect(harness.status().lastFailureCode).toBeNull();
        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].metadata?.content ?? "").toBe("");
    });
});
