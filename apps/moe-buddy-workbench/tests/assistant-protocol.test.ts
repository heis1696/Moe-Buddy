// 助手控制协议回归：严格字段、显式 null、错误码、指令/模型边界与会话 envelope。
import { describe, expect, it } from "vitest";

import {
    ASSISTANT_CHANNEL,
    isAssistantCommand,
    isValidAssistantModel,
    isValidAssistantPrompt,
    makeAssistantRequest,
    parseAssistantIncoming,
    parseAssistantState,
    type AssistantState,
} from "../src/workbench/assistant-protocol";

const CONTEXT = { projectId: "wp-1", openGeneration: 1, graphVersion: 3 } as const;
const SESSION = "sess-assistant";

export function assistantState(overrides: Partial<AssistantState> = {}): AssistantState {
    return {
        revision: 1,
        documentRevision: 2,
        documentSession: SESSION,
        context: CONTEXT,
        catalogRevision: 4,
        presets: [{
            id: "preset-1", label: "本地预设", protocol: "openai-compatible", endpoint: "https://example.test/v1",
            defaultModel: "chat-model", credentialAvailable: true, supported: true,
        }],
        bindingRevision: 1,
        binding: null,
        runs: [],
        activeResources: 0,
        exitBlocked: false,
        ...overrides,
    };
}

describe("assistant state parsing", () => {
    it("accepts the frozen projection and a null binding/context", () => {
        const parsed = parseAssistantState(assistantState());
        expect(parsed?.presets[0]?.id).toBe("preset-1");
        const disconnected = parseAssistantState(assistantState({ context: null, binding: null }));
        expect(disconnected?.context).toBeNull();
    });

    it("rejects unknown fields, missing explicit nulls and token-bearing extras", () => {
        const withToken = { ...assistantState(), token: "secret" };
        expect(parseAssistantState(withToken)).toBeNull();
        const missing = { ...assistantState() } as Record<string, unknown>;
        delete missing.binding;
        expect(parseAssistantState(missing)).toBeNull();
        expect(parseAssistantState({ ...assistantState(), documentSession: undefined })).toBeNull();
    });

    it("bounds revisions, resource counts and run projections", () => {
        expect(parseAssistantState(assistantState({ revision: 0 }))).toBeNull();
        expect(parseAssistantState(assistantState({ activeResources: 5 }))).toBeNull();
        expect(parseAssistantState(assistantState({ runs: [{ id: "r1" } as never] }))).toBeNull();
        expect(parseAssistantState(assistantState({ runs: [{
            id: "arun-1", requestId: "req-1", revision: 1, source: null, presetId: "preset-1", model: "chat-model",
            status: "unknown", delivery: "unconfirmed", resourceBusy: false, acknowledged: false, message: null, code: "transport_unknown",
        }] }))?.runs[0]?.status).toBe("unknown");
        expect(parseAssistantState(assistantState({ runs: [{
            id: "arun-1", requestId: "req-1", revision: 1, source: null, presetId: "preset-1", model: "chat-model",
            status: "failed", delivery: "not_sent", resourceBusy: false, acknowledged: false, message: null, code: "unknown_code",
        }] }))).toBeNull();
    });

    it("rejects blank or overlong model messages", () => {
        const baseRun = {
            id: "arun-1", requestId: "req-1", revision: 1, source: null, presetId: "preset-1", model: "chat-model",
            status: "succeeded", delivery: "response_received", resourceBusy: false, acknowledged: false, code: null,
        };
        expect(parseAssistantState(assistantState({ runs: [{ ...baseRun, message: "   " }] }))).toBeNull();
        expect(parseAssistantState(assistantState({ runs: [{ ...baseRun, message: "x".repeat(8001) }] }))).toBeNull();
        expect(parseAssistantState(assistantState({ runs: [{ ...baseRun, message: "好\n的多行回复" }] }))?.runs[0]?.message).toContain("\n");
    });
});

describe("assistant commands and envelopes", () => {
    it("validates prompt and model boundaries", () => {
        expect(isValidAssistantPrompt("调整标题")).toBe(true);
        expect(isValidAssistantPrompt(" \n\t ")).toBe(false);
        expect(isValidAssistantPrompt("x".repeat(4097))).toBe(false);
        expect(isValidAssistantPrompt("坏\u0000字符")).toBe(false);
        expect(isValidAssistantPrompt("多行\n制表\t通过")).toBe(true);
        expect(isValidAssistantModel("chat-model")).toBe(true);
        expect(isValidAssistantModel(" ")).toBe(false);
        expect(isValidAssistantModel("bad\u0001model")).toBe(false);
        expect(isValidAssistantModel("x".repeat(257))).toBe(false);
    });

    it("rejects unknown command fields and missing CAS revisions", () => {
        expect(isAssistantCommand({ type: "state" })).toBe(true);
        expect(isAssistantCommand({ type: "state", revision: 1 })).toBe(false);
        expect(isAssistantCommand({ type: "authorize", context: CONTEXT, catalogRevision: 4, expectedBindingRevision: 1, presetId: "preset-1", model: "chat-model" })).toBe(true);
        expect(isAssistantCommand({ type: "authorize", context: CONTEXT, catalogRevision: 4, expectedBindingRevision: 0, presetId: "preset-1", model: "chat-model" })).toBe(false);
        expect(isAssistantCommand({ type: "submit", context: CONTEXT, catalogRevision: 4, bindingRevision: 1, requestId: "req-1", prompt: " " })).toBe(false);
        expect(isAssistantCommand({ type: "submit", context: CONTEXT, catalogRevision: 4, bindingRevision: 1, requestId: "req-1", prompt: "指令", extra: true })).toBe(false);
        expect(isAssistantCommand({ type: "cancel", runId: "arun-1", expectedRunRevision: 1 })).toBe(true);
        expect(isAssistantCommand({ type: "cancel", runId: "arun-1" })).toBe(false);
    });

    it("parses only the exact state and reply envelopes", () => {
        const stateMessage = { channel: ASSISTANT_CHANNEL, type: "state", session: SESSION, state: assistantState() };
        expect(parseAssistantIncoming(stateMessage)?.type).toBe("state");
        expect(parseAssistantIncoming({ ...stateMessage, state: null })?.type).toBe("state");
        expect(parseAssistantIncoming({ ...stateMessage, channel: "moe-workbench-mcp-v1" })).toBeNull();
        expect(parseAssistantIncoming({ ...stateMessage, extra: true })).toBeNull();

        const reply = { channel: ASSISTANT_CHANNEL, type: "reply", session: SESSION, id: 1, result: { ok: false, code: "run_unavailable" } };
        expect(parseAssistantIncoming(reply)?.type).toBe("reply");
        expect(parseAssistantIncoming({ ...reply, result: { ok: false, code: "raw_http_error" } })).toBeNull();
        expect(parseAssistantIncoming({ ...reply, id: 0 })).toBeNull();

        expect(makeAssistantRequest(SESSION, 2, { type: "state" })).toEqual({
            channel: ASSISTANT_CHANNEL, type: "request", session: SESSION, id: 2, command: { type: "state" },
        });
    });
});
