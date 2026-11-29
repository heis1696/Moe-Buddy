// @vitest-environment jsdom
// MCP 面板 UI 回归：默认关闭、单独开关、连接详情按需显示口令、停用清缓存与未知开关提示。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { McpPanel } from "../src/workbench/mcp-panel";
import type { McpStatus } from "../src/workbench/mcp-bridge";
import type { McpConnection, McpState } from "../src/workbench/mcp-protocol";

const CONTEXT = { projectId: "wp-1", openGeneration: 1, graphVersion: 3 };
const TOKEN = "a".repeat(64);

const mock = vi.hoisted(() => {
    const mcpListeners = new Set<() => void>();
    const mcpStatus: { current: unknown } = { current: null };
    const toolsStatus: { current: unknown } = { current: null };
    const mcp = {
        getStatus: () => mcpStatus.current,
        subscribe: (listener: () => void) => { mcpListeners.add(listener); return () => mcpListeners.delete(listener); },
        refreshState: vi.fn(async () => {}),
        startServer: vi.fn(async () => true),
        stopServer: vi.fn(async () => true),
        openDetails: vi.fn(async () => true),
        hideDetails: vi.fn(),
    };
    const tools = {
        getStatus: () => toolsStatus.current,
        subscribe: () => () => {},
        requestLocalTool: vi.fn(async () => true),
    };
    return { mcp, tools, mcpStatus, toolsStatus, publish: () => mcpListeners.forEach((listener) => listener()) };
});

vi.mock("../src/workbench/mcp-bridge", () => ({ getMcpController: () => mock.mcp }));
vi.mock("../src/workbench/tools-bridge", () => ({ getToolsController: () => mock.tools, ToolsBridgeController: class {} }));

function mcpState(overrides: Partial<McpState> = {}): McpState {
    return {
        revision: 1, controlRevision: 1, documentRevision: 2, documentSession: "sess-ui", context: CONTEXT,
        enabled: false, serverId: null, endpoint: null, clientConnected: false, activeResources: 0, exitBlocked: false,
        ...overrides,
    };
}
const enabledState = (controlRevision = 2) => mcpState({ revision: 2, controlRevision, enabled: true, serverId: "srv-1", endpoint: "127.0.0.1:39201" });
function connection(): McpConnection {
    return { serverId: "srv-1", endpoint: "127.0.0.1:39201", token: TOKEN, protocolVersion: "2025-03-26" };
}
function status(overrides: Partial<McpStatus> = {}): McpStatus {
    return {
        connected: true, state: mcpState(), busy: false, controlUnknown: null,
        detailsOpen: false, connection: null, lastFailureCode: null,
        ...overrides,
    };
}
function publish(mcpValue: McpStatus, toolsConnected = true) {
    mock.mcpStatus.current = mcpValue;
    mock.toolsStatus.current = { connected: toolsConnected };
    mock.publish();
}
function renderPanel() {
    render(<McpPanel />);
    fireEvent.click(screen.getByRole("button", { name: /MCP/ }));
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => { publish(status()); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("is closed by default and honest when the channel is unavailable", () => {
    publish({ ...status(), connected: false, state: null });
    renderPanel();
    expect(screen.getByText(/MCP 服务需要已连接的桌面工作台/)).toBeTruthy();
    const toggle = screen.getByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.hasAttribute("disabled")).toBe(true);
});

it("starts and stops through the explicit switch with the current state", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderPanel();
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("switch"));
    await tick();
    expect(mock.mcp.startServer).toHaveBeenCalledTimes(1);

    publish(status({ state: enabledState() }));
    await tick();
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/127\.0\.0\.1:39201/)).toBeTruthy();
    fireEvent.click(screen.getByRole("switch"));
    expect(confirmSpy).toHaveBeenCalled();
    await tick();
    expect(mock.mcp.stopServer).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
});

it("reads the canvas first when no context exists", async () => {
    publish(status({ state: mcpState({ context: null }) }));
    renderPanel();
    expect(screen.getByRole("switch").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "读取画布建立上下文" }));
    await tick();
    expect(mock.tools.requestLocalTool).toHaveBeenCalledWith("graph");
    expect(mock.mcp.refreshState).toHaveBeenCalled();
});

it("keeps the start switch available when other work blocks application exit", async () => {
    publish(status({ state: mcpState({ exitBlocked: true }) }));
    renderPanel();
    expect(screen.getByText(/退出前需要完成处置/)).toBeTruthy();
    const toggle = screen.getByRole("switch");
    expect(toggle.hasAttribute("disabled")).toBe(false);
    fireEvent.click(toggle);
    await tick();
    expect(mock.mcp.startServer).toHaveBeenCalledTimes(1);
});

it("shows the token only after the user explicitly opens connection details", async () => {
    publish(status({ state: enabledState() }));
    renderPanel();
    expect(screen.queryByText(TOKEN)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "连接详情" }));
    await tick();
    expect(mock.mcp.openDetails).toHaveBeenCalled();

    publish(status({
        state: enabledState(), detailsOpen: true, connection: connection(),
    }));
    await tick();
    expect(screen.getByText(TOKEN)).toBeTruthy();
    expect(screen.getByText(/2025-03-26/)).toBeTruthy();
    expect(screen.getByText(/口令只在此处显示/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "收起连接详情" }));
    await tick();
    expect(mock.mcp.hideDetails).toHaveBeenCalled();
    publish(status({ state: enabledState() }));
    await tick();
    expect(screen.queryByText(TOKEN)).toBeNull();
});

it("never shows a token in the resting state even if the server is enabled", () => {
    publish(status({ state: enabledState() }));
    renderPanel();
    expect(screen.queryByText(TOKEN)).toBeNull();
    expect(screen.queryByLabelText("连接详情")).toBeNull();
    expect(screen.getByText(/口令按需显示/)).toBeTruthy();
});

it("shows an unknown-switch notice and offers a bounded state read", async () => {
    publish(status({ state: enabledState(), controlUnknown: { operation: "start", controlRevision: 1 } }));
    renderPanel();
    expect(screen.getByText(/上次开关结果待确认/)).toBeTruthy();
    expect(screen.getByRole("switch").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "读取连接状态" }));
    await tick();
    expect(mock.mcp.refreshState).toHaveBeenCalled();
});
