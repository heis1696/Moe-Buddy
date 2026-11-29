// 审码判官第三轮补修回归：inspector 输入缓冲以节点身份绑定、规则参数受控草稿。
// 用 jsdom 渲染真实 InspectorPanel，经真实 store 与 DesktopBridgeController 门联动，
// 驱动"等待握手期间输入/切换目标"的真实组件交错；只验行为，不替身组件。
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CanvasNodeType } from "@/types/canvas";
import { InspectorPanel } from "../src/workbench/inspector";
import { DesktopBridgeController, type DesktopDelegate } from "../src/workbench/desktop-bridge";
import { DESKTOP_CHANNEL, type DesktopOutgoingMessage, type DesktopProjectState } from "../src/workbench/desktop-protocol";
import { setWorkbenchEditGate, useWorkbenchStore } from "../src/workbench/workbench-store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = "sess-inspector";

function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeState(overrides: Partial<DesktopProjectState> = {}): DesktopProjectState {
    return { revision: 1, dirty: false, exitBlocked: false, busy: false, ...overrides };
}

function store() {
    return useWorkbenchStore.getState();
}

type Harness = {
    controller: DesktopBridgeController;
    requests: () => Array<Extract<DesktopOutgoingMessage, { type: "request" }>>;
    replyOk: (state: DesktopProjectState) => Promise<void>;
};

// 每个用例从相同起点出发：已连接、两个空文本节点与一个规则节点均已入图、租约已退回未持有。
async function makeHarness(): Promise<Harness> {
    const sent: DesktopOutgoingMessage[] = [];
    const delegate: DesktopDelegate = {
        notify: () => {},
        serializeForSave: () => ({ ok: true, text: "{}" }),
        resetLocalProject: () => {},
    };
    const controller = new DesktopBridgeController({
        transport: { post: (message) => sent.push(message) },
        delegate,
        scheduler: { delay: () => () => {} },
    });
    setWorkbenchEditGate(controller.gate);
    controller.start();
    const requests = () => sent.filter((message): message is Extract<DesktopOutgoingMessage, { type: "request" }> => message.type === "request");
    const grant = async (state: DesktopProjectState) => {
        const request = requests().at(-1)!;
        controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "reply", session: SESSION, id: request.id, result: { ok: true, reply: { state, receipt: null } } });
        await act(async () => {
            await flush();
        });
    };
    controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "init", session: SESSION, state: makeState(), theme: null, recoveryRequired: false });
    // 无租约时两个文本节点共用一次握手排队；确认后持租约再直接添加规则节点。
    act(() => {
        store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 });
        store().addNodeAt(CanvasNodeType.Text, { x: 200, y: 0 });
    });
    await grant(makeState({ revision: 2, dirty: true }));
    act(() => {
        store().addRuleNodeAt({ x: 400, y: 0 });
    });
    // written 保存把租约退回未持有：后续输入会真实等待握手。
    await act(async () => {
        void controller.runSave();
        await flush();
        const save = requests().at(-1)!;
        const expectedRevision = (save.command as { expectedRevision: number }).expectedRevision;
        controller.handleMessage({
            channel: DESKTOP_CHANNEL,
            type: "reply",
            session: SESSION,
            id: save.id,
            result: { ok: true, reply: { state: makeState({ revision: expectedRevision + 1 }), receipt: { status: "written", expectedRevision, committedRevision: expectedRevision + 1, fileName: "inspector.json" } } },
        });
        await flush();
    });
    expect(controller.getStatus().leaseGranted).toBe(false);
    expect(controller.getStatus().lockedForRecovery).toBe(false);
    return { controller, requests, replyOk: grant };
}

describe("inspector input buffers (review round 3)", () => {
    let harness: Harness;

    beforeEach(async () => {
        store().resetProject();
        store().dismissNotice(store().notice?.id ?? 0);
        harness = await makeHarness();
    });

    afterEach(() => {
        harness.controller.dispose();
        setWorkbenchEditGate(null);
        cleanup();
    });

    it("Escape cancels a number draft without blurring it into a real edit", async () => {
        const ruleNode = store().nodes.find(node => node.type === "rule:character-action")!;
        const view = render(<InspectorPanel />);
        act(() => store().selectNodes(new Set([ruleNode.id])));
        const input = view.getByLabelText("偏移 X") as HTMLInputElement;
        const requests = harness.requests().length;
        act(() => input.focus());
        fireEvent.change(input, { target: { value: "42" } });
        fireEvent.keyDown(input, { key: "Escape" });
        await act(flush);
        expect(input.value).toBe("0");
        expect(harness.requests()).toHaveLength(requests);
        expect(store().nodes.find(node => node.id === ruleNode.id)!.metadata!.rule!.anchor.offsetX).toBe(0);
    });

    it("does not carry the text draft across same-valued targets while waiting for the lease", async () => {
        const [nodeA, nodeB] = store().nodes;
        const view = render(<InspectorPanel />);

        act(() => {
            store().selectNodes(new Set([nodeA.id]));
        });
        const textarea = view.getByLabelText("内容") as HTMLTextAreaElement;
        expect(textarea.value).toBe("");

        // A 等握手期间输入 alpha；随后切到同为空文本的 B。
        await act(async () => {
            fireEvent.change(textarea, { target: { value: "alpha" } });
        });
        expect(harness.controller.getStatus().handshakePending).toBe(true);
        act(() => {
            store().selectNodes(new Set([nodeB.id]));
        });
        const textareaB = view.getByLabelText("内容") as HTMLTextAreaElement;
        // 切目标后输入缓冲必须按节点身份重置，不得显示 A 的草稿。
        expect(textareaB.value).toBe("");
        await act(async () => {
            fireEvent.change(textareaB, { target: { value: "B" } });
        });

        await harness.replyOk(makeState({ revision: 6, dirty: true }));
        expect(store().nodes.find((node) => node.id === nodeA.id)?.metadata?.content).toBe("alpha");
        expect(store().nodes.find((node) => node.id === nodeB.id)?.metadata?.content).toBe("B");
    });

    it("does not carry the title draft across same-valued targets while waiting for the lease", async () => {
        const [nodeA, nodeB] = store().nodes;
        const view = render(<InspectorPanel />);

        act(() => {
            store().selectNodes(new Set([nodeA.id]));
        });
        const titleA = view.getByLabelText("节点标题") as HTMLInputElement;
        await act(async () => {
            fireEvent.change(titleA, { target: { value: "A 的标题" } });
        });
        expect(harness.controller.getStatus().handshakePending).toBe(true);

        act(() => {
            store().selectNodes(new Set([nodeB.id]));
        });
        const titleB = view.getByLabelText("节点标题") as HTMLInputElement;
        expect(titleB.value).toBe(nodeB.title);
        await act(async () => {
            fireEvent.change(titleB, { target: { value: "B 的标题" } });
        });

        await harness.replyOk(makeState({ revision: 6, dirty: true }));
        expect(store().nodes.find((node) => node.id === nodeA.id)?.title).toBe("A 的标题");
        expect(store().nodes.find((node) => node.id === nodeB.id)?.title).toBe("B 的标题");
    });

    it("keeps prior pending rule fields when a second parameter is edited during the handshake", async () => {
        const ruleNode = store().nodes.find((node) => node.type === "rule:character-action")!;
        const view = render(<InspectorPanel />);
        act(() => {
            store().selectNodes(new Set([ruleNode.id]));
        });

        const offsetX = view.getByLabelText("偏移 X") as HTMLInputElement;
        await act(async () => {
            fireEvent.change(offsetX, { target: { value: "11" } });
            fireEvent.blur(offsetX);
        });
        expect(harness.controller.getStatus().handshakePending).toBe(true);

        // 同一节点继续改 offsetY：草稿必须包含待决的 offsetX=11。
        const offsetY = view.getByLabelText("偏移 Y") as HTMLInputElement;
        await act(async () => {
            fireEvent.change(offsetY, { target: { value: "22" } });
            fireEvent.blur(offsetY);
        });

        await harness.replyOk(makeState({ revision: 6, dirty: true }));
        const rule = store().nodes.find((node) => node.id === ruleNode.id)!.metadata!.rule!;
        expect(rule.anchor.offsetX).toBe(11);
        expect(rule.anchor.offsetY).toBe(22);
    });

    it("does not carry an uncommitted number draft across rule targets", async () => {
        const ruleNode = store().nodes.find((node) => node.type === "rule:character-action")!;
        const otherNode = store().nodes[0];
        const view = render(<InspectorPanel />);

        act(() => {
            store().selectNodes(new Set([ruleNode.id]));
        });
        const offsetX = view.getByLabelText("偏移 X") as HTMLInputElement;
        await act(async () => {
            fireEvent.change(offsetX, { target: { value: "11" } });
        });

        act(() => {
            store().selectNodes(new Set([otherNode.id]));
        });
        // 切到文本节点后再切回规则节点：缓冲按节点身份重建，未提交草稿不得跨目标残留。
        act(() => {
            store().selectNodes(new Set([ruleNode.id]));
        });
        const offsetXAgain = view.getByLabelText("偏移 X") as HTMLInputElement;
        expect(offsetXAgain.value).toBe("0");
    });

    it("echoes the committed rule back when a candidate is rejected", async () => {
        const ruleNode = store().nodes.find((node) => node.type === "rule:character-action")!;
        const view = render(<InspectorPanel />);
        act(() => {
            store().selectNodes(new Set([ruleNode.id]));
        });

        // 宿主转 busy：门拒绝一切编辑候选。
        harness.controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 6, dirty: true, busy: true }) });
        const offsetX = view.getByLabelText("偏移 X") as HTMLInputElement;
        await act(async () => {
            fireEvent.change(offsetX, { target: { value: "11" } });
            fireEvent.blur(offsetX);
        });

        // 拒绝后输入框回显模型值，store 不变。
        expect(offsetX.value).toBe("0");
        expect(store().nodes.find((node) => node.id === ruleNode.id)!.metadata!.rule!.anchor.offsetX).toBe(0);

        harness.controller.handleMessage({ channel: DESKTOP_CHANNEL, type: "state", session: SESSION, state: makeState({ revision: 7, dirty: true }) });
    });
});
