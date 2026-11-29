// @vitest-environment jsdom
// 助手模型会话 UI 交错回归：独立发送许可文案与目的地址、选择不一致禁发、
// 发送/取消/确认接线、旧画布回答标识与未知提交不重发。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { AssistantPanel } from "../src/workbench/assistant";
import type { AssistantStatus } from "../src/workbench/assistant-bridge";
import type { AssistantState } from "../src/workbench/assistant-protocol";
import type { ToolsStatus } from "../src/workbench/tools-bridge";
import type { ToolsState } from "../src/workbench/tools-protocol";

const CONTEXT = { projectId: "wp-1", openGeneration: 1, graphVersion: 3 };

const mock = vi.hoisted(() => {
    const assistantListeners = new Set<() => void>();
    const toolsListeners = new Set<() => void>();
    const assistantStatus: { current: unknown } = { current: null };
    const toolsStatus: { current: unknown } = { current: null };
    const assistant = {
        getStatus: () => assistantStatus.current,
        subscribe: (listener: () => void) => { assistantListeners.add(listener); return () => assistantListeners.delete(listener); },
        refreshState: vi.fn(async () => {}),
        ensureContext: vi.fn(async () => true),
        authorize: vi.fn(async () => true),
        revoke: vi.fn(async () => true),
        submit: vi.fn(async () => true),
        cancel: vi.fn(async () => true),
        acknowledge: vi.fn(async () => true),
        resolvePendingSubmits: vi.fn(async () => true),
        abandonPendingSubmit: vi.fn(() => true),
    };
    const tools = {
        getStatus: () => toolsStatus.current,
        subscribe: (listener: () => void) => { toolsListeners.add(listener); return () => toolsListeners.delete(listener); },
        requestLocalTool: vi.fn(async () => true),
        setCollaboration: vi.fn(async () => true),
        approveProposal: vi.fn(async () => true),
        dismissProposal: vi.fn(async () => true),
    };
    return {
        assistant, tools, assistantStatus, toolsStatus,
        publishAssistant: () => assistantListeners.forEach((listener) => listener()),
        publishTools: () => toolsListeners.forEach((listener) => listener()),
    };
});

vi.mock("../src/workbench/assistant-bridge", () => ({ getAssistantController: () => mock.assistant }));
vi.mock("../src/workbench/tools-bridge", () => ({
    getToolsController: () => mock.tools,
    ToolsBridgeController: class {},
}));

function toolsState(overrides: Partial<ToolsState> = {}): ToolsState {
    return {
        revision: 1, documentRevision: 2, documentSession: "sess-ui", context: CONTEXT,
        policyRevision: 1, collaborationAllowed: false, pending: [], proposals: [], delivery: null, outputs: [], exitBlocked: false,
        ...overrides,
    };
}
function toolsStatus(state: ToolsState | null): ToolsStatus {
    return {
        connected: true, state, servingRequestId: null, frozen: false, commitUnknown: false,
        awaitingAck: false, recoveryCandidate: null, graphView: null, nodeTypesView: null, viewStale: false, approvedProposalIds: [],
    };
}
function assistantState(overrides: Partial<AssistantState> = {}): AssistantState {
    return {
        revision: 1, documentRevision: 2, documentSession: "sess-ui", context: CONTEXT, catalogRevision: 4,
        presets: [
            { id: "preset-1", label: "预设一", protocol: "openai-compatible", endpoint: "https://one.test/v1", defaultModel: "model-one", credentialAvailable: true, supported: true },
            { id: "preset-2", label: "预设二", protocol: "openai-compatible", endpoint: "https://two.test/v1", defaultModel: "model-two", credentialAvailable: true, supported: true },
        ],
        bindingRevision: 1, binding: null, runs: [], activeResources: 0, exitBlocked: false,
        ...overrides,
    };
}
function assistantStatus(overrides: Partial<AssistantStatus> = {}): AssistantStatus {
    return { connected: true, state: assistantState(), busy: false, pendingSubmitRequestIds: [], lastFailureCode: null, ...overrides };
}

function renderPanel() {
    render(<AssistantPanel />);
    fireEvent.click(screen.getByRole("button", { name: /助手/ }));
}
function publish(assistantValue: AssistantStatus, toolsValue: ToolsStatus = toolsStatus(toolsState())) {
    mock.assistantStatus.current = assistantValue;
    mock.toolsStatus.current = toolsValue;
    mock.publishAssistant();
    mock.publishTools();
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    publish(assistantStatus(), toolsStatus(toolsState()));
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

it("stays honest when the assistant channel is disconnected", () => {
    publish({ connected: false, state: null, busy: false, pendingSubmitRequestIds: [], lastFailureCode: null }, toolsStatus(null));
    renderPanel();
    expect(screen.getByText(/模型助手需要已连接的桌面工作台/)).toBeTruthy();
    expect((screen.getByRole("combobox") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "发送指令" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/已完成/)).toBeNull();
});

it("only authorizes explicitly after showing the actual destination and send scope", async () => {
    renderPanel();
    expect(screen.getByText(/目的地址：https:\/\/one.test\/v1\/chat\/completions/)).toBeTruthy();
    expect(screen.getByText(/文字、标题、位置、尺寸、规则与连线摘要/)).toBeTruthy();
    expect(screen.getByText(/伙伴聊天、人设或私密记忆/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "单独允许发送" }));
    await tick();
    expect(mock.assistant.authorize).toHaveBeenCalledWith("preset-1", "model-one");
});

it("is sendable only when the selection matches the authorized binding", async () => {
    publish(assistantStatus({
        state: assistantState({
            binding: { context: CONTEXT, presetId: "preset-1", model: "model-one", endpoint: "https://one.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        }),
    }));
    renderPanel();
    expect(screen.getByText("已允许发送")).toBeTruthy();
    expect((screen.getByRole("button", { name: "发送指令" }) as HTMLButtonElement).disabled).toBe(true); // 还没有指令。
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "preset-2" } });
    await tick();
    expect(screen.getByText(/当前预设或模型与已允许的不一致/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "发送指令" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("允许与当前选择不一致")).toBeTruthy();
    expect(screen.getByRole("button", { name: "更新发送允许" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "撤回发送允许" })).toBeTruthy();
});

it("submits the typed instruction and clears it only on success", async () => {
    publish(assistantStatus({
        state: assistantState({
            binding: { context: CONTEXT, presetId: "preset-1", model: "model-one", endpoint: "https://one.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        }),
    }));
    renderPanel();
    const input = screen.getByRole("textbox", { name: "指令" }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "把标题改短" } });
    expect((screen.getByRole("button", { name: "发送指令" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "发送指令" }));
    await tick();
    expect(mock.assistant.submit).toHaveBeenCalledWith("把标题改短", { presetId: "preset-1", model: "model-one" });
    expect(input.value).toBe("");
});

it("renders accepted replies, marks old-canvas answers, and never writes the graph itself", () => {
    publish(assistantStatus({
        state: assistantState({
            runs: [
                { id: "arun-1", requestId: "req-1", revision: 3, source: { ...CONTEXT, graphVersion: 2 }, presetId: "preset-1", model: "model-one", status: "succeeded", delivery: "response_received", resourceBusy: false, acknowledged: false, message: "旧画布的建议", code: null },
                { id: "arun-2", requestId: "req-2", revision: 3, source: { projectId: "wp-other", openGeneration: 1, graphVersion: 1 }, presetId: "preset-1", model: "model-one", status: "succeeded", delivery: "response_received", resourceBusy: false, acknowledged: false, message: "别的项目", code: null },
            ],
        }),
    }));
    renderPanel();
    expect(screen.getByText("旧画布的建议")).toBeTruthy();
    expect(screen.getByText(/基于较早的画布版本/)).toBeTruthy();
    expect(screen.getByText(/来自其他项目或已切换的画布/)).toBeTruthy();
    expect(screen.getByText(/生成与素材采用仍走生成入口/)).toBeTruthy();
});

it("cancels an active run and acknowledges an unknown run only explicitly", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    publish(assistantStatus({
        state: assistantState({
            runs: [
                { id: "arun-1", requestId: "req-1", revision: 1, source: null, presetId: "preset-1", model: "model-one", status: "running", delivery: "not_sent", resourceBusy: true, acknowledged: false, message: null, code: null },
                { id: "arun-2", requestId: "req-2", revision: 2, source: null, presetId: "preset-1", model: "model-one", status: "unknown", delivery: "unconfirmed", resourceBusy: false, acknowledged: false, message: null, code: "transport_unknown" },
            ],
        }),
    }));
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "停止后续请求" }));
    await tick();
    expect(mock.assistant.cancel).toHaveBeenCalledWith("arun-1");
    fireEvent.click(screen.getByRole("button", { name: "清除关注" }));
    expect(confirmSpy).toHaveBeenCalled();
    await tick();
    expect(mock.assistant.acknowledge).toHaveBeenCalledWith("arun-2");
    confirmSpy.mockRestore();
});

it("shows pending submit confirmations, blocks resend and offers a state read", async () => {
    publish(assistantStatus({
        state: assistantState({
            binding: { context: CONTEXT, presetId: "preset-1", model: "model-one", endpoint: "https://one.test/v1/chat/completions", catalogRevision: 4, transmissionAllowed: true },
        }),
        pendingSubmitRequestIds: ["req-unknown"],
    }));
    renderPanel();
    expect(screen.getByText(/提交结果待确认/)).toBeTruthy();
    expect(screen.getByText(/req-unknown/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "指令" }), { target: { value: "新指令" } });
    expect((screen.getByRole("button", { name: "发送指令" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "读取状态核对" }));
    await tick();
    expect(mock.assistant.resolvePendingSubmits).toHaveBeenCalled();
    expect(mock.assistant.submit).not.toHaveBeenCalled();
});

it("establishes a missing initial context through the shared tools fence", async () => {
    publish(assistantStatus({ state: assistantState({ context: null }) }));
    renderPanel();
    expect(screen.getByText(/当前项目还没有可同步的画布/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "读取画布建立上下文" }));
    await tick();
    expect(mock.assistant.ensureContext).toHaveBeenCalled();
});
