// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GenerationPanel } from "../src/workbench/generation-panel";
import { useDesktopStore } from "../src/workbench/desktop-store";
import { useWorkbenchStore } from "../src/workbench/workbench-store";
import type { DesktopBridgeStatus } from "../src/workbench/desktop-bridge";

const mock = vi.hoisted(() => ({
    refresh: vi.fn(),
    status: { connected: false, state: null, preview: null, adoptionUnknown: true,
        recoveryProject: null, recoveryContext: null, recoveryDocumentRevision: null,
        recoveryStamp: null, unknownRequestId: null, busy: false },
}));
vi.mock("../src/workbench/generation-bridge", () => ({
    getGenerationController: () => ({ getStatus: () => mock.status, subscribe: () => () => undefined, refreshState: mock.refresh }),
}));

afterEach(() => {
    cleanup();
    useWorkbenchStore.getState().setGenerationEditLock(false);
    useDesktopStore.setState({ active: false, status: null });
    mock.refresh.mockClear();
});

it("allows an explicit task-state read while generation is disconnected and adoption is locked", () => {
    useDesktopStore.setState({ active: true, status: { phase: "connected", session: "panel-session" } as DesktopBridgeStatus });
    useWorkbenchStore.getState().setGenerationEditLock(true);
    render(<GenerationPanel />);
    fireEvent.click(screen.getByRole("button", { name: /生成/ }));
    mock.refresh.mockClear();
    const read = screen.getByRole("button", { name: "读取任务状态" }) as HTMLButtonElement;
    expect(read.disabled).toBe(false);
    fireEvent.click(read);
    expect(mock.refresh).toHaveBeenCalledTimes(1);
    expect(useWorkbenchStore.getState().generationEditLocked).toBe(true);
});
