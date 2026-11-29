import { describe, expect, it } from "vitest";

import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { buildMediaNode, duplicateNodes, withoutNodes } from "../src/workbench/node-actions";
import { createCanvasNode } from "@/lib/canvas/canvas-node-factory";

describe("buildMediaNode", () => {
    it("centers the node on the drop position and fits into 640px", () => {
        const node = buildMediaNode("image", { url: "data:image/png;base64,x", width: 2000, height: 1000, bytes: 12, mimeType: "image/png" }, { x: 500, y: 400 }, "cat.png");
        expect(node.type).toBe(CanvasNodeType.Image);
        expect(node.title).toBe("cat.png");
        expect(node.width).toBeLessThanOrEqual(640);
        expect(node.height).toBeLessThanOrEqual(640);
        expect(node.width / node.height).toBeCloseTo(2, 5);
        expect(node.position.x).toBeCloseTo(500 - node.width / 2, 5);
        expect(node.position.y).toBeCloseTo(400 - node.height / 2, 5);
        expect(node.metadata?.content).toBe("data:image/png;base64,x");
        expect(node.metadata?.status).toBe("success");
        expect(node.metadata?.naturalWidth).toBe(2000);
        expect(node.metadata?.bytes).toBe(12);
    });

    it("maps video kind to the video node type with mp4 fallback mime", () => {
        const node = buildMediaNode("video", { url: "data:video/mp4;base64,x", width: 1280, height: 720, bytes: 9, mimeType: "" }, { x: 0, y: 0 });
        expect(node.type).toBe(CanvasNodeType.Video);
        expect(node.metadata?.mimeType).toBe("video/mp4");
    });
});

describe("withoutNodes", () => {
    it("drops attached connections together with the node", () => {
        const nodes: CanvasNodeData[] = [makeNode("a"), makeNode("b"), makeNode("c")];
        const connections: CanvasConnection[] = [
            { id: "c1", fromNodeId: "a", toNodeId: "b" },
            { id: "c2", fromNodeId: "b", toNodeId: "c" },
        ];
        const next = withoutNodes(nodes, connections, new Set(["b"]));
        expect(next.nodes.map((node) => node.id)).toEqual(["a", "c"]);
        expect(next.connections).toEqual([]);
    });
});

describe("duplicateNodes", () => {
    it("clones only selected nodes with new ids and an offset", () => {
        const nodes: CanvasNodeData[] = [makeNode("a"), makeNode("b")];
        const clones = duplicateNodes(nodes, new Set(["b"]), 24);
        expect(clones.length).toBe(1);
        expect(clones[0].id).not.toBe("b");
        expect(clones[0].position).toEqual({ x: 24, y: 24 });
        expect(clones[0].metadata).not.toBe(nodes[1].metadata);
    });
});

describe("createCanvasNode (upstream factory)", () => {
    it("uses built-in spec defaults and centers on the given position", () => {
        const node = createCanvasNode(CanvasNodeType.Text, { x: 100, y: 100 });
        expect(node.width).toBe(340);
        expect(node.height).toBe(240);
        expect(node.title).toBe("文本");
        expect(node.position).toEqual({ x: 100 - 170, y: 100 - 120 });
        expect(node.metadata?.fontSize).toBe(14);
    });

    it("merges caller metadata over the spec", () => {
        const node = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { content: "data:image/png;base64,x" });
        expect(node.metadata?.content).toBe("data:image/png;base64,x");
        expect(node.metadata?.status).toBe("idle");
    });
});

function makeNode(id: string): CanvasNodeData {
    return { id, type: CanvasNodeType.Text, title: id, position: { x: 0, y: 0 }, width: 100, height: 80, metadata: { content: "" } };
}
