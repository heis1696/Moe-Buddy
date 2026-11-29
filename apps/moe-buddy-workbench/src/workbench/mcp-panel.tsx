// MCP 面板：默认关闭的单独开关、连接状态与按需展开的连接详情。
// 口令只在用户明确打开「连接详情」并成功读取后显示，收起详情、停用或换代立即清空。
import { useEffect, useState, useSyncExternalStore } from "react";
import { AlertTriangle, ChevronDown, Copy, Link2Off, Plug, RefreshCw, ShieldCheck } from "lucide-react";

import { useDesktopStore } from "./desktop-store";
import { getMcpController, type McpStatus } from "./mcp-bridge";
import { getToolsController } from "./tools-bridge";

const DISCONNECTED: McpStatus = {
    connected: false, state: null, busy: false, controlUnknown: null,
    detailsOpen: false, connection: null, lastFailureCode: null,
};

function useMcpStatus(): McpStatus {
    const controller = getMcpController();
    return useSyncExternalStore(
        (listener) => controller?.subscribe(listener) ?? (() => undefined),
        () => controller?.getStatus() ?? DISCONNECTED,
        () => DISCONNECTED,
    );
}

function useToolsConnected(): boolean {
    const controller = getToolsController();
    return useSyncExternalStore(
        (listener) => controller?.subscribe(listener) ?? (() => undefined),
        () => controller?.getStatus().connected ?? false,
        () => false,
    );
}

export function McpPanel() {
    const [open, setOpen] = useState(false);
    const [working, setWorking] = useState(false);
    const controller = getMcpController();
    const status = useMcpStatus();
    const desktopSession = useDesktopStore((state) => state.status?.session ?? null);
    const state = status.state;
    const enabled = !!state?.enabled;
    const toolsConnected = useToolsConnected();

    useEffect(() => {
        if (controller && desktopSession) void controller.refreshState();
    }, [controller, desktopSession]);

    const run = async (fn: () => Promise<unknown>) => {
        setWorking(true);
        try { await fn(); } finally { setWorking(false); }
    };
    const toggle = () => {
        if (enabled) {
            if (window.confirm("关闭后，本机 MCP 客户端会立即失去口令并无法再提交新的图请求；已提交的修改不会回滚。继续吗？")) {
                void run(() => controller?.stopServer() ?? Promise.resolve(false));
            }
            return;
        }
        void run(() => controller?.startServer() ?? Promise.resolve(false));
    };
    const establishContext = async () => {
        const tools = getToolsController();
        if (!tools) return;
        if (await tools.requestLocalTool("graph")) await controller?.refreshState();
    };
    const copyToken = () => {
        const token = status.connection?.token;
        if (!token) return;
        try { void navigator.clipboard?.writeText(token); } catch { /* 剪贴板不可用时保持口令可见，由用户手动选择。 */ }
    };

    if (!open) {
        return (
            <button type="button" className="wb-mcp-tab" onClick={() => setOpen(true)}>
                <Plug className="size-4" />
                <span>MCP</span>
                <span className={`wb-chip ${enabled ? "warn" : ""}`}>{enabled ? (state?.clientConnected ? "客户端已连接" : "等待连接") : status.connected ? "已关闭" : "未连接"}</span>
            </button>
        );
    }

    return (
        <section className="wb-mcp-panel" aria-label="MCP 连接">
            <header className="wb-assistant-head">
                <div className="flex items-center gap-2">
                    <Plug className="size-4" />
                    <span className="wb-assistant-title">MCP</span>
                    <span className={`wb-chip ${enabled ? "warn" : status.connected ? "" : "warn"}`}>{enabled ? (state?.clientConnected ? "客户端已连接" : "等待连接") : status.connected ? "已关闭" : "未连接"}</span>
                </div>
                <button type="button" className="wb-btn" title="收起" aria-label="收起 MCP" onClick={() => { controller?.hideDetails(); setOpen(false); }}>
                    <ChevronDown className="size-4" />
                </button>
            </header>
            <div className="wb-assistant-body">
                <p>MCP 默认关闭。开启后只向本机 MCP 客户端开放当前画布的摘要与四个图工具；权限固定在此次项目与画布。协作编辑仍独立且默认关闭，修改先出预览。</p>
                {!status.connected ? <p className="wb-assistant-status">MCP 服务需要已连接的桌面工作台。</p> : null}
                {status.connected && !state?.context ? (
                    <div className="wb-assistant-consent on">
                        <p>先读取画布，取得当前项目与画布状态后才能开启。</p>
                        <button type="button" className="wb-btn" disabled={working || !toolsConnected} onClick={() => void run(establishContext)}>读取画布建立上下文</button>
                    </div>
                ) : null}

                <div className="wb-tools-section" role="group" aria-label="MCP 开关">
                    <div className="wb-tools-row">
                        <span className="wb-tools-row-label">本机 MCP 服务</span>
                        <button
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            className="wb-btn"
                            disabled={!status.connected || working || status.busy || !!status.controlUnknown || !state?.context}
                            title={enabled ? "关闭服务并撤回本机口令" : "开启服务并允许本机客户端读取当前画布"}
                            onClick={toggle}
                        >
                            {enabled ? <Link2Off className="size-4" /> : <ShieldCheck className="size-4" />}
                            {enabled ? "已开启" : "已关闭"}
                        </button>
                    </div>
                    {state?.endpoint ? <p className="wb-assistant-status">地址：{state.endpoint}</p> : null}
                    <p className="wb-assistant-status">开启后，客户端可读取画布摘要与节点能力、生成修改预览；应用修改仍需你确认（协作编辑已开启时可直接提交可整体撤销的草稿）。</p>
                    {state?.exitBlocked ? <p className="wb-assistant-code">当前有图工具活动或待确认结果，退出前需要完成处置。</p> : null}
                </div>

                <div className="wb-tools-section" role="group" aria-label="连接状态">
                    <div className="wb-tools-row">
                        <span className="wb-tools-row-label">连接状态</span>
                        <span className={`wb-chip ${enabled ? "warn" : ""}`}>{enabled ? (state?.clientConnected ? "客户端已连接" : "等待客户端") : "未开启"}</span>
                    </div>
                    <p className="wb-assistant-status">处理中的连接 {state?.activeResources ?? 0} 个</p>
                    <div className="wb-tools-row">
                        <button type="button" className="wb-btn" disabled={working || status.busy} onClick={() => void run(() => controller?.refreshState() ?? Promise.resolve(false))}><RefreshCw className="size-4" />读取连接状态</button>
                        {enabled
                            ? <button type="button" className="wb-btn" disabled={working || status.busy} onClick={() => void run(async () => {
                                if (status.detailsOpen) controller?.hideDetails();
                                else await (controller?.openDetails() ?? Promise.resolve(false));
                            })}>{status.detailsOpen ? "收起连接详情" : "连接详情"}</button>
                            : null}
                    </div>
                    {status.controlUnknown ? (
                        <div className="wb-assistant-recovery" role="status">
                            <p><AlertTriangle className="size-3.5" />上次开关结果待确认。读取连接状态核对后即可重新操作，不会自动重发。</p>
                        </div>
                    ) : null}
                    {status.detailsOpen && status.connection ? (
                        <div className="wb-mcp-details" role="group" aria-label="连接详情">
                            <p className="wb-tools-row-label">本机连接详情</p>
                            <p className="wb-assistant-status">地址：{status.connection.endpoint}</p>
                            <p className="wb-assistant-status">服务标识：{status.connection.serverId}</p>
                            <p className="wb-assistant-status">协议版本：{status.connection.protocolVersion}</p>
                            <p className="wb-assistant-status">口令只在此处显示，请勿粘贴到项目、聊天或日志中。</p>
                            <code className="wb-mcp-token">{status.connection.token}</code>
                            <button type="button" className="wb-btn" onClick={copyToken}><Copy className="size-3.5" />复制口令</button>
                        </div>
                    ) : null}
                </div>

                <p className="wb-assistant-status">状态：{enabled ? "服务已开启，口令按需显示" : "服务未开启"} · 换项目或重新载入后需要重新开启 · 关闭立即失效本机口令</p>
            </div>
        </section>
    );
}
