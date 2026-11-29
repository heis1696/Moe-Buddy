// 审码判官第三轮补修回归：待决输入撤回与硬预算候选校验。
// 全部经真实 DesktopBridgeController 门 + 真实 store 联动驱动，不用假门替身。
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CanvasNodeType } from "@/types/canvas";
import { DesktopBridgeController, type DesktopBridgeStatus, type DesktopDelegate } from "../src/workbench/desktop-bridge";
import { DESKTOP_CHANNEL, type DesktopOutgoingMessage, type DesktopProjectState, type DesktopSaveReceipt } from "../src/workbench/desktop-protocol";
import { WORKBENCH_LIMITS } from "../src/workbench/limits";
import { setWorkbenchEditGate, useWorkbenchStore } from "../src/workbench/workbench-store";
import { createProjectDocument, serializeProject } from "../src/workbench/project-format";

const SESSION = "sess-gate";

function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeState(overrides: Partial<DesktopProjectState> = {}): DesktopProjectState {
    return { revision: 1, dirty: false, exitBlocked: false, busy: false, ...overrides };
}

type Harness = {
    controller: DesktopBridgeController;
    requests: () => Array<Extract<DesktopOutgoingMessage, { type: "request" }>>;
    replyOk: (id: number, state: DesktopProjectState, receipt?: DesktopSaveReceipt | null) => void;
    connect: (stateOverrides?: Partial<DesktopProjectState>) => void;
    status: () => DesktopBridgeStatus;
    /** 一次 written 保存把租约退回未持有（宿主转 clean），返回发起时的宿主修订。 */
    saveWrittenAndResetLease: (requestRevision: number, nextRevision: number) => Promise<void>;
};

function makeHarness(): Harness {
    const sent: DesktopOutgoingMessage[] = [];
    const delegate: DesktopDelegate = {
        notify: () => {},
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
        resetLocalProject: () => useWorkbenchStore.getState().resetProject(),
    };
    const controller = new DesktopBridgeController({
        transport: { post: (message) => sent.push(message) },
        delegate,
        scheduler: { delay: () => () => {} },
    });
    setWorkbenchEditGate(controller.gate);
    const requests = () => sent.filter((message): message is Extract<DesktopOutgoingMessage, { type: "request" }> => message.type === "request");
    return {
        controller,
        requests,
        replyOk: (id, state, receipt: DesktopSaveReceipt | null = null) => {
            controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id, result: { ok: true, reply: { state, receipt } } });
        },
        connect: (stateOverrides: Partial<DesktopProjectState> = {}) => {
            controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState(stateOverrides), theme: null, recoveryRequired: false });
        },
        status: () => controller.getStatus(),
        saveWrittenAndResetLease: async (requestRevision: number, nextRevision: number) => {
            void controller.runSave();
            await flush();
            const request = requests().at(-1)!;
            expect(request.command).toEqual({ type: "save", expectedRevision: requestRevision, projectJson: expect.any(String) });
            controller.handleMessage({
                channel: DESKTOP_CHANNEL,
                type: "reply",
                session: SESSION,
                id: request.id,
                result: { ok: true, reply: { state: makeState({ revision: nextRevision }), receipt: { status: "written", expectedRevision: requestRevision, committedRevision: nextRevision, fileName: `f${nextRevision}.json` } } },
            });
            await flush();
            expect(controller.getStatus().leaseGranted).toBe(false);
        },
    };
}

function store() {
    return useWorkbenchStore.getState();
}

// beforeEach 的建链/建节点/保存已消耗若干请求：各测试只统计其后的新增握手数。
function countHandshakes(harness: Harness): number {
    return harness.requests().filter((request) => request.command.type === "begin_edit").length;
}

describe("pending input withdrawal (review round 3)", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 10, y: 10 });
        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 2, dirty: true }));
        return flush().then(async () => {
            // 宿主转 clean、租约退回未持有：后续连续输入需要重新握手，才能制造待决窗口。
            await harness.saveWrittenAndResetLease(2, 3);
        });
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("cancels the pending content input when the candidate returns to the committed empty value", async () => {
        const nodeId = store().nodes[0].id;

        store().updateNodeContent(nodeId, "x");
        expect(harness.status().handshakePending).toBe(true);
        // 握手前撤回空值：候选回到已提交值，旧 "x" 不得在租约到达后重放。
        store().updateNodeContent(nodeId, "");

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 4, dirty: true }));
        await flush();
        expect(store().nodes[0].metadata?.content).toBe("");

        // 取消后图内容未变：项目仍可保存，不残留待决文本。
        const document = createProjectDocument({ nodes: store().nodes, connections: store().connections });
        expect(document.ok).toBe(true);
        if (document.ok) expect(serializeProject(document.project).ok).toBe(true);
    });

    it("cancels the pending title intent when the title returns to the committed value", async () => {
        const nodeId = store().nodes[0].id;
        const committedTitle = store().nodes[0].title;

        store().renameNode(nodeId, "握手前的新标题");
        store().renameNode(nodeId, committedTitle);

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 4, dirty: true }));
        await flush();
        expect(store().nodes[0].title).toBe(committedTitle);
    });

    it("cancels the pending metadata intent when the parameter returns to the committed value", async () => {
        const nodeId = store().nodes[0].id;
        const committedFontSize = store().nodes[0].metadata?.fontSize;

        store().updateNodeMetadata(nodeId, { fontSize: 20 });
        store().updateNodeMetadata(nodeId, { fontSize: committedFontSize ?? 14 });

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 4, dirty: true }));
        await flush();
        expect(store().nodes[0].metadata?.fontSize).toBe(committedFontSize ?? 14);
    });

    it("keeps a replacement candidate when the withdrawal is itself a new pending value", async () => {
        const nodeId = store().nodes[0].id;

        store().updateNodeContent(nodeId, "x");
        // 撤回到空后又输入新值：最新候选覆盖旧候选，租约到达后只应用新值。
        store().updateNodeContent(nodeId, "");
        store().updateNodeContent(nodeId, "y");

        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 4, dirty: true }));
        await flush();
        expect(store().nodes[0].metadata?.content).toBe("y");
    });
});

describe("hard budget candidates (review round 3)", () => {
    let harness: Harness;

    beforeEach(() => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = makeHarness();
        harness.controller.start();
        harness.connect();
        store().addNodeAt(CanvasNodeType.Text, { x: 10, y: 10 });
        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 2, dirty: true }));
        return flush().then(async () => {
            await harness.saveWrittenAndResetLease(2, 3);
        });
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
    });

    it("rejects an over-budget text candidate before the handshake and keeps the project savable", async () => {
        const nodeId = store().nodes[0].id;
        const historyBefore = store().history;
        const handshakesBefore = countHandshakes(harness);

        expect(store().updateNodeContent(nodeId, "x".repeat(WORKBENCH_LIMITS.maxTextContentLength + 1))).toBe(false);
        expect(store().nodes[0].metadata?.content ?? "").toBe("");
        expect(store().history).toBe(historyBefore);
        expect(countHandshakes(harness)).toBe(handshakesBefore);

        // 超限候选不经 maxlen 之外的任何豁免：图保持可保存。
        const document = createProjectDocument({ nodes: store().nodes, connections: store().connections });
        expect(document.ok).toBe(true);
        if (document.ok) expect(serializeProject(document.project).ok).toBe(true);
    });

    it("rejects an over-budget title candidate before the handshake", () => {
        const nodeId = store().nodes[0].id;
        const committedTitle = store().nodes[0].title;
        const historyBefore = store().history;
        const handshakesBefore = countHandshakes(harness);

        expect(store().renameNode(nodeId, "长".repeat(WORKBENCH_LIMITS.maxTitleLength + 1))).toBe(false);
        expect(store().nodes[0].title).toBe(committedTitle);
        expect(store().history).toBe(historyBefore);
        expect(countHandshakes(harness)).toBe(handshakesBefore);
    });

    it("rejects out-of-range rule parameters before the handshake", async () => {
        // 无租约时规则节点创建同样需要握手：先授权它进入图，再测参数候选。
        store().addRuleNodeAt({ x: 200, y: 200 });
        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 4, dirty: true }));
        await flush();
        const ruleNode = store().nodes.find((node) => node.type === "rule:character-action")!;
        const committed = ruleNode.metadata!.rule;
        const historyBefore = store().history;
        const handshakesBefore = countHandshakes(harness);

        const oversized = JSON.parse(JSON.stringify(committed)) as NonNullable<typeof committed>;
        oversized.anchor.offsetX = 100_001;
        expect(store().updateNodeMetadata(ruleNode.id, { rule: oversized })).toBe(false);
        expect(store().nodes.find((node) => node.id === ruleNode.id)!.metadata!.rule).toEqual(committed);
        expect(store().history).toBe(historyBefore);
        expect(countHandshakes(harness)).toBe(handshakesBefore);
    });

    it("rejects gesture moves beyond the coordinate budget without handshake", () => {
        const nodeId = store().nodes[0].id;
        const origin = { ...store().nodes[0].position };
        const historyBefore = store().history;
        const handshakesBefore = countHandshakes(harness);
        store().beginGesture();

        store().moveNodesBy(new Map([[nodeId, origin]]), WORKBENCH_LIMITS.maxCoordinate * 2, 0);
        expect(store().nodes[0].position).toEqual(origin);
        expect(store().history).toBe(historyBefore);
        expect(countHandshakes(harness)).toBe(handshakesBefore);
        store().endGesture();
    });

    it("rejects resizes beyond the node size budget without handshake", () => {
        const nodeId = store().nodes[0].id;
        const before = store().nodes.find((node) => node.id === nodeId)!;
        const historyBefore = store().history;
        const handshakesBefore = countHandshakes(harness);
        store().beginGesture();

        store().updateNodeRect(nodeId, 0, 50, undefined);
        store().updateNodeRect(nodeId, WORKBENCH_LIMITS.maxNodeSize + 1, 50, undefined);
        const after = store().nodes.find((node) => node.id === nodeId)!;
        expect(after.width).toBe(before.width);
        expect(after.height).toBe(before.height);
        expect(store().history).toBe(historyBefore);
        expect(countHandshakes(harness)).toBe(handshakesBefore);
        store().endGesture();
    });

    it("still accepts normal continuous input, first characters and bounded gestures", async () => {
        const nodeId = store().nodes[0].id;
        const origin = { ...store().nodes[0].position };
        const handshakesBefore = countHandshakes(harness);

        // 首字符/连续输入照常合并为一次握手与一次应用。
        store().updateNodeContent(nodeId, "首");
        store().updateNodeContent(nodeId, "首字");
        expect(countHandshakes(harness)).toBe(handshakesBefore + 1);
        harness.replyOk(harness.requests().at(-1)!.id, makeState({ revision: 4, dirty: true }));
        await flush();
        expect(store().nodes[0].metadata?.content).toBe("首字");

        // 有界手势照常工作：一条整组历史。
        const historyBefore = store().history.past.length;
        store().beginGesture();
        store().moveNodesBy(new Map([[nodeId, { ...store().nodes[0].position }]]), 30, 0);
        store().moveNodesBy(new Map([[nodeId, { ...store().nodes[0].position }]]), 0, 20);
        store().endGesture();
        expect(store().nodes[0].position).toEqual({ x: origin.x + 30, y: origin.y + 20 });
        // 连续输入结算 1 条 + 手势整组 1 条。
        expect(store().history.past.length).toBe(historyBefore + 2);
        store().undo();
        expect(store().nodes[0].position).toEqual(origin);
    });
});
