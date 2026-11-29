import { useEffect, useRef } from "react";

import { useThemeStore } from "@/stores/use-theme-store";
import { AssistantPanel, ToolsLockOverlay } from "./workbench/assistant";
import { DesktopBanner } from "./workbench/desktop-banner";
import { InspectorPanel } from "./workbench/inspector";
import { GenerationPanel } from "./workbench/generation-panel";
import { McpPanel } from "./workbench/mcp-panel";
import { NoticeBar } from "./workbench/notice";
import { TopBar } from "./workbench/topbar";
import { useWorkbenchStore } from "./workbench/workbench-store";
import { WorkbenchCanvas } from "./workbench/workbench-canvas";

function EmptyCanvasHint() {
    const nodeCount = useWorkbenchStore((state) => state.nodes.length);
    if (nodeCount > 0) return null;
    return (
        <div className="wb-empty-canvas" aria-hidden="true">
            <p>右键画布添加图片、视频、文本或角色动作规则</p>
            <span>也可以打开一个本地项目继续</span>
        </div>
    );
}

export function App() {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const theme = useThemeStore((state) => state.theme);
    const generationEditLocked = useWorkbenchStore((state) => state.generationEditLocked);
    const toolsEditLocked = useWorkbenchStore((state) => state.toolsEditLocked);

    useEffect(() => {
        document.documentElement.dataset.theme = theme;
    }, [theme]);

    useEffect(() => {
        if (!generationEditLocked) return;
        const active = document.activeElement;
        if (active instanceof HTMLElement && !active.closest(".wb-generation-panel")) active.blur();
    }, [generationEditLocked]);

    useEffect(() => {
        if (!toolsEditLocked) return;
        // 工具围栏期间移走画布焦点；遮罩上的恢复/丢弃入口仍可键盘操作。
        const active = document.activeElement;
        if (active instanceof HTMLElement && !active.closest(".wb-tools-overlay") && !active.closest(".wb-assistant-panel")) active.blur();
    }, [toolsEditLocked]);

    return (
        <div className="wb-app">
            <TopBar hostRef={hostRef} />
            <DesktopBanner />
            <div className="wb-main">
                <div className="wb-canvas-area">
                    <WorkbenchCanvas hostRef={hostRef} />
                    <EmptyCanvasHint />
                    <AssistantPanel />
                    <McpPanel />
                    <GenerationPanel />
                </div>
                <InspectorPanel />
                {generationEditLocked ? <div className="wb-generation-lock-shield" aria-hidden="true" /> : null}
                {toolsEditLocked ? <ToolsLockOverlay /> : null}
            </div>
            <NoticeBar />
        </div>
    );
}
