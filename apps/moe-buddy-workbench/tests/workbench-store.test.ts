import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CanvasNodeType } from "@/types/canvas";
import { useWorkbenchStore } from "../src/workbench/workbench-store";
import { makeConnection, makeImageNode, makeProject, makeTextNode } from "./fixtures";
import { WORKBENCH_LIMITS } from "../src/workbench/limits";
import { createProjectDocument, serializeProject } from "../src/workbench/project-format";

function store() {
    return useWorkbenchStore.getState();
}

function resetStore() {
    useWorkbenchStore.getState().resetProject();
    useWorkbenchStore.getState().dismissNotice(useWorkbenchStore.getState().notice?.id ?? 0);
}

describe("workbench store settlement", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        resetStore();
    });

    afterEach(() => {
        resetStore();
        vi.useRealTimers();
    });

    it("rejects adding and duplicating beyond the node budget without breaking the saved project", () => {
        for (let i = 0; i < WORKBENCH_LIMITS.maxNodes; i += 1) {
            store().addNodeAt(CanvasNodeType.Text, { x: i, y: 0 });
        }
        const before = store().nodes;
        const history = store().history;
        const selection = store().selectedNodeIds;
        store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 });
        expect(store().nodes).toBe(before);
        expect(store().history).toBe(history);
        expect(store().selectedNodeIds).toBe(selection);
        store().duplicateSelection();
        expect(store().nodes).toBe(before);
        expect(store().history).toBe(history);
        expect(store().notice?.kind).toBe("error");
        const project = createProjectDocument({ nodes: store().nodes, connections: store().connections });
        expect(project.ok).toBe(true);
        if (project.ok) expect(serializeProject(project.project).ok).toBe(true);
    });

    it("undo within the edit delay keeps the node and reverts only the rename", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        store().renameNode(node.id, "新名字");
        store().undo();

        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].title).toBe("文本");
        expect(store().history.future).toHaveLength(1);

        store().redo();
        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].title).toBe("新名字");
    });

    it("deleting during a pending rename restores the renamed node on undo and keeps redo", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        store().renameNode(node.id, "改名后删除");
        store().deleteSelection();
        expect(store().nodes).toHaveLength(0);

        store().undo();
        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].title).toBe("改名后删除");

        vi.advanceTimersByTime(2_000);
        expect(store().history.future).toHaveLength(1);
        store().redo();
        expect(store().nodes).toHaveLength(0);
    });

    it("a cleared timer cannot erase redo after undo", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        store().renameNode(node.id, "迟到的计时器");
        store().undo();
        vi.advanceTimersByTime(2_000);

        expect(store().history.future).toHaveLength(1);
        store().redo();
        expect(store().nodes[0].title).toBe("迟到的计时器");
    });

    it("commits a multi-node drag as one undo step", () => {
        const first = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        const second = store().addNodeAt(CanvasNodeType.Text, { x: 500, y: 300 })!;
        const origins = new Map(store().nodes.map((node) => [node.id, { x: node.position.x, y: node.position.y }]));

        store().beginGesture();
        store().moveNodesBy(origins, 40, 60);
        store().endGesture();

        expect(store().history.past).toHaveLength(3);
        store().undo();
        const byId = new Map(store().nodes.map((node) => [node.id, node]));
        expect(byId.get(first.id)?.position).toEqual(first.position);
        expect(byId.get(second.id)?.position).toEqual(second.position);
    });

    it("merges continuous title edits into one history step", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        store().renameNode(node.id, "A");
        store().renameNode(node.id, "AB");
        vi.advanceTimersByTime(500);
        store().renameNode(node.id, "ABC");
        vi.advanceTimersByTime(599);
        expect(store().history.past).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(store().history.past).toHaveLength(2);

        store().undo();
        expect(store().nodes[0].title).toBe("文本");
        store().undo();
        expect(store().nodes).toHaveLength(0);
    });

    it("settles pending input before a discrete add", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        store().renameNode(node.id, "先改名");
        store().addNodeAt(CanvasNodeType.Text, { x: 400, y: 400 });
        expect(store().history.past).toHaveLength(3);

        store().undo();
        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].title).toBe("先改名");
        store().undo();
        expect(store().nodes[0].title).toBe("文本");
    });

    it("keeps history bounded at 50 entries", () => {
        for (let index = 0; index < 60; index += 1) store().addNodeAt(CanvasNodeType.Text, { x: index * 10, y: index * 10 });
        expect(store().nodes).toHaveLength(60);
        expect(store().history.past).toHaveLength(50);
    });

    it("cancels pending timers when opening a project", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        store().renameNode(node.id, "不应写进新项目");

        const token = store().beginProjectLoad();
        const result = store().completeProjectText(token, JSON.stringify(makeProject({ nodes: [], connections: [] })));
        expect(result.ok).toBe(true);
        expect(store().nodes).toHaveLength(0);
        expect(store().history.past).toHaveLength(0);

        vi.advanceTimersByTime(2_000);
        expect(store().nodes).toHaveLength(0);
        expect(store().history.past).toHaveLength(0);
    });

    it("only the latest project load token may commit", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        const firstToken = store().beginProjectLoad();
        const secondToken = store().beginProjectLoad();
        const projectText = JSON.stringify(makeProject({ nodes: [], connections: [] }));

        const stale = store().completeProjectText(firstToken, projectText);
        expect(stale.ok).toBe(false);
        if (!stale.ok) expect(stale.stale).toBe(true);
        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].id).toBe(node.id);

        const current = store().completeProjectText(secondToken, projectText);
        expect(current.ok).toBe(true);
        expect(store().nodes).toHaveLength(0);
    });

    it("rejects a late media decode after the project changed", () => {
        const epoch = store().projectEpoch;
        const token = store().loadToken;
        const lateNode = makeImageNode("late-image");

        store().resetProject();
        expect(store().addMediaNodeIfCurrent(epoch, token, store().editEpoch - 1, lateNode)).toBe(false);
        expect(store().nodes).toHaveLength(0);

        expect(store().addMediaNodeIfCurrent(store().projectEpoch, store().loadToken, store().editEpoch, lateNode)).toBe(true);
        expect(store().nodes).toHaveLength(1);
    });

    it("rejects a late media decode after a real edit advanced the graph epoch", () => {
        const epoch = store().projectEpoch;
        const token = store().loadToken;
        const editEpoch = store().editEpoch;
        const lateNode = makeImageNode("late-image");

        store().addNodeAt(CanvasNodeType.Text, { x: 1, y: 1 });
        expect(store().addMediaNodeIfCurrent(epoch, token, editEpoch, lateNode)).toBe(false);
        expect(store().nodes).toHaveLength(1);
    });

    // W2a 第二轮补修回归：异步导入候选绑定实际编辑代际；过期候选不替换、不假报成功。
    it("rejects a project load whose candidate went stale through a real edit during verification", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        const token = store().beginProjectLoad();
        store().renameNode(node.id, "验证期间的真实编辑");

        const result = store().completeProjectText(token, JSON.stringify(makeProject({ nodes: [], connections: [] })));
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.stale).toBe(true);
        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0].title).toBe("验证期间的真实编辑");
        expect(store().projectName).toBe("未命名项目");
    });

    it("keeps a load candidate valid across selection and viewport changes that are not real edits", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        const token = store().beginProjectLoad();
        store().selectNodes(new Set([node.id]));
        store().setViewport({ x: 30, y: 20, k: 1.4 });

        const result = store().completeProjectText(token, JSON.stringify(makeProject({ nodes: [], connections: [] })));
        expect(result.ok).toBe(true);
        expect(store().nodes).toHaveLength(0);
    });

    it("deletes and duplicates only the captured targets even after the selection changed", () => {
        const nodeA = store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 })!;
        const nodeB = store().addNodeAt(CanvasNodeType.Text, { x: 200, y: 0 })!;

        store().selectNodes(new Set([nodeA.id]));
        store().selectNodes(new Set([nodeB.id]));
        store().deleteSelectionTargets(new Set([nodeA.id]), null);
        expect(store().nodes.map((node) => node.id)).toEqual([nodeB.id]);
        expect(store().selectedNodeIds.has(nodeB.id)).toBe(true);

        const nodeC = store().addNodeAt(CanvasNodeType.Text, { x: 400, y: 0 })!;
        store().selectNodes(new Set([nodeC.id]));
        store().duplicateSelectionTargets(new Set([nodeB.id]));
        expect(store().nodes).toHaveLength(3);
        const clone = store().nodes.find((node) => node.id !== nodeB.id && node.id !== nodeC.id)!;
        expect(clone.position.x).toBeCloseTo(nodeB.position.x + 24);
        expect(store().selectedNodeIds.has(clone.id)).toBe(true);
    });

    it("skips captured delete targets that no longer exist instead of deleting the live selection", () => {
        const nodeA = store().addNodeAt(CanvasNodeType.Text, { x: 0, y: 0 })!;
        const nodeB = store().addNodeAt(CanvasNodeType.Text, { x: 200, y: 0 })!;
        store().selectNodes(new Set([nodeA.id, nodeB.id]));
        store().deleteNode(nodeA.id);

        // 目标 A 已消失：目标删除只跳过 A，绝不改删当前选择的 B。
        store().deleteSelectionTargets(new Set([nodeA.id]), null);
        expect(store().nodes.map((node) => node.id)).toEqual([nodeB.id]);

        store().deleteSelectionTargets(new Set([nodeA.id, nodeB.id]), null);
        expect(store().nodes).toHaveLength(0);
    });

    it("drops old gesture frames after a project switch", () => {
        const node = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        const origins = new Map([[node.id, { x: node.position.x, y: node.position.y }]]);
        store().beginGesture();
        store().moveNodesBy(origins, 10, 10);

        const project = makeProject({ nodes: [makeTextNode(node.id, { position: { x: 200, y: 200 } })], connections: [] });
        const token = store().beginProjectLoad();
        expect(store().completeProjectText(token, JSON.stringify(project)).ok).toBe(true);
        store().moveNodesBy(origins, 999, 999);
        expect(store().nodes[0].position).toEqual({ x: 200, y: 200 });

        store().beginGesture();
        store().updateNodeRect(node.id, 500, 500, { x: 1, y: 1 });
        const secondToken = store().beginProjectLoad();
        expect(store().completeProjectText(secondToken, JSON.stringify(project)).ok).toBe(true);
        store().updateNodeRect(node.id, 900, 900, { x: 2, y: 2 });
        expect(store().nodes[0].width).toBe(340);
    });

    it("applies a grouped graph patch as one undo step", () => {
        const first = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        const second = store().addNodeAt(CanvasNodeType.Text, { x: 500, y: 300 })!;
        const result = store().applyGraphPatch({
            updateNodes: [
                { id: first.id, title: "第一个" },
                { id: second.id, title: "第二个" },
            ],
            addConnections: [makeConnection("conn-patch", first.id, second.id)],
            addNodes: [makeTextNode("text-patch", { position: { x: 900, y: 100 } })],
        });

        expect(result.ok).toBe(true);
        if (result.ok) expect(result.changed).toBe(4);
        expect(store().nodes.map((node) => node.title)).toEqual(["第一个", "第二个", "文本"]);
        expect(store().connections).toHaveLength(1);
        const historyLength = store().history.past.length;

        store().undo();
        expect(store().nodes.map((node) => node.title)).toEqual(["文本", "文本"]);
        expect(store().connections).toHaveLength(0);
        expect(store().history.past.length).toBe(historyLength - 1);

        store().redo();
        expect(store().nodes).toHaveLength(3);
        expect(store().connections).toHaveLength(1);
    });

    it("leaves the draft untouched when a graph patch is invalid", () => {
        const first = store().addNodeAt(CanvasNodeType.Text, { x: 100, y: 100 })!;
        const beforeNodes = store().nodes;
        const beforeHistory = store().history.past.length;

        const result = store().applyGraphPatch({ updateNodes: [{ id: first.id, position: { x: Number.NaN, y: 0 } }] });
        expect(result.ok).toBe(false);
        expect(store().nodes).toBe(beforeNodes);
        expect(store().history.past).toHaveLength(beforeHistory);
    });
});
