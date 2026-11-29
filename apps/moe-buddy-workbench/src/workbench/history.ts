// 工作台撤销/重做日志：容量有界（HISTORY_LIMIT 条），只回滚节点与连线。
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

export const HISTORY_LIMIT = 50;

export type WorkbenchSnapshot = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

export type HistoryLog = {
    past: WorkbenchSnapshot[];
    future: WorkbenchSnapshot[];
};

export function emptyHistory(): HistoryLog {
    return { past: [], future: [] };
}

export function snapshotOf(nodes: CanvasNodeData[], connections: CanvasConnection[]): WorkbenchSnapshot {
    return { nodes, connections };
}

export function snapshotsEqual(a: WorkbenchSnapshot, b: WorkbenchSnapshot): boolean {
    return a.nodes === b.nodes && a.connections === b.connections;
}

// 记录一步：丢弃重做分支，压入过去的快照并保持容量上界。
export function pushSnapshot(log: HistoryLog, snapshot: WorkbenchSnapshot): HistoryLog {
    const past = [...log.past.slice(-(HISTORY_LIMIT - 1)), snapshot];
    return { past, future: [] };
}

export function undoHistory(log: HistoryLog, current: WorkbenchSnapshot): { log: HistoryLog; snapshot: WorkbenchSnapshot } | null {
    const previous = log.past[log.past.length - 1];
    if (!previous) return null;
    return {
        log: { past: log.past.slice(0, -1), future: [...log.future, current].slice(-HISTORY_LIMIT) },
        snapshot: previous,
    };
}

export function redoHistory(log: HistoryLog, current: WorkbenchSnapshot): { log: HistoryLog; snapshot: WorkbenchSnapshot } | null {
    const next = log.future[log.future.length - 1];
    if (!next) return null;
    return {
        log: { past: [...log.past, current].slice(-HISTORY_LIMIT), future: log.future.slice(0, -1) },
        snapshot: next,
    };
}
