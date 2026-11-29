// 顶栏：项目新建/打开/保存、视图、撤销重做、背景模式、深浅色切换。
import { useCallback, useMemo, useRef, useState } from "react";
import { FilePlus2, FolderOpen, Grid3x3, Grip, Maximize, Moon, Redo2, Save, Square, Sun, Undo2, ZoomIn, ZoomOut } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { getDesktopController } from "./desktop-glue";
import { desktopStatusText, useDesktopStore } from "./desktop-store";
import { downloadProjectFile, readProjectFile } from "./project-files";
import { createProjectDocument, parseProject, serializeProject } from "./project-format";
import { verifyProjectMedia } from "./project-media";
import { useWorkbenchStore } from "./workbench-store";

const BACKGROUND_MODES: CanvasBackgroundMode[] = ["lines", "dots", "blank"];

export function TopBar({ hostRef }: { hostRef: React.RefObject<HTMLDivElement | null> }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const themeName = useThemeStore((state) => state.theme);
    const setTheme = useThemeStore((state) => state.setTheme);
    const nodes = useWorkbenchStore((state) => state.nodes);
    const connections = useWorkbenchStore((state) => state.connections);
    const viewport = useWorkbenchStore((state) => state.viewport);
    const backgroundMode = useWorkbenchStore((state) => state.backgroundMode);
    const history = useWorkbenchStore((state) => state.history);
    const projectName = useWorkbenchStore((state) => state.projectName);
    const generationEditLocked = useWorkbenchStore((state) => state.generationEditLocked || state.toolsEditLocked);
    const desktopActive = useDesktopStore((state) => state.active);
    const desktopStatus = useDesktopStore((state) => state.status);
    const openInputRef = useRef<HTMLInputElement>(null);
    const openSequenceRef = useRef(0);
    const [opening, setOpening] = useState(false);

    const zoomBy = (factor: number) => {
        const rect = hostRef.current?.getBoundingClientRect();
        if (!rect) return;
        const current = useWorkbenchStore.getState().viewport;
        const centerX = rect.width / 2;
        const centerY = rect.height / 2;
        const worldX = (centerX - current.x) / current.k;
        const worldY = (centerY - current.y) / current.k;
        const k = Math.min(Math.max(current.k * factor, 0.05), 5);
        useWorkbenchStore.getState().setViewport({ x: centerX - worldX * k, y: centerY - worldY * k, k });
    };

    const resetView = () => {
        const rect = hostRef.current?.getBoundingClientRect();
        if (!rect) return;
        const state = useWorkbenchStore.getState();
        if (!state.nodes.length) {
            state.setViewport({ x: rect.width / 2, y: rect.height / 2, k: 1 });
            return;
        }
        const left = Math.min(...state.nodes.map((node) => node.position.x));
        const top = Math.min(...state.nodes.map((node) => node.position.y));
        const right = Math.max(...state.nodes.map((node) => node.position.x + node.width));
        const bottom = Math.max(...state.nodes.map((node) => node.position.y + node.height));
        const width = Math.max(right - left, 120);
        const height = Math.max(bottom - top, 120);
        const k = Math.min(Math.max(Math.min((rect.width * 0.82) / width, (rect.height * 0.82) / height), 0.05), 1);
        const centerX = (left + right) / 2;
        const centerY = (top + bottom) / 2;
        state.setViewport({ x: rect.width / 2 - centerX * k, y: rect.height / 2 - centerY * k, k });
    };

    const cycleBackground = () => {
        const state = useWorkbenchStore.getState();
        const index = BACKGROUND_MODES.indexOf(state.backgroundMode);
        state.setBackgroundMode(BACKGROUND_MODES[(index + 1) % BACKGROUND_MODES.length]);
    };

    const handleNewProject = useCallback(() => {
        const state = useWorkbenchStore.getState();
        const controller = desktopActive ? getDesktopController() : null;
        if (controller) {
            // 桌面模式：discard 匹配成功回执后才清空本地图/选择/历史。
            if ((state.nodes.length > 0 || state.connections.length > 0) && !window.confirm("新建项目会清空当前画布，是否继续？")) return;
            void controller.runDiscard();
            return;
        }
        if ((state.nodes.length > 0 || state.connections.length > 0) && !window.confirm("新建项目会清空当前画布，是否继续？")) return;
        state.resetProject();
    }, [desktopActive]);

    const handleOpenProject = useCallback(async (file: File | undefined) => {
        if (!file) return;
        const sequence = openSequenceRef.current + 1;
        openSequenceRef.current = sequence;
        const store = useWorkbenchStore.getState();
        const token = store.beginProjectLoad();
        // 整个等待链绑定开始时的编辑代际：验证期间的真实编辑使旧候选过期，不能临提交重取。
        const editEpochAtBegin = store.editEpoch;
        const isCurrent = () => useWorkbenchStore.getState().loadToken === token;
        setOpening(true);
        store.notify("info", "正在打开项目…");
        try {
            const read = await readProjectFile(file);
            if (!isCurrent()) return;
            if (!read.ok) {
                useWorkbenchStore.getState().notify("error", `打开失败：${read.message}`);
                return;
            }
            const parsed = parseProject(read.text);
            if (!parsed.ok) {
                useWorkbenchStore.getState().notify("error", `打开失败：${parsed.errors[0]?.message || "项目格式不正确。"}`);
                return;
            }
            const mediaIssues = await verifyProjectMedia(parsed.project);
            if (!isCurrent()) return;
            if (mediaIssues.length) {
                useWorkbenchStore.getState().notify("error", `打开失败：${mediaIssues[0].message}`);
                return;
            }
            const controller = desktopActive ? getDesktopController() : null;
            if (controller) {
                // 桌面模式：验证后先复验编辑代际，确认替换并经匹配回执后才替换本地图；
                // 过期候选不发送 replace、不假报导入成功。
                const current = useWorkbenchStore.getState();
                if (current.editEpoch !== editEpochAtBegin) {
                    current.notify("warn", "画布已修改，已取消打开该项目。");
                    return;
                }
                if (!window.confirm(`打开项目将替换当前画布内容（${parsed.project.name}），是否继续？`)) return;
                void controller.runReplace(parsed.project.name, () => {
                    const result = useWorkbenchStore.getState().completeProject(token, parsed.project);
                    if (!result.ok) {
                        const latest = useWorkbenchStore.getState();
                        if (result.stale) latest.notify("warn", "画布已修改，旧项目没有替换当前画布。");
                        else latest.notify("error", `打开失败：${result.errors[0]?.message || "项目格式不正确。"}`);
                    }
                });
                return;
            }
            const result = useWorkbenchStore.getState().completeProject(token, parsed.project);
            if (!result.ok) {
                const latest = useWorkbenchStore.getState();
                if (result.stale) latest.notify("warn", "画布已修改，已取消打开该项目。");
                else latest.notify("error", `打开失败：${result.errors[0]?.message || "项目格式不正确。"}`);
            }
        } finally {
            if (openSequenceRef.current === sequence) setOpening(false);
        }
    }, [desktopActive]);

    const handleSaveProject = useCallback(() => {
        const controller = desktopActive ? getDesktopController() : null;
        if (controller) {
            // 桌面模式：由宿主原生另存为写入并以匹配回执为准；浏览器下载不可当作已保存。
            void controller.runSave();
            return;
        }
        const state = useWorkbenchStore.getState();
        const document = createProjectDocument({ name: state.projectName, viewport: state.viewport, backgroundMode: state.backgroundMode, nodes: state.nodes, connections: state.connections });
        if (!document.ok) {
            state.notify("error", `保存失败：${document.errors[0]?.message || "项目内容不完整。"}`);
            return;
        }
        const serialized = serializeProject(document.project);
        if (!serialized.ok) {
            state.notify("error", `保存失败：${serialized.errors[0]?.message || "项目内容不完整。"}`);
            return;
        }
        const fileName = downloadProjectFile(serialized.text, document.project.name);
        state.notify("info", `已发起下载 ${fileName}`);
    }, [desktopActive]);

    const backgroundIcon = useMemo(() => ({ lines: <Grid3x3 className="size-4" />, dots: <Grip className="size-4" />, blank: <Square className="size-4" /> })[backgroundMode], [backgroundMode]);

    return (
        <header className="wb-topbar">
            <div className="wb-topbar-title">
                <span className="wb-topbar-name">创作工作台</span>
                <span className="wb-topbar-project" title={projectName}>
                    {projectName}
                </span>
                <span className="wb-topbar-meta">
                    节点 {nodes.length} · 连线 {connections.length}
                </span>
                {desktopActive ? <span className="wb-topbar-desktop-status">{desktopStatusText(desktopStatus)}</span> : null}
            </div>
            <div className="wb-topbar-actions">
                <button type="button" className="wb-btn" title="新建项目" aria-label="新建项目" disabled={generationEditLocked} onClick={handleNewProject}>
                    <FilePlus2 className="size-4" />
                    <span className="wb-btn-label">新建</span>
                </button>
                <button type="button" className="wb-btn" title="打开本地项目" aria-label="打开本地项目" disabled={opening || generationEditLocked} onClick={() => openInputRef.current?.click()}>
                    <FolderOpen className="size-4" />
                    <span className="wb-btn-label">打开</span>
                </button>
                <button type="button" className="wb-btn" title="保存本地项目" aria-label="保存本地项目" disabled={generationEditLocked} onClick={handleSaveProject}>
                    <Save className="size-4" />
                    <span className="wb-btn-label">保存</span>
                </button>
                <span className="wb-divider" />
                <div className="wb-zoom">
                    <button type="button" className="wb-btn" title="缩小" onClick={() => zoomBy(1 / 1.2)}>
                        <ZoomOut className="size-4" />
                    </button>
                    <button type="button" className="wb-zoom-value" title="重置视图（适配内容）" onClick={resetView}>
                        {Math.round(viewport.k * 100)}%
                    </button>
                    <button type="button" className="wb-btn" title="放大" onClick={() => zoomBy(1.2)}>
                        <ZoomIn className="size-4" />
                    </button>
                    <button type="button" className="wb-btn" title="适配全部内容" onClick={resetView}>
                        <Maximize className="size-4" />
                    </button>
                </div>
                <span className="wb-divider" />
                <button type="button" className="wb-btn" title="撤销（Ctrl+Z）" disabled={!history.past.length || generationEditLocked} onClick={() => useWorkbenchStore.getState().undo()}>
                    <Undo2 className="size-4" />
                </button>
                <button type="button" className="wb-btn" title="重做（Ctrl+Shift+Z）" disabled={!history.future.length || generationEditLocked} onClick={() => useWorkbenchStore.getState().redo()}>
                    <Redo2 className="size-4" />
                </button>
                <span className="wb-divider" />
                <button type="button" className="wb-btn" title={`背景：${backgroundMode === "lines" ? "网格线" : backgroundMode === "dots" ? "点阵" : "空白"}`} onClick={cycleBackground}>
                    {backgroundIcon}
                </button>
                {/* 桌面模式主题跟随父页，不提供本地切换。 */}
                {!desktopActive ? (
                    <button
                        type="button"
                        className="wb-btn"
                        title={themeName === "dark" ? "切换到浅色" : "切换到深色"}
                        onClick={() => setTheme(themeName === "dark" ? "light" : "dark")}
                        style={{ color: theme.toolbar.item }}
                    >
                        {themeName === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
                    </button>
                ) : null}
            </div>
            <input
                ref={openInputRef}
                type="file"
                accept=".json,.moe-workbench.json,application/json"
                className="hidden"
                onChange={(event) => {
                    void handleOpenProject(event.target.files?.[0]);
                    event.target.value = "";
                }}
            />
        </header>
    );
}
