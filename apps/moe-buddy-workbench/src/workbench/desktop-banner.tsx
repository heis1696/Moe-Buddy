// 桌面模式的阻断状态横幅：桥未连接、恢复锁、退出阻断与继续编辑入口。
// 只呈现契约要求的显式处置路径（继续编辑 / 查询状态 / 新建 / 打开导入）；
// 不把重载后丢失的内存图声称为已恢复，也不展示原始错误码。
import { getDesktopController } from "./desktop-glue";
import { useDesktopStore } from "./desktop-store";

export function DesktopBanner() {
    const active = useDesktopStore((state) => state.active);
    const status = useDesktopStore((state) => state.status);
    if (!active) return null;
    if (!status || status.phase !== "connected") {
        return (
            <div className="wb-desktop-banner" role="status">
                <p>桌面桥未连接，画布处于锁定状态，暂不能编辑或保存。</p>
                <span>请从主窗口重新打开工作台。</span>
            </div>
        );
    }
    const controller = () => getDesktopController();
    if (status.lockedForRecovery) {
        const reason = status.hostState?.busy
            ? "上一次保存或项目操作还没有收口，不能自动恢复其结果。"
            : status.savedStatus === "unknown"
              ? "上一次保存或项目操作的结果尚未确认，当前画布已保留。"
              : "上一次会话有未完成的编辑或保存，重新加载后无法自动恢复，当前画布不包含丢失的内容。";
        return (
            <div className="wb-desktop-banner" role="status">
                <p>{reason}</p>
                <div className="wb-desktop-banner-actions">
                    <button type="button" className="wb-btn" disabled={status.continueInFlight} onClick={() => void controller()?.runContinueEditing()}>
                        继续编辑
                    </button>
                    <button type="button" className="wb-btn" onClick={() => void controller()?.refreshState()}>
                        查询状态
                    </button>
                    <button
                        type="button"
                        className="wb-btn"
                        onClick={() => {
                            if (window.confirm("新建空项目会放弃当前未保存的画布内容，是否继续？")) void controller()?.runDiscard();
                        }}
                    >
                        新建空项目
                    </button>
                    <span>或用「打开」导入项目文件。</span>
                </div>
            </div>
        );
    }
    if (status.hostState?.exitBlocked) {
        const waitingForResource = !status.hostState.dirty && !status.hostState.busy;
        return (
            <div className="wb-desktop-banner" role="status">
                <p>{waitingForResource ? "保存窗口或文件操作尚未结束，请完成后再次退出。" : "退出前请保存当前画布，或选择「继续编辑」取消退出。"}</p>
                <div className="wb-desktop-banner-actions">
                    <button type="button" className="wb-btn" disabled={status.continueInFlight} onClick={() => void controller()?.runContinueEditing()}>
                        继续编辑（取消退出提示）
                    </button>
                    <button type="button" className="wb-btn" onClick={() => void controller()?.refreshState()}>
                        查询状态
                    </button>
                    <button type="button" className="wb-btn" disabled={waitingForResource} onClick={() => void controller()?.runSave()}>
                        保存
                    </button>
                    <span>或在主窗口完成退出确认。</span>
                </div>
            </div>
        );
    }
    return null;
}
