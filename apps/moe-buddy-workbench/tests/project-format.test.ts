import { describe, expect, it } from "vitest";

import { CanvasNodeType, type CanvasConnection } from "@/types/canvas";
import { PROJECT_FORMAT, WORKBENCH_LIMITS } from "../src/workbench/limits";
import { createProjectDocument, parseProject, sanitizeProjectName, serializeProject } from "../src/workbench/project-format";
import type { CharacterActionRule } from "../src/workbench/rule-node";
import { dataUrlByteLength, makeConnection, makeImageNode, makeProject, makeTextNode, pngDataUrl } from "./fixtures";

function roundTripText(project = makeProject()) {
    return JSON.stringify(project);
}

describe("project format", () => {
    it("round-trips nodes, media, rule config, connections and viewport", () => {
        const project = makeProject();
        const serialized = serializeProject(project);
        expect(serialized.ok).toBe(true);
        if (!serialized.ok) return;

        const parsed = parseProject(serialized.text);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.project).toEqual(project);
        expect(serialized.bytes).toBeGreaterThan(0);
    });

    it("rejects malformed JSON and empty files", () => {
        expect(parseProject("{").ok).toBe(false);
        expect(parseProject("").ok).toBe(false);
    });

    it("keeps the existing draft untouched at the parser boundary on a bad file", () => {
        const result = parseProject(roundTripText()).ok ? parseProject('{"format":"wrong"}') : null;
        expect(result?.ok).toBe(false);
        if (result && !result.ok) expect(result.errors[0].message).toContain("项目");
    });

    it("rejects remote URLs, script URLs and non-media data URLs", () => {
        for (const content of ["https://example.com/a.png", "javascript:alert(1)", "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml;base64,PHN2Zz4="]) {
            const project = makeProject({ nodes: [makeImageNode("image-1", {}, { content })], connections: [] });
            expect(parseProject(roundTripText(project)).ok).toBe(false);
        }
    });

    it("rejects dangling references, duplicate ids and self connections", () => {
        const dangling = makeProject({ nodes: [makeTextNode()], connections: [makeConnection("conn-1", "text-1", "missing")] });
        expect(parseProject(roundTripText(dangling)).ok).toBe(false);

        const duplicate = makeProject({ nodes: [makeTextNode("same"), makeTextNode("same")], connections: [] });
        expect(parseProject(roundTripText(duplicate)).ok).toBe(false);

        const self = makeProject({ nodes: [makeTextNode()], connections: [makeConnection("conn-1", "text-1", "text-1")] });
        expect(parseProject(roundTripText(self)).ok).toBe(false);

        const duplicatePair = makeProject({
            nodes: [makeTextNode("a"), makeTextNode("b")],
            connections: [makeConnection("conn-1", "a", "b"), makeConnection("conn-2", "a", "b")],
        });
        expect(parseProject(roundTripText(duplicatePair)).ok).toBe(false);
    });

    it("rejects unsupported node types and unknown credential fields", () => {
        const unknownType = makeProject({ nodes: [{ ...makeTextNode(), type: "script:evil" }], connections: [] });
        expect(parseProject(roundTripText(unknownType)).ok).toBe(false);

        const credential = makeProject();
        (credential.nodes[1].metadata as Record<string, unknown>).apiKey = "secret";
        expect(parseProject(roundTripText(credential)).ok).toBe(false);
    });

    it("rejects non-finite numbers in memory and after JSON", () => {
        const created = createProjectDocument({ name: "坏数值", viewport: { x: Number.NaN, y: 0, k: 1 }, backgroundMode: "lines", nodes: [], connections: [] });
        expect(created.ok).toBe(false);

        const project = makeProject({ nodes: [], connections: [] }) as unknown as Record<string, unknown>;
        project.viewport = { x: null, y: 0, k: 1 };
        expect(parseProject(JSON.stringify(project)).ok).toBe(false);
    });

    it("enforces node and connection capacity", () => {
        const nodes = Array.from({ length: WORKBENCH_LIMITS.maxNodes + 1 }, (_, index) => makeTextNode(`text-${index}`));
        expect(parseProject(roundTripText(makeProject({ nodes, connections: [] }))).ok).toBe(false);

        const cappedNodes = Array.from({ length: WORKBENCH_LIMITS.maxNodes }, (_, index) => makeTextNode(`text-${index}`));
        const connections: CanvasConnection[] = [];
        for (let from = 0; from < cappedNodes.length && connections.length <= WORKBENCH_LIMITS.maxConnections; from += 1) {
            for (let to = 0; to < cappedNodes.length && connections.length <= WORKBENCH_LIMITS.maxConnections; to += 1) {
                if (from === to) continue;
                connections.push(makeConnection(`conn-${connections.length}`, `text-${from}`, `text-${to}`));
            }
        }
        expect(connections).toHaveLength(WORKBENCH_LIMITS.maxConnections + 1);
        expect(parseProject(roundTripText(makeProject({ nodes: cappedNodes, connections }))).ok).toBe(false);
    });

    it("enforces the project byte budget", () => {
        const serialized = serializeProject(makeProject());
        expect(serialized.ok).toBe(true);
        if (!serialized.ok) return;
        expect(parseProject(serialized.text, { maxBytes: 64 }).ok).toBe(false);
    });

    it("checks media bytes, MIME and size consistency", () => {
        const bytesMismatch = makeProject();
        bytesMismatch.nodes[1].metadata = { ...bytesMismatch.nodes[1].metadata, bytes: ((bytesMismatch.nodes[1].metadata?.bytes as number) || 1) + 1 };
        expect(parseProject(roundTripText(bytesMismatch)).ok).toBe(false);

        const mimeMismatch = makeProject({ nodes: [makeImageNode("image-1", {}, { mimeType: "image/jpeg" })], connections: [] });
        expect(parseProject(roundTripText(mimeMismatch)).ok).toBe(false);

        const wrongKind = makeProject({ nodes: [makeImageNode("image-1", { type: CanvasNodeType.Video })], connections: [] });
        expect(parseProject(roundTripText(wrongKind)).ok).toBe(false);

        const missingMetadata = makeProject({ nodes: [makeImageNode("image-1", { metadata: undefined })], connections: [] });
        expect(parseProject(roundTripText(missingMetadata)).ok).toBe(false);
    });

    it("allows media data URLs above the text limit but below the media budget", () => {
        const content = pngDataUrl(220_000);
        expect(content.length).toBeGreaterThan(WORKBENCH_LIMITS.maxTextContentLength);
        const project = makeProject({ nodes: [makeImageNode("image-1", {}, { content, bytes: dataUrlByteLength(content) })], connections: [] });
        expect(parseProject(roundTripText(project)).ok).toBe(true);
    });

    it("validates rule fields and ranges strictly", () => {
        const badColumns = makeProject();
        (badColumns.nodes[3].metadata?.rule as CharacterActionRule).grid.columns = 0;
        expect(parseProject(roundTripText(badColumns)).ok).toBe(false);

        const badRange = makeProject();
        (badRange.nodes[3].metadata?.rule as CharacterActionRule).qc.maxWidth = 1;
        (badRange.nodes[3].metadata?.rule as CharacterActionRule).qc.minWidth = 500;
        expect(parseProject(roundTripText(badRange)).ok).toBe(false);

        const unknownRuleField = makeProject();
        ((unknownRuleField.nodes[3].metadata?.rule as CharacterActionRule).qc as unknown as Record<string, unknown>).script = "run()";
        expect(parseProject(roundTripText(unknownRuleField)).ok).toBe(false);
    });

    it("validates project name and format/version", () => {
        const longName = makeProject({ name: "x".repeat(WORKBENCH_LIMITS.maxProjectNameLength + 1) });
        expect(parseProject(roundTripText(longName)).ok).toBe(false);
        expect(sanitizeProjectName("  a\u0000b  ")).toBe("a b");
        expect(sanitizeProjectName("")).toBe("未命名项目");

        const wrongFormat = makeProject() as unknown as Record<string, unknown>;
        wrongFormat.format = "other";
        expect(parseProject(JSON.stringify(wrongFormat)).ok).toBe(false);
        expect(PROJECT_FORMAT).toBe("moe-buddy-workbench-project");
    });
});
