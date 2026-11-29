import { describe, expect, it } from "vitest";

import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import { HISTORY_LIMIT, emptyHistory, pushSnapshot, redoHistory, snapshotOf, undoHistory } from "../src/workbench/history";

function makeNode(id: string): CanvasNodeData {
    return { id, type: "text", title: id, position: { x: 0, y: 0 }, width: 100, height: 80 };
}

function makeConnection(id: string, fromNodeId: string, toNodeId: string): CanvasConnection {
    return { id, fromNodeId, toNodeId };
}

describe("history log", () => {
    it("push records the previous state and clears the redo branch", () => {
        const first = snapshotOf([makeNode("a")], []);
        const second = snapshotOf([makeNode("a"), makeNode("b")], []);
        const third = snapshotOf([makeNode("a"), makeNode("b"), makeNode("c")], []);

        let log = emptyHistory();
        log = pushSnapshot(log, first);
        log = pushSnapshot(log, second);
        expect(log.past).toEqual([first, second]);
        expect(log.future).toEqual([]);

        const undoResult = undoHistory(log, third)!;
        expect(undoResult.snapshot).toBe(second);
        expect(undoResult.log.future).toEqual([third]);

        const redoResult = redoHistory(undoResult.log, second)!;
        expect(redoResult.snapshot).toBe(third);
        expect(redoResult.log.past).toEqual([first, second]);
    });

    it("keeps at most HISTORY_LIMIT entries", () => {
        let log = emptyHistory();
        const snapshots = Array.from({ length: HISTORY_LIMIT + 10 }, (_, index) => snapshotOf([makeNode(`n${index}`)], []));
        for (const snapshot of snapshots) {
            log = pushSnapshot(log, snapshot);
        }
        expect(log.past.length).toBe(HISTORY_LIMIT);
        expect(log.past[0]).toBe(snapshots[10]);
        expect(log.past[log.past.length - 1]).toBe(snapshots[snapshots.length - 1]);
    });

    it("undo and redo return null at the ends", () => {
        const log = emptyHistory();
        const current = snapshotOf([makeNode("a")], []);
        expect(undoHistory(log, current)).toBeNull();
        expect(redoHistory(log, current)).toBeNull();
    });

    it("redo history is bounded as well", () => {
        let log = emptyHistory();
        const base = snapshotOf([], []);
        log = pushSnapshot(log, base);
        // 连续撤销生成一长串 future。
        let current = snapshotOf([makeNode("a")], []);
        for (let index = 0; index < HISTORY_LIMIT + 5; index += 1) {
            const result = undoHistory(log, snapshotOf([makeNode(`x${index}`)], []));
            if (!result) break;
            log = result.log;
            current = snapshotOf([makeNode(`x${index}`)], []);
        }
        expect(log.future.length).toBeLessThanOrEqual(HISTORY_LIMIT);
        const redoResult = redoHistory(log, current);
        expect(redoResult).not.toBeNull();
    });
});
