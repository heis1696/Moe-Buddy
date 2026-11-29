import { describe, expect, it } from "vitest";

import type { CanvasNodeData } from "@/types/canvas";
import { CanvasNodeType } from "@/types/canvas";
import { normalizeConnection } from "@/lib/canvas/canvas-node-geometry";
import { canvasThemes } from "@/lib/canvas-theme";

function makeNode(id: string, type: CanvasNodeType): CanvasNodeData {
    return { id, type, title: id, position: { x: 0, y: 0 }, width: 100, height: 80 };
}

describe("normalizeConnection (upstream geometry)", () => {
    it("rejects self and group targets", () => {
        const nodes = [makeNode("a", CanvasNodeType.Text), makeNode("g", CanvasNodeType.Group)];
        expect(normalizeConnection("a", "a", nodes, "source")).toBeNull();
        expect(normalizeConnection("a", "g", nodes, "source")).toBeNull();
    });

    it("keeps source-to-target direction for regular nodes", () => {
        const nodes = [makeNode("a", CanvasNodeType.Text), makeNode("b", CanvasNodeType.Image)];
        expect(normalizeConnection("a", "b", nodes, "source")).toEqual({ fromNodeId: "a", toNodeId: "b" });
        expect(normalizeConnection("b", "a", nodes, "source")).toEqual({ fromNodeId: "b", toNodeId: "a" });
    });
});

describe("canvas themes", () => {
    it("light and dark expose the same token keys, including the selection accent", () => {
        const lightKeys = Object.keys(canvasThemes.light).sort();
        const darkKeys = Object.keys(canvasThemes.dark).sort();
        expect(lightKeys).toEqual(darkKeys);
        expect(canvasThemes.light.canvas.selection).toBeTruthy();
        expect(canvasThemes.dark.canvas.selection).toBeTruthy();
    });
});
