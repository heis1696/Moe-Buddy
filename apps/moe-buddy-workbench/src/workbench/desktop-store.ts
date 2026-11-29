// 桌面模式的 UI 镜像：topbar/横幅从这里读取桥状态；桥控制器本身不依赖 React。
import { create } from "zustand";

import type { DesktopBridgeStatus } from "./desktop-bridge";

type DesktopStoreState = {
    active: boolean;
    status: DesktopBridgeStatus | null;
};

export const useDesktopStore = create<DesktopStoreState>(() => ({ active: false, status: null }));

export function publishDesktopStatus(active: boolean, status: DesktopBridgeStatus | null): void {
    useDesktopStore.setState({ active, status });
}

export function isDesktopMode(): boolean {
    if (typeof window === "undefined") return false;
    try {
        return new URLSearchParams(window.location.search).get("desktop") === "1";
    } catch {
        return false;
    }
}

export function desktopStatusText(status: DesktopBridgeStatus | null): string {
    if (!status) return "桌面桥未连接";
    if (status.phase !== "connected") return "桌面桥连接中…";
    if (status.lockedForRecovery) return "需要恢复确认";
    if (status.hostState?.exitBlocked) return "退出确认进行中";
    if (status.opInFlight === "save") return "正在保存…";
    if (status.opInFlight) return "项目操作中…";
    if (status.savedStatus === "saved") return status.hostState?.dirty ? "未保存" : `已保存 ${status.savedFileName ?? ""}`.trim();
    if (status.savedStatus === "cancelled") return "已取消保存";
    if (status.savedStatus === "unknown") return "保存结果未知";
    if (status.savedStatus === "failed") return "保存失败";
    if (status.hostState?.dirty) return "未保存";
    return "已连接";
}
