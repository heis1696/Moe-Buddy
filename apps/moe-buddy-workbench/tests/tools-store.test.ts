// W2c 工具围栏 store 回归：冻结按所有者记账互不相认、围栏拦下全部图写入与项目命令、
// 交付安装只记一次整组历史、丢弃收口绕过冻结、服务前结算连续输入与手势。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    setWorkbenchEditGate,
    useWorkbenchStore,
    type WorkbenchEditGate,
} from "../src/workbench/workbench-store";
import { makeImageNode, makeProject, makeTextNode } from "./fixtures";
import { createProjectDocument, parseProject, serializeProject } from "../src/workbench/project-format";

function store() {
    return useWorkbenchStore.getState();
}

function reset() {
    store().setToolsEditLock(false);
    store().setGenerationEditLock(false);
    store().releaseToolsFreeze("tools-controller");
    store().releaseToolsFreeze("test-owner");
    setWorkbenchEditGate(null);
    store().resetProject();
}

function serialize(nodes = store().nodes): string {
    const state = useWorkbenchStore.getState();
    const document = createProjectDocument({ name: state.projectName, viewport: state.viewport, backgroundMode: state.backgroundMode, nodes: nodes ?? state.nodes, connections: state.connections });
    expect(document.ok).toBe(true);
    if (!document.ok) throw new Error("unserializable");
    const serialized = serializeProject(document.project);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) throw new Error("unserializable");
    return serialized.text;
}

const noopGate: WorkbenchEditGate = {
    admit: () => "allow",
    cancelGestureIntents: () => {},
    resetCaptured: () => {},
    dropPending: () => {},
};

describe("tools freeze ownership", () => {
    beforeEach(() => reset());
    afterEach(() => reset());

    it("only the owning token can release its freeze", () => {
        expect(store().acquireToolsFreeze("tools-controller")).toBe(true);
        expect(store().acquireToolsFreeze("tools-controller")).toBe(false);
        expect(store().acquireToolsFreeze("test-owner")).toBe(true);
        expect(store().toolsEditLocked).toBe(true);
        expect(store().releaseToolsFreeze("tools-controller")).toBe(true);
        // 另一所有者仍在：冻结不解除，且不能替他解锁。
        expect(store().toolsEditLocked).toBe(true);
        expect(store().releaseToolsFreeze("tools-controller")).toBe(false);
        expect(store().releaseToolsFreeze("test-owner")).toBe(true);
        expect(store().toolsEditLocked).toBe(false);
    });

    it("keeps the legacy single switch independent from service freezes", () => {
        store().setToolsEditLock(true);
        expect(store().acquireToolsFreeze("tools-controller")).toBe(true);
        store().setToolsEditLock(false);
        expect(store().toolsEditLocked).toBe(true);
        expect(store().releaseToolsFreeze("tools-controller")).toBe(true);
        expect(store().toolsEditLocked).toBe(false);
    });
});

describe("fence coverage over graph and project commands", () => {
    beforeEach(() => {
        reset();
        setWorkbenchEditGate(noopGate);
    });
    afterEach(() => reset());

    it("blocks graph writes, undo/redo, imports and adoption while frozen", () => {
        const node = makeTextNode();
        useWorkbenchStore.setState({ nodes: [node], connections: [] });
        expect(store().acquireToolsFreeze("tools-controller")).toBe(true);

        expect(store().addNodeAt("text", { x: 10, y: 10 })).toBeNull();
        expect(store().renameNode(node.id, "blocked")).toBe(false);
        expect(store().updateNodeContent(node.id, "blocked")).toBe(false);
        expect(store().deleteNode(node.id)).toBeUndefined();
        expect(store().undo()).toBeUndefined();
        expect(store().redo()).toBeUndefined();
        expect(store().applyGraphPatch({ updateNodes: [{ id: node.id, title: "patched" }] }).ok).toBe(false);

        const importProject = serializeProject(makeProject({ nodes: [makeImageNode("imported-1")], connections: [] }));
        expect(importProject.ok).toBe(true);
        if (!importProject.ok) return;
        const token = store().beginProjectLoad();
        expect(store().completeProjectText(token, importProject.text).ok).toBe(false);
        expect(store().applyGenerationProject(importProject.text)).toBe(false);
        store().resetProject();
        expect(store().nodes).toHaveLength(1);
    });

    it("discardLocalProject clears the canvas despite the freeze", () => {
        useWorkbenchStore.setState({ nodes: [makeTextNode()], connections: [] });
        store().acquireToolsFreeze("tools-controller");
        const epochsBefore = { projectEpoch: store().projectEpoch, editEpoch: store().editEpoch };
        store().discardLocalProject();
        expect(store().nodes).toHaveLength(0);
        expect(store().history.past).toHaveLength(0);
        expect(store().projectEpoch).toBe(epochsBefore.projectEpoch + 1);
        expect(store().editEpoch).toBe(epochsBefore.editEpoch + 1);
    });
});

describe("settlePendingInput before serialization", () => {
    beforeEach(() => { reset(); setWorkbenchEditGate(noopGate); });
    afterEach(() => { reset(); vi.useRealTimers(); });

    it("flushes the continuous-input debounce into history synchronously", () => {
        vi.useFakeTimers();
        const node = makeTextNode();
        useWorkbenchStore.setState({ nodes: [node], connections: [] });
        expect(store().updateNodeContent(node.id, "输入中")).toBe(true);
        expect(store().history.past).toHaveLength(0);
        store().settlePendingInput();
        expect(store().history.past).toHaveLength(1);
        // 冻结后结算不再产生新历史，序列化即可拿到完整实际图。
        store().acquireToolsFreeze("tools-controller");
        store().settlePendingInput();
        expect(store().history.past).toHaveLength(1);
    });

    it("flushes an in-flight gesture baseline synchronously", () => {
        const node = makeTextNode();
        useWorkbenchStore.setState({ nodes: [node], connections: [] });
        store().beginGesture();
        store().moveNodesBy(new Map([[node.id, { x: 0, y: 0 }]]), 30, 40);
        expect(store().history.past).toHaveLength(0);
        store().settlePendingInput();
        expect(store().history.past).toHaveLength(1);
        store().endGesture();
    });
});

describe("applyToolsDelivery", () => {
    beforeEach(() => { reset(); setWorkbenchEditGate(noopGate); });
    afterEach(() => reset());

    it("restores the undo baseline when a fresh empty page matches a deletion result", () => {
        const before = serialize([makeTextNode("deleted")]);
        const after = serialize([]);
        const parsed = parseProject(after);
        if (!parsed.ok) throw new Error("bad fixture");
        useWorkbenchStore.setState({ nodes: [], connections: [], projectName: parsed.project.name,
            viewport: parsed.project.viewport, backgroundMode: parsed.project.backgroundMode });
        store().acquireToolsFreeze("tools-controller");
        expect(store().applyToolsDelivery(before, after)).toBe(true);
        expect(store().history.past).toHaveLength(1);
        store().releaseToolsFreeze("tools-controller");
        store().undo();
        expect(store().nodes[0]?.id).toBe("deleted");
    });

    it("does not add a second undo step when an unacknowledged install is recovered", () => {
        const before = serialize([makeTextNode("existing")]);
        const after = serialize([makeTextNode("existing"), makeTextNode("added")]);
        store().acquireToolsFreeze("tools-controller");
        const installation = { requestId: "r", batchId: "b", documentRevision: 2, session: "frame" };
        expect(store().applyToolsDelivery(before, after, installation)).toBe(true);
        const epoch = store().editEpoch;
        expect(store().applyToolsDelivery(before, after, installation)).toBe(true);
        expect(store().history.past).toHaveLength(1);
        expect(store().editEpoch).toBe(epoch);
    });

    it("refuses to install outside the tools fence", () => {
        const before = serializeProject(makeProject({ nodes: [makeTextNode("before-1")], connections: [] }));
        const after = serializeProject(makeProject({ nodes: [makeTextNode("before-1"), makeTextNode("after-1")], connections: [] }));
        expect(before.ok && after.ok).toBe(true);
        if (!before.ok || !after.ok) return;
        expect(store().applyToolsDelivery(before.text, after.text)).toBe(false);
        expect(store().nodes).toHaveLength(0);
    });

    it("installs one grouped undo whose baseline is the trusted pre-image", () => {
        useWorkbenchStore.setState({ nodes: [makeTextNode("existing-1")], connections: [] });
        store().settlePendingInput();
        expect(store().history.past).toHaveLength(0);
        store().acquireToolsFreeze("tools-controller");

        const before = parseProject(serialize([makeTextNode("existing-1")]));
        const beforeText = serialize([makeTextNode("existing-1")]);
        expect(before.ok).toBe(true);
        const after = makeProject({ name: "助手修改后", nodes: [makeTextNode("existing-1"), makeImageNode("added-1")], connections: [] });
        const afterText = serializeProject(after);
        expect(afterText.ok).toBe(true);
        if (!afterText.ok) return;

        expect(store().applyToolsDelivery(beforeText, afterText.text)).toBe(true);
        expect(store().nodes.map((node) => node.id)).toEqual(["existing-1", "added-1"]);
        expect(store().projectName).toBe("助手修改后");
        // 只记一次历史：确认收口释放围栏后，撤销一步回到受信前图。
        expect(store().history.past).toHaveLength(1);
        store().releaseToolsFreeze("tools-controller");
        store().undo();
        expect(store().nodes.map((node) => node.id)).toEqual(["existing-1"]);
    });

    it("rejects malformed payloads and refuses while the generation freeze holds", () => {
        store().acquireToolsFreeze("tools-controller");
        expect(store().applyToolsDelivery("not-json", "{}")).toBe(false);
        store().releaseToolsFreeze("tools-controller");
        store().acquireToolsFreeze("tools-controller");
        store().setGenerationEditLock(true);
        const project = serializeProject(makeProject({ nodes: [makeTextNode()], connections: [] }));
        expect(project.ok).toBe(true);
        if (!project.ok) return;
        expect(store().applyToolsDelivery(project.text, project.text)).toBe(false);
    });
});
