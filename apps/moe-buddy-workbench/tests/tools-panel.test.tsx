// @vitest-environment jsdom
// 助手区 UI 回归：真实状态呈现、协作开关与查看入口接真实控制器方法、
// 提案应用/放弃、预留态不可重复应用、遮罩上的恢复与明确丢弃入口。
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { AssistantPanel, ToolsLockOverlay } from "../src/workbench/assistant";
import { useWorkbenchStore } from "../src/workbench/workbench-store";
import type { ToolsStatus } from "../src/workbench/tools-bridge";
import type { ToolsState } from "../src/workbench/tools-protocol";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const mock = vi.hoisted(() => {
    const status: { current: ToolsStatus } = {
        current: {
            connected: false, state: null, servingRequestId: null, frozen: false, commitUnknown: false,
            awaitingAck: false, recoveryCandidate: null, graphView: null, nodeTypesView: null, viewStale: false, approvedProposalIds: [],
        },
    };
    const controller = {
        getStatus: () => status.current,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        requestLocalTool: vi.fn(async () => true),
        setCollaboration: vi.fn(async () => true),
        approveProposal: vi.fn(async () => true),
        dismissProposal: vi.fn(async () => true),
        resolveUnknown: vi.fn(async () => true),
        recoverDelivery: vi.fn(async () => true),
        discardRecovery: vi.fn(async () => true),
        discardable: vi.fn(() => true),
        chooseRecoveredProject: vi.fn(() => true),
    };
    const listeners = new Set<() => void>();
    return { status, controller, publish: () => listeners.forEach((listener) => listener()) };
});

vi.mock("../src/workbench/tools-bridge", () => ({
    getToolsController: () => mock.controller,
}));

function setState(overrides: Partial<ToolsState>) {
    mock.status.current = {
        ...mock.status.current,
        connected: true,
        state: {
            revision: 1, documentRevision: 2, documentSession: "s", context: { projectId: "p", openGeneration: 1, graphVersion: 1 },
            policyRevision: 1, collaborationAllowed: false, pending: [], proposals: [], delivery: null, outputs: [], exitBlocked: false,
            ...overrides,
        },
    };
    mock.publish();
}

function baseStatus(overrides: Partial<ToolsStatus> = {}): ToolsStatus {
    return {
        connected: false, state: null, servingRequestId: null, frozen: false, commitUnknown: false,
        awaitingAck: false, recoveryCandidate: null, graphView: null, nodeTypesView: null, viewStale: false, approvedProposalIds: [],
        ...overrides,
    };
}

afterEach(() => {
    cleanup();
    useWorkbenchStore.getState().setToolsEditLock(false);
    mock.status.current = baseStatus();
    vi.clearAllMocks();
    mock.publish();
});

it("shows the honest disconnected state before the desktop bridge exists", () => {
    render(<AssistantPanel />);
    fireEvent.click(screen.getByRole("button", { name: /助手/ }));
    expect(screen.getByText(/模型助手需要已连接的桌面工作台/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看画布" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: /已关闭|已开启/ }).hasAttribute("disabled")).toBe(true);
    expect((screen.getByRole("button", { name: "发送指令" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/模型对话与 MCP 设置将在后续接入/)).toBeNull();
});

it("wires view and collaboration entries to the controller", async () => {
    setState({});
    render(<AssistantPanel />);
    fireEvent.click(screen.getByRole("button", { name: /助手/ }));
    fireEvent.click(screen.getByRole("button", { name: "查看画布" }));
    await tick();
    expect(mock.controller.requestLocalTool).toHaveBeenCalledWith("graph");
    fireEvent.click(screen.getByRole("button", { name: "节点能力" }));
    await tick();
    expect(mock.controller.requestLocalTool).toHaveBeenCalledWith("nodeTypes");
    fireEvent.click(screen.getByRole("button", { name: "已关闭" }));
    await tick();
    expect(mock.controller.setCollaboration).toHaveBeenCalledWith(true);
});

it("renders proposals with apply/dismiss and blocks re-apply after reservation", async () => {
    setState({
        proposals: [{ id: "prop-1", requestId: "req-0", batchId: "batch-0", context: { projectId: "p", openGeneration: 1, graphVersion: 1 }, origin: "assistant", patch: { updateNodes: [{ id: "text-1", title: "改标题" }], addConnections: [] } }],
    });
    render(<AssistantPanel />);
    fireEvent.click(screen.getByRole("button", { name: /助手/ }));
    expect(screen.getByText(/更新 1 个节点/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "应用这组修改" }));
    await tick();
    expect(mock.controller.approveProposal).toHaveBeenCalledWith("prop-1");
    // 预留态：面板显示等待提示，不再提供应用按钮。
    setState({ proposals: [{ id: "prop-1", requestId: "req-0", batchId: "batch-0", context: { projectId: "p", openGeneration: 1, graphVersion: 1 }, origin: "assistant", patch: { updateNodes: [{ id: "text-1", title: "改标题" }] } }] });
    mock.status.current = { ...mock.status.current, approvedProposalIds: ["prop-1"] };
    mock.publish();
    await tick();
    expect(screen.getByText("已请求应用，等待执行")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "应用这组修改" })).toBeNull();
    // 批准预留后提案已被消费：放弃入口禁用，避免与应用请求竞争。
    expect((screen.getByRole("button", { name: "放弃" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mock.controller.dismissProposal).not.toHaveBeenCalled();
});

it("dismisses an unreserved proposal from the panel", async () => {
    setState({
        proposals: [{ id: "prop-2", requestId: "req-0", batchId: "batch-0", context: { projectId: "p", openGeneration: 1, graphVersion: 1 }, origin: "mcp", patch: { removeNodeIds: ["text-1"] } }],
    });
    render(<AssistantPanel />);
    fireEvent.click(screen.getByRole("button", { name: /助手/ }));
    fireEvent.click(screen.getByRole("button", { name: "放弃" }));
    await tick();
    expect(mock.controller.dismissProposal).toHaveBeenCalledWith("prop-2");
});

it("keeps recovery and discard entries operable on the lock overlay", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    useWorkbenchStore.getState().setToolsEditLock(true);
    mock.status.current = baseStatus({ connected: true, frozen: true, commitUnknown: true });
    setState({ delivery: { requestId: "req-1", batchId: "batch-1", context: { projectId: "p", openGeneration: 1, graphVersion: 1 } } });
    render(<ToolsLockOverlay />);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "读取状态" }));
    await tick();
    expect(mock.controller.resolveUnknown).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "读取已提交记录" }));
    await tick();
    expect(mock.controller.recoverDelivery).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "新建空项目（放弃恢复）" }));
    expect(confirmSpy).toHaveBeenCalled();
    expect(mock.controller.discardRecovery).toHaveBeenCalled();
    // 恢复候选出现后提供确认入口。
    mock.status.current = { ...mock.status.current, recoveryCandidate: { requestId: "req-1", context: { projectId: "p", openGeneration: 1, graphVersion: 1 }, projectJson: "{}", beforeProjectJson: "{}" } };
    mock.publish();
    await tick();
    fireEvent.click(screen.getByRole("button", { name: "确认恢复已提交的图" }));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(mock.controller.chooseRecoveredProject).toHaveBeenCalled();
    confirmSpy.mockRestore();
});

it("shows a plain busy overlay while a request is being served without lock entries", () => {
    useWorkbenchStore.getState().setToolsEditLock(true);
    mock.status.current = baseStatus({ connected: true, frozen: true, servingRequestId: "req-1" });
    mock.publish();
    render(<ToolsLockOverlay />);
    expect(screen.getByText(/正在按同步围栏服务图工具请求/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "读取状态" })).toBeNull();
});
