// 本地状态提示条：保存/打开/素材导入的结果与错误；不使用遥测或网络上报。
import { useEffect } from "react";
import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";

import { useWorkbenchStore } from "./workbench-store";

export function NoticeBar() {
    const notice = useWorkbenchStore((state) => state.notice);
    const dismissNotice = useWorkbenchStore((state) => state.dismissNotice);

    useEffect(() => {
        if (!notice) return;
        const id = notice.id;
        const timer = window.setTimeout(() => dismissNotice(id), 5_000);
        return () => window.clearTimeout(timer);
    }, [dismissNotice, notice]);

    if (!notice) return null;
    const Icon = notice.kind === "error" ? AlertTriangle : notice.kind === "warn" ? AlertTriangle : notice.kind === "info" ? Info : CheckCircle2;

    return (
        <div className={`wb-notice ${notice.kind}`} role="status" aria-live="polite">
            <Icon className="size-4 shrink-0" />
            <span className="wb-notice-text">{notice.text}</span>
            <button type="button" className="wb-notice-close" aria-label="关闭提示" onClick={() => dismissNotice(notice.id)}>
                <X className="size-3.5" />
            </button>
        </div>
    );
}
