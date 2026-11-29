import { describe, expect, it } from "vitest";

import { CanvasNodeType } from "@/types/canvas";
import { WORKBENCH_LIMITS } from "../src/workbench/limits";
import { applyWorkbenchGraphPatch, readWorkbenchGraph, validateWorkbenchGraph, workbenchGraphApi, type WorkbenchGraph } from "../src/workbench/graph-api";
import { makeConnection, makeImageNode, makeProject, makeRuleNode, makeTextNode } from "./fixtures";

function sampleGraph(): WorkbenchGraph {
    const project = makeProject();
    return { nodes: project.nodes, connections: project.connections, viewport: project.viewport, backgroundMode: project.backgroundMode };
}

describe("graph API", () => {
    it("reads summaries without exposing media data URLs", () => {
        const graph = sampleGraph();
        const read = readWorkbenchGraph(graph);
        expect(read.issues).toEqual([]);
        expect(read.counts).toEqual({ nodes: 4, connections: 2, media: 2, rules: 1 });
        expect(read.viewport).toEqual(graph.viewport);
        expect(read.backgroundMode).toBe("dots");

        const image = read.nodes.find((node) => node.id === "image-1");
        expect(image?.media).toMatchObject({ kind: "image", mimeType: "image/png", width: 120, height: 80 });
        const serialized = JSON.stringify(read);
        expect(serialized).not.toContain("data:image");
        expect(serialized).not.toContain("base64");
        expect(serialized).not.toContain("https://");
    });

    it("bounds text reads and can omit text", () => {
        const long = makeTextNode("text-1", { metadata: { content: "x".repeat(5_000), status: "idle", fontSize: 14 } });
        const graph: WorkbenchGraph = { nodes: [long], connections: [] };
        const bounded = readWorkbenchGraph(graph, { maxTextLength: 10 });
        expect(bounded.nodes[0].textLength).toBe(5_000);
        expect(bounded.nodes[0].text).toBe(`${"x".repeat(10)}…`);
        expect(bounded.nodes[0].textTruncated).toBe(true);
        expect(readWorkbenchGraph(graph, { includeText: false }).nodes[0].text).toBeUndefined();
    });

    it("returns rule config and graph issues without throwing", () => {
        const graph: WorkbenchGraph = { nodes: [makeRuleNode(), makeTextNode("text-1")], connections: [makeConnection("conn-1", "text-1", "missing")] };
        const read = readWorkbenchGraph(graph);
        expect(read.nodes[0].rule).toBeDefined();
        expect(read.issues.some((issue) => issue.code === "missing-reference")).toBe(true);
        expect(validateWorkbenchGraph(graph).length).toBeGreaterThan(0);
    });

    it("applies node updates, adds and connection removal atomically", () => {
        const project = makeProject();
        const graph: WorkbenchGraph = { nodes: [makeTextNode("a"), makeTextNode("b")], connections: [makeConnection("conn-1", "a", "b")] };
        const result = applyWorkbenchGraphPatch(graph, {
            updateNodes: [{ id: "a", title: "甲", position: { x: 12, y: 34 } }],
            addNodes: [makeRuleNode("rule-new")],
            removeConnectionIds: ["conn-1"],
            addConnections: [makeConnection("conn-2", "b", "rule-new")],
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.changed).toBe(4);
        expect(result.graph.nodes.find((node) => node.id === "a")).toMatchObject({ title: "甲", position: { x: 12, y: 34 } });
        expect(result.graph.connections).toEqual([{ id: "conn-2", fromNodeId: "b", toNodeId: "rule-new" }]);
        expect(graph.nodes.find((node) => node.id === "a")?.title).toBe("文本");
        expect(graph.connections).toHaveLength(1);
        expect(project.nodes).toHaveLength(4);
    });

    it("removing a node prunes attached connections", () => {
        const graph: WorkbenchGraph = { nodes: [makeTextNode("a"), makeTextNode("b")], connections: [makeConnection("conn-1", "a", "b")] };
        const result = applyWorkbenchGraphPatch(graph, { removeNodeIds: ["b"] });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.graph.nodes.map((node) => node.id)).toEqual(["a"]);
        expect(result.graph.connections).toEqual([]);
        expect(result.changed).toBe(2);
    });

    it("rejects dangling, duplicate, self and non-finite patches without changing the draft", () => {
        const graph: WorkbenchGraph = { nodes: [makeTextNode("a")], connections: [] };
        const snapshot = JSON.stringify(graph);

        expect(applyWorkbenchGraphPatch(graph, { addConnections: [makeConnection("conn-x", "a", "missing")] }).ok).toBe(false);
        expect(applyWorkbenchGraphPatch(graph, { addNodes: [makeTextNode("a")] }).ok).toBe(false);
        expect(applyWorkbenchGraphPatch(graph, { addConnections: [makeConnection("conn-self", "a", "a")] }).ok).toBe(false);
        expect(applyWorkbenchGraphPatch(graph, { updateNodes: [{ id: "a", position: { x: Number.POSITIVE_INFINITY, y: 0 } }] }).ok).toBe(false);
        expect(applyWorkbenchGraphPatch(graph, { updateNodes: [{ id: "missing", title: "x" }] }).ok).toBe(false);
        expect(applyWorkbenchGraphPatch(graph, { removeNodeIds: ["missing"] }).ok).toBe(false);
        expect(applyWorkbenchGraphPatch(graph, { unknown: [] } as never).ok).toBe(false);
        expect(JSON.stringify(graph)).toBe(snapshot);
    });

    it("rejects add operations beyond node and connection capacity", () => {
        const nodes = Array.from({ length: WORKBENCH_LIMITS.maxNodes }, (_, index) => makeTextNode(`text-${index}`));
        const addOne = applyWorkbenchGraphPatch({ nodes, connections: [] }, { addNodes: [makeTextNode("overflow")] });
        expect(addOne.ok).toBe(false);

        const connections = [];
        for (let index = 0; index < WORKBENCH_LIMITS.maxConnections; index += 1) {
            const from = index % nodes.length;
            const to = (index * 7 + 1) % nodes.length;
            if (from === to) continue;
            connections.push(makeConnection(`conn-${connections.length}`, `text-${from}`, `text-${to}`));
        }
        expect(connections.length).toBeLessThanOrEqual(WORKBENCH_LIMITS.maxConnections);
        const graph: WorkbenchGraph = { nodes: [makeTextNode("a"), makeTextNode("b")], connections: [] };
        const tooMany = applyWorkbenchGraphPatch(graph, {
            addConnections: Array.from({ length: WORKBENCH_LIMITS.maxConnections + 1 }, (_, index) => makeConnection(`c-${index}`, "a", "b")),
        });
        expect(tooMany.ok).toBe(false);
    });

    it("updates rule metadata and exposes the reusable API surface", () => {
        const graph: WorkbenchGraph = { nodes: [makeRuleNode()], connections: [] };
        const rule = { ...(graph.nodes[0].metadata?.rule as object) } as Record<string, unknown>;
        rule.padding = { top: 12, right: 12, bottom: 12, left: 12 };
        const result = applyWorkbenchGraphPatch(graph, { updateNodes: [{ id: graph.nodes[0].id, metadata: { rule } }] });
        expect(result.ok).toBe(true);
        if (result.ok) expect((result.graph.nodes[0].metadata?.rule as Record<string, unknown>).padding).toEqual({ top: 12, right: 12, bottom: 12, left: 12 });

        expect(workbenchGraphApi.read).toBe(readWorkbenchGraph);
        expect(workbenchGraphApi.validate).toBe(validateWorkbenchGraph);
        expect(workbenchGraphApi.apply).toBe(applyWorkbenchGraphPatch);
        expect(readWorkbenchGraph({ nodes: [makeImageNode()], connections: [] }).nodes[0].type).toBe(CanvasNodeType.Image);
    });
});
