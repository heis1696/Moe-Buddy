import { describe, expect, it } from "vitest";

import {
    RULE_NODE_SIZE,
    RULE_NODE_TITLE,
    RULE_NODE_TYPE,
    createCharacterActionRuleNode,
    createDefaultCharacterActionRule,
    isRuleNode,
    normalizeCharacterActionRule,
    ruleAnchorLabel,
    ruleBackgroundLabel,
    validateCharacterActionRule,
} from "../src/workbench/rule-node";

describe("character action rule node", () => {
    it("creates a centered rule node with a complete default config", () => {
        const node = createCharacterActionRuleNode({ x: 500, y: 400 });
        expect(node.type).toBe(RULE_NODE_TYPE);
        expect(node.title).toBe(RULE_NODE_TITLE);
        expect(node.width).toBe(RULE_NODE_SIZE.width);
        expect(node.height).toBe(RULE_NODE_SIZE.height);
        expect(node.position).toEqual({ x: 500 - RULE_NODE_SIZE.width / 2, y: 400 - RULE_NODE_SIZE.height / 2 });
        expect(node.metadata?.status).toBe("idle");
        expect(validateCharacterActionRule(node.metadata?.rule)).toEqual([]);
        expect(isRuleNode(node)).toBe(true);
    });

    it("clamps editing input into valid ranges without throwing", () => {
        const normalized = normalizeCharacterActionRule({
            anchor: { mode: "center", offsetX: 999999, offsetY: -999999, tolerancePx: -5 },
            background: { mode: "solid", color: "red", tolerance: 999 },
            grid: { enabled: false, columns: 0, rows: 100, phaseX: 9, phaseY: -9 },
            padding: { top: -1, right: 99999, bottom: 12, left: 4 },
            qc: { anchor: false, background: true, grid: false, size: true, minWidth: 5000, minHeight: 0, maxWidth: 10, maxHeight: 999999 },
        });
        expect(normalized.anchor).toEqual({ mode: "center", offsetX: 100000, offsetY: -100000, tolerancePx: 0 });
        expect(normalized.background).toEqual({ mode: "solid", color: "#f4f2ed", tolerance: 255 });
        expect(normalized.grid).toEqual({ enabled: false, columns: 1, rows: 64, phaseX: 1, phaseY: -1 });
        expect(normalized.padding).toEqual({ top: 0, right: 4096, bottom: 12, left: 4 });
        expect(normalized.qc.minWidth).toBe(5000);
        expect(normalized.qc.maxWidth).toBe(5000);
        expect(normalized.qc.minHeight).toBe(1);
        expect(normalized.qc.maxHeight).toBe(100000);
        expect(validateCharacterActionRule(normalized)).toEqual([]);
    });

    it("returns an independent default for garbage input", () => {
        const first = normalizeCharacterActionRule(null);
        const second = normalizeCharacterActionRule("not-a-rule");
        first.anchor.offsetX = 99;
        expect(second.anchor.offsetX).toBe(0);
        expect(createDefaultCharacterActionRule().anchor.offsetX).toBe(0);
    });

    it("strictly rejects unknown fields, non-finite numbers and bad ranges", () => {
        const unknown = { ...createDefaultCharacterActionRule() } as unknown as Record<string, unknown>;
        unknown.script = "run()";
        expect(validateCharacterActionRule(unknown).some((issue) => issue.code === "unknown-field")).toBe(true);

        const infinite = createDefaultCharacterActionRule();
        infinite.grid.phaseX = Number.NaN;
        expect(validateCharacterActionRule(infinite).some((issue) => issue.code === "invalid-number")).toBe(true);

        const badRange = createDefaultCharacterActionRule();
        badRange.qc.minWidth = 1000;
        badRange.qc.maxWidth = 100;
        expect(validateCharacterActionRule(badRange).some((issue) => issue.code === "invalid-range")).toBe(true);

        const badColor = createDefaultCharacterActionRule();
        badColor.background.color = "rgba(0,0,0,1)";
        expect(validateCharacterActionRule(badColor).some((issue) => issue.code === "invalid-color")).toBe(true);

        expect(validateCharacterActionRule(null).length).toBeGreaterThan(0);
    });

    it("labels anchor and background modes for the UI", () => {
        expect(ruleAnchorLabel("feet")).toBe("脚底");
        expect(ruleAnchorLabel("center")).toBe("中心");
        expect(ruleBackgroundLabel("solid")).toBe("纯色");
        expect(ruleBackgroundLabel("transparent")).toBe("透明");
    });
});
