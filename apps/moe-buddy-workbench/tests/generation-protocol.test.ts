import { describe, expect, it } from "vitest";

import { GENERATION_CHANNEL, isGenerationCommand, parseGenerationIncoming, parseGenerationState, type GenerationState } from "../src/workbench/generation-protocol";

function state(): GenerationState {
    return {
        revision: 1, context: null, catalogRevision: 1, documentRevision: 1, documentSession: "session-1",
        bindingEpochs: { image: 1, video: 1 }, presets: [], bindings: [], tasks: [], exitBlocked: false, activeResources: 0,
    };
}

describe("generation channel DTO", () => {
    it("accepts the exact independent channel reply shape", () => {
        const message = { channel: GENERATION_CHANNEL, type: "reply", session: "session-1", id: 1,
            result: { ok: true, reply: { state: state(), receipt: null, result: null, project: null } } };
        expect(parseGenerationIncoming(message)).not.toBeNull();
    });

    it("rejects unknown fields at each reply and state boundary", () => {
        const valid = { channel: GENERATION_CHANNEL, type: "reply", session: "session-1", id: 1,
            result: { ok: true, reply: { state: state(), receipt: null, result: null, project: null } } };
        expect(parseGenerationIncoming({ ...valid, extra: true })).toBeNull();
        expect(parseGenerationIncoming({ ...valid, result: { ...valid.result, extra: true } })).toBeNull();
        expect(parseGenerationIncoming({ ...valid, result: { ok: true, reply: { ...valid.result.reply, extra: true } } })).toBeNull();
        expect(parseGenerationState({ ...state(), bindingEpochs: { image: 1, video: 1, audio: 1 } })).toBeNull();
    });

    it("rejects unsafe revisions, invalid progress, and remote result URLs", () => {
        expect(parseGenerationState({ ...state(), revision: Number.MAX_SAFE_INTEGER + 1 })).toBeNull();
        const task = {
            id: "task-1", requestId: "req-1", revision: 1, source: { projectId: "project-1", openGeneration: 1, graphVersion: 1 },
            sourceNodeId: null, purpose: "image", presetId: "preset-1", model: "image-model", bindingRevision: 1,
            status: "running", delivery: "unconfirmed", progress: 101, resourceBusy: true, canRefresh: true,
            resultAvailable: false, acknowledged: false, code: null,
        };
        expect(parseGenerationState({ ...state(), tasks: [task] })).toBeNull();
        const reply = { state: state(), receipt: null, result: { taskId: "task-1", source: task.source, purpose: "image", mimeType: "image/png", bytes: 3, dataUrl: "https://example.invalid/image.png" }, project: null };
        expect(parseGenerationIncoming({ channel: GENERATION_CHANNEL, type: "reply", session: "session-1", id: 2, result: { ok: true, reply } })).toBeNull();
    });

    it("validates outgoing command fields and fixed image/video parameter sets", () => {
        const base = { type: "submit", context: { projectId: "project-1", openGeneration: 1, graphVersion: 1 }, bindingRevision: 1, requestId: "request-1", purpose: "image", sourceNodeId: null, prompt: "合成提示", size: "1024x1024", seconds: null };
        expect(isGenerationCommand(base)).toBe(true);
        expect(isGenerationCommand({ ...base, endpoint: "http://attacker.invalid" })).toBe(false);
        expect(isGenerationCommand({ ...base, size: "2048x2048" })).toBe(false);
        expect(isGenerationCommand({ ...base, purpose: "video", size: "1280x720", seconds: 7 })).toBe(false);
        expect(isGenerationCommand({ type: "attach", session: "session-1" })).toBe(false);
    });

    it("counts model and prompt limits as Unicode scalar values", () => {
        const base = { type: "submit", context: { projectId: "project-1", openGeneration: 1, graphVersion: 1 }, bindingRevision: 1, requestId: "request-1", purpose: "image", sourceNodeId: null, prompt: "😀".repeat(4096), size: "1024x1024", seconds: null };
        expect(isGenerationCommand(base)).toBe(true);
        expect(isGenerationCommand({ ...base, prompt: `${base.prompt}😀` })).toBe(false);
        const authorize = { type: "authorize", context: base.context, catalogRevision: 1, expectedBindingRevision: 1, presetId: "preset-1", purpose: "image", model: "😀".repeat(256) };
        expect(isGenerationCommand(authorize)).toBe(true);
        expect(isGenerationCommand({ ...authorize, model: `${authorize.model}😀` })).toBe(false);
    });

    it("accepts result MIME and byte budgets consistently with the Vue host protocol", () => {
        const source = { projectId: "project-1", openGeneration: 1, graphVersion: 1 };
        const task = { id: "task-1", requestId: "request-1", revision: 1, source, sourceNodeId: null, purpose: "image", presetId: "preset-1", model: "m", bindingRevision: 1,
            status: "succeeded", delivery: "response_received", progress: 100, resourceBusy: false, canRefresh: false, resultAvailable: true, acknowledged: false, code: null };
        const imageState = { ...state(), context: source, tasks: [task] };
        const imageCommand = { type: "result", context: source, taskId: "task-1", expectedTaskRevision: 1 };
        const accepts = (mimeType: string, bytes: number, dataUrl: string) => parseGenerationIncoming({ channel: GENERATION_CHANNEL, type: "reply", session: "session-1", id: 1,
            result: { ok: true, reply: { state: imageState, receipt: null, result: { taskId: "task-1", source, purpose: "image", mimeType, bytes, dataUrl }, project: null } } });
        expect(isGenerationCommand(imageCommand)).toBe(true);
        expect(accepts("image/gif", 1, "data:image/gif;base64,AQ==")).not.toBeNull();
        expect(accepts("image/avif", 1, "data:image/avif;base64,AQ==")).not.toBeNull();
        expect(accepts("image/png", 2, "data:image/png;base64,AQ==")).toBeNull();
        expect(accepts("image/png", 12 * 1024 * 1024 + 1, "data:image/png;base64,AQ==")).toBeNull();
    });
});
