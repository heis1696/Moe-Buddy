// 桌面桥的 window 接线：仅在 ?desktop=1 时安装。本模块负责契约中子页侧的
// event.source 与本地同源 origin 校验、发送目标精确 origin、卸载清理和主题跟随；
// 协议与会话状态在 desktop-bridge.ts。
import { useThemeStore } from "@/stores/use-theme-store";

import { DesktopBridgeController } from "./desktop-bridge";
import { isDesktopMode, publishDesktopStatus } from "./desktop-store";
import { parentThemeCssVars, type DesktopTheme } from "./desktop-protocol";
import { createProjectDocument, serializeProject } from "./project-format";
import { getToolsController } from "./tools-bridge";
import { setWorkbenchEditGate, useWorkbenchStore } from "./workbench-store";

let controllerRef: DesktopBridgeController | null = null;

export function getDesktopController(): DesktopBridgeController | null {
    return controllerRef;
}

function applyParentTheme(theme: DesktopTheme): void {
    // 桌面主题跟随父页：--h/--cm 是外壳令牌的实际派生源（globals.css 按 data-desktop 消费），
    // 深浅色经 data-theme 与 useThemeStore 同步；只接收应用，不上报，也不被本地切换覆盖。
    document.documentElement.dataset.desktop = "1";
    document.documentElement.dataset.theme = theme.mode;
    for (const [name, value] of Object.entries(parentThemeCssVars(theme))) {
        document.documentElement.style.setProperty(name, value);
    }
    useThemeStore.getState().setTheme(theme.mode);
}

export function setupDesktopBridge(): void {
    if (!isDesktopMode() || controllerRef) return;
    const parentWindow = window.parent;
    const parentOrigin = window.location.origin;
    // 顶层直接打开 ?desktop=1：没有父页桥，保持锁定；不向自身发送或监听消息。
    const hasParent = parentWindow !== window;

    const controller = new DesktopBridgeController({
        transport: {
            post: (message) => {
                if (hasParent) parentWindow.postMessage(message, parentOrigin);
            },
        },
        delegate: {
            notify: (kind, text) => useWorkbenchStore.getState().notify(kind, text),
            toolsEditLocked: () => useWorkbenchStore.getState().toolsEditLocked,
            toolsDiscardable: () => getToolsController()?.discardable() ?? false,
            serializeForSave: () => {
                const state = useWorkbenchStore.getState();
                const document = createProjectDocument({
                    name: state.projectName,
                    viewport: state.viewport,
                    backgroundMode: state.backgroundMode,
                    nodes: state.nodes,
                    connections: state.connections,
                });
                if (!document.ok) return { ok: false, message: document.errors[0]?.message || "项目内容不完整。" };
                const serialized = serializeProject(document.project);
                if (!serialized.ok) return { ok: false, message: serialized.errors[0]?.message || "项目内容不完整。" };
                return { ok: true, text: serialized.text };
            },
            // 宿主 discard 匹配回执后的本地收口：工具围栏存续时由 discardLocalProject
            // 完成丢弃收口（围栏所有者已经 toolsDiscardable 准许），否则等同普通新建。
            resetLocalProject: () => {
                const store = useWorkbenchStore.getState();
                if (store.toolsEditLocked) store.discardLocalProject();
                else store.resetProject();
            },
        },
    });
    controllerRef = controller;

    if (hasParent) {
        const onMessage = (event: MessageEvent) => {
            if (event.source !== parentWindow) return;
            if (event.origin !== parentOrigin) return;
            controller.handleMessage(event.data);
        };
        const onUnload = () => {
            window.removeEventListener("message", onMessage);
            // 卸载只使前端请求失效；宿主侧的未收口记录由父页负责。
            controller.dispose();
        };
        window.addEventListener("message", onMessage);
        window.addEventListener("pagehide", onUnload);
    }

    setWorkbenchEditGate(controller.gate);
    controller.subscribe(() => {
        const status = controller.getStatus();
        publishDesktopStatus(true, status);
        if (status.theme) applyParentTheme(status.theme);
    });
    publishDesktopStatus(true, controller.getStatus());
    controller.start();
}
