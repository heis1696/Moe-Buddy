// W2c 工具桥协议回归：冻结 DTO 的严格校验——逐层拒绝未知字段、
// nullable 必须显式 null、ID/正安全整数与容量预算沿用 W2b 规则。
import { describe, expect, it } from "vitest";

import { CanvasNodeType } from "@/types/canvas";
import { RULE_NODE_TYPE, createDefaultCharacterActionRule } from "../src/workbench/rule-node";
import {
    TOOLS_CHANNEL,
    isToolsCommand,
    makeToolsRequest,
    parseToolsIncoming,
    parseToolsState,
    type ToolsState,
} from "../src/workbench/tools-protocol";
import { makeImageNode, makeTextNode } from "./fixtures";

const context = { projectId: "project-1", openGeneration: 1, graphVersion: 2 };

export function toolsState(overrides: Partial<ToolsState> = {}): ToolsState {
    return {
        revision: 5, documentRevision: 2, documentSession: "sess-tools", context,
        policyRevision: 3, collaborationAllowed: false,
        pending: [], proposals: [], delivery: null, outputs: [], exitBlocked: false,
        ...overrides,
    };
}

describe("tools state validation", () => {
    it("accepts bounded excerpts from long text and an empty legal title", () => {
        const state = toolsState({ outputs: [{ requestId: "req-long", batchId: "long", context, status: "read", graph: {
            nodes: [{ id: "text-1", type: "text", title: "", position: { x: 0, y: 0 }, width: 100, height: 100,
                text: { value: "x".repeat(4000), length: 200000, truncated: true }, media: null, rule: null }],
            connections: [], counts: { nodes: 1, connections: 0, media: 0, rules: 0 }, truncated: true,
        }, nodeTypes: null, issues: [], proposalId: null, code: null }] });
        expect(parseToolsState(state)).not.toBeNull();
        state.outputs[0].graph!.nodes[0].text = { value: "😀".repeat(2001), length: 4002, truncated: false };
        expect(parseToolsState(state)).toBeNull();
    });
    it("accepts a complete state with pending, proposals, delivery and outputs", () => {
        const state = toolsState({
            pending: [{ id: "req-1", clientRequestId: "cr-1", batchId: "batch-1", name: "edit_graph", origin: "assistant", requiresEdit: true }],
            proposals: [{ id: "prop-1", requestId: "req-2", batchId: "batch-2", context, origin: "assistant", patch: { updateNodes: [{ id: "text-1", title: "新标题" }] } }],
            delivery: { requestId: "req-3", batchId: "batch-3", context },
            outputs: [{ requestId: "req-1", batchId: "batch-1", context, status: "preview", graph: null, nodeTypes: null, issues: [], proposalId: "prop-1", code: null }],
        });
        expect(parseToolsState(state)).toEqual(state);
    });

    it("rejects unknown fields, missing explicit nulls and bad revisions", () => {
        expect(parseToolsState({ ...toolsState(), extra: 1 })).toBeNull();
        const missingNull = toolsState() as Record<string, unknown>;
        delete missingNull.context;
        expect(parseToolsState(missingNull)).toBeNull();
        expect(parseToolsState(toolsState({ revision: 0 }))).toBeNull();
        expect(parseToolsState(toolsState({ policyRevision: 1.5 }))).toBeNull();
        expect(parseToolsState(toolsState({ documentSession: undefined }))).toBeNull();
        expect(parseToolsState(toolsState({ context: { projectId: "project-1", openGeneration: -1, graphVersion: 1 } }))).toBeNull();
    });

    it("enforces frozen queue and output budgets", () => {
        const pending = Array.from({ length: 9 }, (_, index) => ({ id: `req-${index}`, clientRequestId: "cr-1", batchId: "batch-1", name: "read_graph" as const, origin: "local" as const, requiresEdit: false }));
        expect(parseToolsState(toolsState({ pending }))).toBeNull();
        const outputs = Array.from({ length: 33 }, (_, index) => ({ requestId: `req-${index}`, batchId: "batch-1", context: null, status: "read" as const, graph: null, nodeTypes: null, issues: [], proposalId: null, code: null }));
        expect(parseToolsState(toolsState({ outputs }))).toBeNull();
    });

    it("validates graph summary text bounds and counts consistency", () => {
        const longText = "x".repeat(4001);
        expect(parseToolsState(toolsState({
            outputs: [{ requestId: "req-1", batchId: "b", context: null, status: "read", graph: {
                nodes: [{ id: "text-1", type: "text", title: "文本", position: { x: 0, y: 0 }, width: 340, height: 240, text: { value: longText, length: 5000, truncated: false }, media: null, rule: null }],
                connections: [], counts: { nodes: 1, connections: 0, media: 0, rules: 0 }, truncated: false,
            }, nodeTypes: null, issues: [], proposalId: null, code: null }],
        }))).toBeNull();
        expect(parseToolsState(toolsState({
            outputs: [{ requestId: "req-1", batchId: "b", context: null, status: "read", graph: {
                nodes: [{ id: "text-1", type: "text", title: "文本", position: { x: 0, y: 0 }, width: 340, height: 240, text: { value: "abc", length: 9, truncated: true }, media: null, rule: null }],
                connections: [], counts: { nodes: 1, connections: 0, media: 0, rules: 0 }, truncated: false,
            }, nodeTypes: null, issues: [], proposalId: null, code: null }],
        }))).not.toBeNull();
        // 未截断时声明长度必须与值一致。
        expect(parseToolsState(toolsState({
            outputs: [{ requestId: "req-1", batchId: "b", context: null, status: "read", graph: {
                nodes: [{ id: "text-1", type: "text", title: "文本", position: { x: 0, y: 0 }, width: 340, height: 240, text: { value: "abc", length: 4, truncated: false }, media: null, rule: null }],
                connections: [], counts: { nodes: 1, connections: 0, media: 0, rules: 0 }, truncated: false,
            }, nodeTypes: null, issues: [], proposalId: null, code: null }],
        }))).toBeNull();
        // counts 与列表长度不一致拒绝。
        expect(parseToolsState(toolsState({
            outputs: [{ requestId: "req-1", batchId: "b", context: null, status: "read", graph: {
                nodes: [], connections: [], counts: { nodes: 1, connections: 0, media: 0, rules: 0 }, truncated: false,
            }, nodeTypes: null, issues: [], proposalId: null, code: null }],
        }))).toBeNull();
    });

    it("validates node summaries with media and rule payloads", () => {
        const image = makeImageNode();
        const graph = (node: unknown) => toolsState({
            outputs: [{ requestId: "req-1", batchId: "b", context: null, status: "read", graph: {
                nodes: [node as never], connections: [], counts: { nodes: 1, connections: 0, media: 1, rules: 0 }, truncated: false,
            }, nodeTypes: null, issues: [], proposalId: null, code: null }],
        });
        // 媒体摘要 bytes 超过该类型上限拒绝。
        expect(parseToolsState(graph({
            id: image.id, type: CanvasNodeType.Image, title: image.title, position: { x: 0, y: 0 }, width: image.width, height: image.height,
            text: null, media: { kind: "image", mimeType: "image/png", width: 120, height: 80, bytes: 13 * 1024 * 1024 }, rule: null,
        }))).toBeNull();
        expect(parseToolsState(graph({
            id: image.id, type: CanvasNodeType.Image, title: image.title, position: { x: 0, y: 0 }, width: image.width, height: image.height,
            text: null, media: { kind: "image", mimeType: "image/png", width: 120, height: 80, bytes: 0 }, rule: null,
        }))).toBeNull();
        // 三类正文键缺一即拒绝（不允许省略，必须显式 null）。
        expect(parseToolsState(graph({
            id: image.id, type: CanvasNodeType.Image, title: image.title, position: { x: 0, y: 0 }, width: image.width, height: image.height,
            text: null, media: { kind: "image", mimeType: "image/png", width: 120, height: 80, bytes: 16 },
        }))).toBeNull();
        const ruleSummary = {
            id: "rule-1", type: RULE_NODE_TYPE, title: "规则", position: { x: 0, y: 0 }, width: 430, height: 390,
            text: null, media: null, rule: createDefaultCharacterActionRule(),
        };
        expect(parseToolsState(graph(ruleSummary))).not.toBeNull();
        expect(parseToolsState(graph({ ...ruleSummary, rule: { ...createDefaultCharacterActionRule(), extra: 1 } }))).toBeNull();
    });

    it("rejects proposals whose patch carries unknown fields or media metadata keys", () => {
        const base = { id: "prop-1", requestId: "req-1", batchId: "b", context, origin: "assistant" as const };
        expect(parseToolsState(toolsState({ proposals: [{ ...base, patch: { updateNodes: [] , extra: 1 } }] }))).toBeNull();
        expect(parseToolsState(toolsState({ proposals: [{ ...base, patch: { updateNodes: [{ id: "image-1", metadata: { status: "error" } }] } }] }))).toBeNull();
        expect(parseToolsState(toolsState({ proposals: [{ ...base, patch: { updateNodes: [{ id: "text-1", metadata: { rule: {} } }] } }] }))).toBeNull();
        expect(parseToolsState(toolsState({ proposals: [{ ...base, patch: { addNodes: Array.from({ length: 129 }, (_, index) => makeTextNode(`t-${index}`)) } }] }))).toBeNull();
        expect(parseToolsState(toolsState({ proposals: [{ ...base, patch: { updateNodes: [{ id: makeTextNode().id, title: "改标题" }] } }] }))).not.toBeNull();
    });
});

describe("tools command and message validation", () => {
    it("accepts outbound commands with exact shapes", () => {
        expect(isToolsCommand({ type: "state" })).toBe(true);
        expect(isToolsCommand({ type: "set_collaboration", context, expectedPolicyRevision: 3, allowed: true })).toBe(true);
        expect(isToolsCommand({ type: "request", clientRequestId: "cr-1", call: { name: "read_graph", arguments: { context: null, batchId: "wb-1" } } })).toBe(true);
        expect(isToolsCommand({ type: "request", clientRequestId: "cr-1", call: { name: "read_graph", arguments: { context: null, batchId: "host:x" } } })).toBe(false);
        expect(isToolsCommand({ type: "service", requestId: "req-1", expectedProjectRevision: 4, expectedContext: context, projectJson: "{}" })).toBe(true);
        expect(isToolsCommand({ type: "reject", requestId: "req-1", code: "editor_unavailable" })).toBe(true);
        expect(isToolsCommand({ type: "reject", requestId: "req-1", code: "invalid_patch" })).toBe(false);
        expect(isToolsCommand({ type: "approve", clientRequestId: "cr-2", proposalId: "prop-1", context, expectedPolicyRevision: 3 })).toBe(true);
        expect(isToolsCommand({ type: "dismiss", proposalId: "prop-1", context })).toBe(true);
        expect(isToolsCommand({ type: "acknowledge", requestId: "req-1", context })).toBe(true);
        expect(isToolsCommand({ type: "recover", requestId: "req-1" })).toBe(true);
        expect(isToolsCommand({ type: "state", extra: 1 })).toBe(false);
    });

    it("parses incoming replies and state pushes with frozen error codes only", () => {
        expect(parseToolsIncoming({ channel: TOOLS_CHANNEL, type: "state", session: "s", state: null })).not.toBeNull();
        expect(parseToolsIncoming({ channel: TOOLS_CHANNEL, type: "state", session: "s", state: toolsState() })).not.toBeNull();
        expect(parseToolsIncoming({ channel: TOOLS_CHANNEL, type: "state", session: "s", state: { ...toolsState(), revision: 0 } })).toBeNull();
        expect(parseToolsIncoming({ channel: TOOLS_CHANNEL, type: "reply", session: "s", id: 1, result: { ok: false, code: "stale_context" } })).not.toBeNull();
        expect(parseToolsIncoming({ channel: TOOLS_CHANNEL, type: "reply", session: "s", id: 1, result: { ok: false, code: "not_a_code" } })).toBeNull();
        expect(parseToolsIncoming({ channel: TOOLS_CHANNEL, type: "reply", session: "s", id: 1, result: { ok: true, reply: { state: toolsState(), receipt: null, project: null } } })).not.toBeNull();
        expect(parseToolsIncoming({ channel: TOOLS_CHANNEL, type: "reply", session: "s", id: 1, result: { ok: true, reply: { state: toolsState(), receipt: { operation: "nope", requestId: null, context: null }, project: null } } })).toBeNull();
        expect(makeToolsRequest("s", 1, { type: "state" })).toEqual({ channel: TOOLS_CHANNEL, type: "request", session: "s", id: 1, command: { type: "state" } });
    });
});
