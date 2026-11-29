import { afterEach, describe, expect, it, vi } from "vitest";

import { useWorkbenchStore } from "../src/workbench/workbench-store";
import { makeImageNode, makeProject, makeTextNode } from "./fixtures";
import { createProjectDocument, parseProject, serializeProject } from "../src/workbench/project-format";

function reset() {
    useWorkbenchStore.getState().setToolsEditLock(false);
    useWorkbenchStore.getState().setGenerationEditLock(false);
    useWorkbenchStore.getState().resetProject();
}

describe("generation project adoption", () => {
    afterEach(() => { reset(); vi.useRealTimers(); });

    it("applies one complete adopted project as one undoable edit and preserves save round-trip", () => {
        vi.useFakeTimers();
        reset();
        useWorkbenchStore.setState({ nodes: [makeTextNode()], connections: [], projectName: "原稿" });
        const adopted = makeProject({ name: "采用结果", nodes: [makeTextNode(), makeImageNode("generated-1")], connections: [] });
        const serialized = serializeProject(adopted);
        expect(serialized.ok).toBe(true);
        if (!serialized.ok) return;

        expect(useWorkbenchStore.getState().applyGenerationProject(serialized.text)).toBe(true);
        expect(useWorkbenchStore.getState().projectName).toBe("采用结果");
        expect(useWorkbenchStore.getState().nodes.map((node) => node.id)).toEqual(["text-1", "generated-1"]);
        expect(useWorkbenchStore.getState().history.past).toHaveLength(1);
        expect(useWorkbenchStore.getState().undo()).toBeUndefined();
        expect(useWorkbenchStore.getState().nodes.map((node) => node.id)).toEqual(["text-1"]);

        const current = useWorkbenchStore.getState();
        const document = createProjectDocument({ name: current.projectName, viewport: current.viewport, backgroundMode: current.backgroundMode, nodes: current.nodes, connections: current.connections });
        expect(document.ok).toBe(true);
        if (document.ok) {
            const roundTrip = serializeProject(document.project);
            expect(roundTrip.ok).toBe(true);
            if (roundTrip.ok) expect(parseProject(roundTrip.text).ok).toBe(true);
        }
    });

    it("freezes graph and project replacement until explicit recovery releases the lock", () => {
        reset();
        const initial = makeTextNode();
        useWorkbenchStore.setState({ nodes: [initial], connections: [] });
        useWorkbenchStore.getState().setGenerationEditLock(true);
        expect(useWorkbenchStore.getState().addNodeAt("text", { x: 20, y: 20 })).toBeNull();
        expect(useWorkbenchStore.getState().renameNode(initial.id, "locked")).toBe(false);
        expect(useWorkbenchStore.getState().undo()).toBeUndefined();
        expect(useWorkbenchStore.getState().resetProject()).toBeUndefined();
        expect(useWorkbenchStore.getState().nodes).toHaveLength(1);
        useWorkbenchStore.getState().setGenerationEditLock(false);
        expect(useWorkbenchStore.getState().renameNode(initial.id, "unlocked")).toBe(true);
        expect(useWorkbenchStore.getState().nodes[0].title).toBe("unlocked");
    });

    it("rejects invalid adopted project text without changing the draft", () => {
        reset();
        useWorkbenchStore.setState({ nodes: [makeTextNode()], connections: [] });
        const before = useWorkbenchStore.getState().nodes;
        expect(useWorkbenchStore.getState().applyGenerationProject("{}" )).toBe(false);
        expect(useWorkbenchStore.getState().nodes).toBe(before);
    });

    it("keeps tool and generation freezes independent and rejects direct adoption", () => {
        reset();
        const node = makeTextNode();
        useWorkbenchStore.setState({ nodes: [node], connections: [] });
        const project = serializeProject(makeProject({ nodes: [makeImageNode("generated-1")], connections: [] }));
        expect(project.ok).toBe(true);
        if (!project.ok) return;
        const token = useWorkbenchStore.getState().beginProjectLoad();
        useWorkbenchStore.getState().setGenerationEditLock(true);
        useWorkbenchStore.getState().setToolsEditLock(true);
        useWorkbenchStore.getState().setGenerationEditLock(false);
        expect(useWorkbenchStore.getState().renameNode(node.id, "blocked")).toBe(false);
        expect(useWorkbenchStore.getState().applyGenerationProject(project.text)).toBe(false);
        expect(useWorkbenchStore.getState().completeProjectText(token, project.text).ok).toBe(false);
        useWorkbenchStore.getState().setGenerationEditLock(true);
        useWorkbenchStore.getState().setToolsEditLock(false);
        expect(useWorkbenchStore.getState().renameNode(node.id, "still blocked")).toBe(false);
        useWorkbenchStore.getState().setGenerationEditLock(false);
        expect(useWorkbenchStore.getState().renameNode(node.id, "allowed")).toBe(true);
    });
});
