import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationBridgeController } from "../src/workbench/generation-bridge";
import { GENERATION_CHANNEL, type GenerationCommand, type GenerationReply, type GenerationState } from "../src/workbench/generation-protocol";
import { serializeProject } from "../src/workbench/project-format";
import { makeProject, pngDataUrl } from "./fixtures";
import { WorkbenchGenerationParentBridge } from "../../moe-buddy-tauri/src/core/workbenchGenerationParentBridge";

const mocks = vi.hoisted(() => ({ hostStatus: null as unknown }));
vi.mock("../src/workbench/desktop-glue", () => ({ getDesktopController: () => ({ getStatus: () => mocks.hostStatus, prepareExternalEdit: async () => true }) }));

const context = { projectId: "project-1", openGeneration: 1, graphVersion: 1 };
const session = "session-1";
let state: GenerationState;
let sent: Array<Record<string, unknown>>;
let controller: GenerationBridgeController;
let stamp: { projectEpoch: number; editEpoch: number; session: string | null };
let apply: ReturnType<typeof vi.fn>;
let deferResult: Array<{ message: Record<string, unknown>; send: (result: unknown, sessionValue?: string) => void }>;
let cancelFailure: string | null;
let submitFailure: string | null;
let adoptSuccess: boolean;

function initialState(overrides: Partial<GenerationState> = {}): GenerationState {
    return {
        revision: 1, context, catalogRevision: 1, documentRevision: 2, documentSession: session,
        bindingEpochs: { image: 1, video: 1 },
        presets: [{ id: "preset-1", label: "合成预设", protocol: "openai", endpoint: "http://127.0.0.1:4010/v1", defaultModel: "image-model", credentialAvailable: true, supportedPurposes: ["image", "video"] }],
        bindings: [], tasks: [{ id: "task-1", requestId: "request-1", revision: 1, source: context, sourceNodeId: null, purpose: "image", presetId: "preset-1", model: "image-model", bindingRevision: 1, status: "succeeded", delivery: "response_received", progress: 100, resourceBusy: false, canRefresh: false, resultAvailable: true, acknowledged: false, code: null }],
        exitBlocked: false, activeResources: 0, ...overrides,
    };
}

function sendFor(message: Record<string, unknown>, result: unknown, sessionValue = session) {
    controller.handleMessage({ channel: GENERATION_CHANNEL, type: "reply", session: sessionValue, id: message.id, result });
}
function success(reply: GenerationReply) { return { ok: true, reply }; }
function failure(code: string) { return { ok: false, code }; }
function resultData() { return { taskId: "task-1", source: context, purpose: "image", mimeType: "image/png", bytes: 32, dataUrl: pngDataUrl() }; }

beforeEach(() => {
    vi.useFakeTimers();
    state = initialState(); sent = []; deferResult = [];
    cancelFailure = null;
    submitFailure = null;
    adoptSuccess = false;
    stamp = { projectEpoch: 1, editEpoch: 1, session };
    apply = vi.fn(() => true);
    mocks.hostStatus = { phase: "connected", session, hostState: { revision: 4, dirty: true, exitBlocked: false, busy: false }, opInFlight: null, continueInFlight: false };
    const parent = { postMessage: (message: Record<string, unknown>) => {
        sent.push(message);
        const command = message.command as GenerationCommand;
        if (command.type === "result" && deferResult.length) { deferResult[0].message = message; return; }
        queueMicrotask(() => {
            if (command.type === "state") sendFor(message, success({ state, receipt: null, result: null, project: null }));
            else if (command.type === "sync_project") sendFor(message, success({ state, receipt: { operation: "sync_project", context, taskId: null, requestId: null }, result: null, project: null }));
            else if (command.type === "authorize") {
                state = { ...state, revision: state.revision + 1, bindings: [{ purpose: command.purpose, presetId: command.presetId, model: command.model, bindingRevision: 2, catalogRevision: state.catalogRevision, transmissionAllowed: true }] };
                sendFor(message, success({ state, receipt: { operation: "authorize", context, taskId: null, requestId: null }, result: null, project: null }));
            } else if (command.type === "submit") {
                if (submitFailure) { sendFor(message, failure(submitFailure)); submitFailure = null; return; }
                const binding = state.bindings.find((item) => item.purpose === command.purpose)!;
                const task = { id: "task-2", requestId: command.requestId, revision: 1, source: context, sourceNodeId: command.sourceNodeId,
                    purpose: command.purpose, presetId: binding.presetId, model: binding.model, bindingRevision: binding.bindingRevision, status: "queued" as const,
                    delivery: "not_sent" as const, progress: null, resourceBusy: true, canRefresh: false, resultAvailable: false, acknowledged: false, code: null };
                state = { ...state, revision: state.revision + 1, tasks: [...state.tasks, task] };
                sendFor(message, success({ state, receipt: { operation: "submit", context, taskId: task.id, requestId: command.requestId }, result: null, project: null }));
            } else if (command.type === "result") sendFor(message, success({ state, receipt: null, result: resultData(), project: null }));
            else if (command.type === "adopt_result" && adoptSuccess) {
                const adoptedContext = { ...context, graphVersion: context.graphVersion + 1 };
                state = { ...state, revision: state.revision + 1, context: adoptedContext };
                sendFor(message, success({ state, receipt: { operation: "adopt_result", context: adoptedContext, taskId: command.taskId, requestId: null }, result: null, project: { context: adoptedContext, projectJson } }));
            } else if (command.type === "adopt_result") sendFor(message, failure(adoptFailure));
            else if (command.type === "read_project") sendFor(message, success({ state, receipt: null, result: null, project: { context, projectJson: projectJson } }));
            else if (command.type === "cancel" && cancelFailure) { sendFor(message, failure(cancelFailure)); cancelFailure = null; }
            else sendFor(message, success({ state, receipt: { operation: command.type, context, taskId: command.type === "submit" ? "task-2" : command.type === "cancel" || command.type === "refresh" || command.type === "acknowledge" ? command.taskId : null, requestId: command.type === "submit" ? command.requestId : null }, result: null, project: null }));
        });
    } } as unknown as Window;
    controller = new GenerationBridgeController(parent, "http://localhost", {
        currentStamp: () => ({ ...stamp }), serialize: () => ({ ok: true, text: projectJson }), applyAdopted: apply,
    });
});

afterEach(() => { controller.dispose(); vi.useRealTimers(); });

let adoptFailure = "transmission_denied";
const project = serializeProject(makeProject({ nodes: [], connections: [] }));
const projectJson = project.ok ? project.text : "{}";

describe("generation bridge state machine", () => {
    it("never syncs the old local graph while an adoption outcome is unknown", async () => {
        await controller.refreshState();
        expect(await controller.loadResult("task-1")).toBe(true);
        adoptFailure = "unknown_result";
        expect(await controller.adoptPreview({ x: 100, y: 120 }, 512, 512)).toBe(false);
        expect(await controller.recoverAdoption()).toBe(true);
        const syncCount = () => sent.filter(message => (message.command as GenerationCommand).type === "sync_project").length;
        const before = syncCount();
        expect(await controller.loadResult("task-1")).toBe(false);
        expect(syncCount()).toBe(before);
        expect(controller.getStatus().adoptionUnknown).toBe(true);
    });

    it("cannot bypass the W2a independent recovery lock to adopt a generated result", async () => {
        await controller.refreshState();
        expect(await controller.loadResult("task-1")).toBe(true);
        mocks.hostStatus = { ...(mocks.hostStatus as object), lockedForRecovery: true };
        adoptSuccess = true;
        const before = sent.length;
        expect(await controller.adoptPreview({ x: 100, y: 120 }, 512, 512)).toBe(false);
        expect(sent.length).toBe(before);
        expect(apply).not.toHaveBeenCalled();
    });

    it("does not begin adoption if a W2a replacement starts during the sync wait", async () => {
        await controller.refreshState();
        expect(await controller.loadResult("task-1")).toBe(true);
        adoptSuccess = true;
        const pendingAdoption = controller.adoptPreview({ x: 100, y: 120 }, 512, 512);
        mocks.hostStatus = { ...(mocks.hostStatus as object), opInFlight: "discard" };
        expect(await pendingAdoption).toBe(false);
        expect(sent.some(message => (message.command as GenerationCommand).type === "adopt_result")).toBe(false);
        expect(apply).not.toHaveBeenCalled();
    });

    it("receives the current parent state push after attach without a second user query", () => {
        controller.handleMessage({ channel: GENERATION_CHANNEL, type: "state", session, state });
        expect(controller.getStatus().connected).toBe(true);
        expect(controller.getStatus().state).toEqual(state);
    });

    it("does not apply a previously read recovery project after the local project changes", async () => {
        await controller.refreshState();
        expect(await controller.loadResult("task-1")).toBe(true);
        adoptFailure = "unknown_result";
        expect(await controller.adoptPreview({ x: 100, y: 120 }, 512, 512)).toBe(false);
        expect(await controller.recoverAdoption()).toBe(true);
        stamp.projectEpoch += 1;
        expect(controller.chooseRecoveryProject()).toBe(false);
        expect(apply).not.toHaveBeenCalled();
    });

    it("accepts pushed state monotonically and clears execution state on a null push", () => {
        controller.handleMessage({ channel: GENERATION_CHANNEL, type: "state", session, state: { ...state, revision: 4 } });
        controller.handleMessage({ channel: GENERATION_CHANNEL, type: "state", session, state: { ...state, revision: 3 } });
        expect(controller.getStatus().state?.revision).toBe(4);
        controller.handleMessage({ channel: GENERATION_CHANNEL, type: "state", session, state: null });
        expect(controller.getStatus().state).toBeNull();
        expect(controller.getStatus().connected).toBe(false);
    });

    it("does not submit when the displayed target differs from the authorized binding", async () => {
        state = initialState({ bindings: [{ purpose: "image", presetId: "preset-1", model: "old-model", bindingRevision: 2, catalogRevision: 1, transmissionAllowed: true }] });
        await controller.refreshState();
        expect(await controller.submit({ purpose: "image", prompt: "合成提示", size: "1024x1024", seconds: null, sourceNodeId: null, requestId: "request-mismatch", presetId: "preset-1", model: "new-model" })).toBe(false);
        expect(sent.some((message) => (message.command as GenerationCommand).type === "submit")).toBe(false);
    });

    it("keeps an unknown submission request id visible for reconciliation", async () => {
        await controller.refreshState();
        await controller.authorize("image", "preset-1", "image-model");
        submitFailure = "unknown_result";
        const request = controller.submit({ purpose: "image", prompt: "合成提示", size: "1024x1024", seconds: null, sourceNodeId: null, requestId: "request-unknown", presetId: "preset-1", model: "image-model" });
        expect(await request).toBe(false);
        expect(controller.getStatus().unknownRequestId).toBe("request-unknown");
    });

    it("does not submit without a project binding and allow command", async () => {
        await controller.submit({ purpose: "image", prompt: "合成提示", size: "1024x1024", seconds: null, sourceNodeId: null, requestId: "request-2" });
        expect(sent.some((message) => (message.command as GenerationCommand).type === "submit")).toBe(false);
        expect(sent.some((message) => (message.command as GenerationCommand).type === "sync_project")).toBe(true);
    });

    it("submits only after a purpose binding and sends no endpoint or credential fields", async () => {
        await controller.refreshState();
        expect(await controller.authorize("image", "preset-1", "image-model")).toBe(true);
        expect(await controller.submit({ purpose: "image", prompt: "合成提示", size: "1024x1024", seconds: null, sourceNodeId: null, requestId: "request-2", presetId: "preset-1", model: "image-model" })).toBe(true);
        const submission = sent.find((message) => (message.command as GenerationCommand).type === "submit")!;
        expect(submission.command).toEqual({ type: "submit", context, bindingRevision: 2, requestId: "request-2", purpose: "image", sourceNodeId: null, prompt: "合成提示", size: "1024x1024", seconds: null });
    });

    it("requires the current W2a session and ignores replies from a prior session", async () => {
        let resolve!: () => void;
        const pending = new Promise<void>((done) => { resolve = done; });
        void pending;
        const refresh = controller.refreshState();
        await Promise.resolve();
        const request = sent.at(-1)!;
        sendFor(request, success({ state, receipt: null, result: null, project: null }), "old-session");
        expect(controller.getStatus().state).toBeNull();
        sendFor(request, success({ state, receipt: null, result: null, project: null }));
        await refresh;
        expect(controller.getStatus().connected).toBe(true);
        resolve();
    });

    it("does not repeat a cancel whose outcome is unknown", async () => {
        const task = { ...initialState().tasks[0], status: "running" as const, canRefresh: true };
        state = initialState({ tasks: [task] });
        await controller.refreshState();
        cancelFailure = "unknown_result";
        expect(await controller.taskCommand("cancel", "task-1")).toBe(false);
        expect(sent.filter((message) => (message.command as GenerationCommand).type === "cancel")).toHaveLength(1);
    });

    it.each(["projectEpoch", "editEpoch"] as const)("discards a late result after %s changes", async (generation) => {
        await controller.refreshState();
        deferResult.push({ message: {}, send: () => undefined });
        const load = controller.loadResult("task-1");
        await Promise.resolve();
        const sync = sent.at(-1)!;
        if ((sync.command as GenerationCommand).type === "sync_project") sendFor(sync, success({ state, receipt: { operation: "sync_project", context, taskId: null, requestId: null }, result: null, project: null }));
        await Promise.resolve();
        const resultRequest = sent.at(-1)!;
        stamp[generation] += 1;
        sendFor(resultRequest, success({ state, receipt: null, result: resultData(), project: null }));
        expect(await load).toBe(false);
        expect(controller.getStatus().preview).toBeNull();
    });

    it("ignores a late result from a prior bridge session", async () => {
        await controller.refreshState();
        deferResult.push({ message: {}, send: () => undefined });
        const load = controller.loadResult("task-1");
        await Promise.resolve();
        const sync = sent.at(-1)!;
        if ((sync.command as GenerationCommand).type === "sync_project") sendFor(sync, success({ state, receipt: { operation: "sync_project", context, taskId: null, requestId: null }, result: null, project: null }));
        await Promise.resolve();
        const resultRequest = sent.at(-1)!;
        stamp.session = "session-2";
        sendFor(resultRequest, success({ state, receipt: null, result: resultData(), project: null }), session);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await load).toBe(false);
        expect(controller.getStatus().preview).toBeNull();
    });

    it("keeps adoption local when the host rejects after transmission has been revoked", async () => {
        state = initialState({ bindings: [{ purpose: "image", presetId: "preset-1", model: "image-model", bindingRevision: 2, catalogRevision: 1, transmissionAllowed: true }] });
        await controller.refreshState();
        expect(await controller.loadResult("task-1")).toBe(true);
        adoptFailure = "transmission_denied";
        expect(await controller.adoptPreview({ x: 100, y: 120 }, 512, 512)).toBe(false);
        expect(apply).not.toHaveBeenCalled();
    });

    it("applies only a matching complete adopt_result project", async () => {
        state = initialState({ bindings: [{ purpose: "image", presetId: "preset-1", model: "image-model", bindingRevision: 2, catalogRevision: 1, transmissionAllowed: true }] });
        await controller.refreshState();
        expect(await controller.loadResult("task-1")).toBe(true);
        adoptSuccess = true;
        expect(await controller.adoptPreview({ x: 100, y: 120 }, 512, 512)).toBe(true);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(controller.getStatus().preview).toBeNull();
        expect(controller.getStatus().adoptionUnknown).toBe(false);
    });

    it.each(["projectEpoch", "editEpoch"] as const)("keeps unknown adoption locked until state and read_project are explicitly restored, then rejects changed %s", async (generation) => {
        state = initialState({ bindings: [{ purpose: "image", presetId: "preset-1", model: "image-model", bindingRevision: 2, catalogRevision: 1, transmissionAllowed: true }] });
        await controller.refreshState();
        expect(await controller.loadResult("task-1")).toBe(true);
        adoptFailure = "unknown_result";
        expect(await controller.adoptPreview({ x: 100, y: 120 }, 512, 512)).toBe(false);
        expect(controller.getStatus().adoptionUnknown).toBe(true);
        expect(controller.getStatus().busy).toBe(false);
        expect(await controller.recoverAdoption(), sent.map((message) => (message.command as GenerationCommand).type)).toBe(true);
        expect(apply).not.toHaveBeenCalled();
        stamp[generation] += 1;
        expect(controller.chooseRecoveryProject()).toBe(false);
        stamp[generation] -= 1;
        mocks.hostStatus = { ...(mocks.hostStatus as Record<string, unknown>), opInFlight: "save" };
        expect(controller.chooseRecoveryProject()).toBe(false);
        mocks.hostStatus = { ...(mocks.hostStatus as Record<string, unknown>), opInFlight: null };
        expect(controller.chooseRecoveryProject()).toBe(true);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(controller.getStatus().adoptionUnknown).toBe(false);
    });

    it("uses the real Vue parent bridge message path to attach, push state, and submit", async () => {
        let attachedSession: string | null = null;
        let hostState = initialState({ context: null, documentSession: null, documentRevision: 1, revision: 1, bindings: [], tasks: [] });
        let child: GenerationBridgeController;
        const frame = {};
        attachedSession = session;
        const parentBridge = new WorkbenchGenerationParentBridge({
            post: (message) => child.handleMessage(message),
            session: () => attachedSession,
            connected: () => attachedSession !== null,
            onState: () => undefined,
            readProjectState: async () => ({ revision: 4, dirty: false, busy: false, exitBlocked: false }),
            consumeProjectState: () => undefined,
            invoke: async (_documentRevision, command) => {
                if (command.type === "state") return { ok: true, reply: { state: hostState, receipt: null, result: null, project: null } };
                if (command.type === "attach") {
                    attachedSession = command.session;
                    hostState = { ...hostState, documentRevision: hostState.documentRevision + 1, documentSession: command.session, revision: hostState.revision + 1 };
                    return { ok: true, reply: { state: hostState, receipt: { operation: "attach", context: null, taskId: null, requestId: null }, result: null, project: null } };
                }
                if (command.type === "sync_project") {
                    hostState = { ...hostState, context, revision: hostState.revision + 1 };
                    return { ok: true, reply: { state: hostState, receipt: { operation: "sync_project", context, taskId: null, requestId: null }, result: null, project: null } };
                }
                if (command.type === "authorize") {
                    hostState = { ...hostState, revision: hostState.revision + 1, context,
                        bindings: [{ purpose: command.purpose, presetId: command.presetId, model: command.model, bindingRevision: 2, catalogRevision: hostState.catalogRevision, transmissionAllowed: true }] };
                    return { ok: true, reply: { state: hostState, receipt: { operation: "authorize", context, taskId: null, requestId: null }, result: null, project: null } };
                }
                if (command.type === "submit") {
                    const task = { id: "task-cross-1", requestId: command.requestId, revision: 1, source: context, sourceNodeId: command.sourceNodeId,
                        purpose: command.purpose, presetId: "preset-1", model: "image-model", bindingRevision: 2, status: "queued" as const,
                        delivery: "not_sent" as const, progress: null, resourceBusy: true, canRefresh: false, resultAvailable: false, acknowledged: false, code: null };
                    hostState = { ...hostState, revision: hostState.revision + 1, tasks: [task] };
                    return { ok: true, reply: { state: hostState, receipt: { operation: "submit", context, taskId: task.id, requestId: command.requestId }, result: null, project: null } };
                }
                throw new Error(`Unexpected command ${command.type}`);
            },
        });
        const linkedParent = { postMessage: (message: Record<string, unknown>) => {
            void parentBridge.handleMessage(frame, frame, "app://local", "app://local", message);
        } } as unknown as Window;
        child = new GenerationBridgeController(linkedParent, "app://local", {
            currentStamp: () => ({ projectEpoch: 1, editEpoch: 1, session: attachedSession }),
            serialize: () => ({ ok: true, text: projectJson }),
            applyAdopted: () => true,
        });
        try {
            await parentBridge.handleLoad(session);
            expect(child.getStatus().state?.documentSession).toBe(session);
            expect(await child.authorize("image", "preset-1", "image-model")).toBe(true);
            expect(await child.submit({ purpose: "image", prompt: "互通合成", size: "1024x1024", seconds: null, sourceNodeId: null, requestId: "cross-request", presetId: "preset-1", model: "image-model" })).toBe(true);
            expect(child.getStatus().state?.tasks[0]?.requestId).toBe("cross-request");
        } finally {
            child.dispose();
            parentBridge.dispose();
        }
    });
});
