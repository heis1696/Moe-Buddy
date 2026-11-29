// 通用右键菜单：画布空白/节点/连线共用。
import { useEffect, type ReactNode } from "react";

export type MenuItem = {
    key: string;
    label: string;
    icon?: ReactNode;
    danger?: boolean;
    onSelect: () => void;
};

export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
    useEffect(() => {
        const close = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Element && target.closest("[data-workbench-menu]")) return;
            onClose();
        };
        const closeOnKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") onClose();
        };
        window.addEventListener("pointerdown", close);
        window.addEventListener("keydown", closeOnKey);
        return () => {
            window.removeEventListener("pointerdown", close);
            window.removeEventListener("keydown", closeOnKey);
        };
    }, [onClose]);

    const left = Math.min(x, window.innerWidth - 208);
    const top = Math.min(y, window.innerHeight - Math.max(items.length * 34 + 12, 48));

    return (
        <div
            data-workbench-menu
            className="wb-menu fixed z-[80]"
            style={{ left, top }}
            onContextMenu={(event) => event.preventDefault()}
        >
            {items.map((item) => (
                <button
                    key={item.key}
                    type="button"
                    className={`wb-menu-item${item.danger ? " danger" : ""}`}
                    onClick={() => {
                        onClose();
                        item.onSelect();
                    }}
                >
                    {item.icon ? <span className="wb-menu-icon">{item.icon}</span> : null}
                    <span>{item.label}</span>
                </button>
            ))}
        </div>
    );
}
