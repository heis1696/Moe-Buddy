// 工作台画布状态：节点/连线/视口/选择与有界撤销重做。
// 结算规则：
// - 连续输入（标题/文本/参数）按 600ms 静默合并，离散操作、undo/redo、项目切换前先结算；
// - 拖动/缩放用手势包裹，手势结束压入一条整组历史；
// - 打开/新建项目会取消所有未结算计时器并递增代际，旧读取和旧计时器不能写入新项目。
import { create } from "zustand";
import { normalizeConnection } from "@/lib/canvas/canvas-node-geometry";
import { createCanvasNode } from "@/lib/canvas/canvas-node-factory";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId, type ConnectionHandle, type Position, type ViewportTransform } from "@/types/canvas";
import { applyWorkbenchGraphPatch, type GraphPatch, type GraphPatchResult } from "./graph-api";
import { CONTROL_CHARS, validateWorkbenchGraph } from "./graph-validation";
import { makeIssue, type WorkbenchIssue } from "./issues";
import { duplicateNodes, withoutNodes } from "./node-actions";
import { parseProject, validateProjectDocument, type WorkbenchProject } from "./project-format";
import { RULE_NODE_TYPE, createCharacterActionRuleNode, validateCharacterActionRule } from "./rule-node";
import { WORKBENCH_LIMITS } from "./limits";
import { emptyHistory, pushSnapshot, redoHistory, snapshotOf, snapshotsEqual, undoHistory, type HistoryLog, type WorkbenchSnapshot } from "./history";

const EDIT_COMMIT_DELAY_MS = 600;

// —— 桌面编辑门（W2a）——
// 浏览器模式 gate 为 null，所有改动直接放行；桌面模式由 desktop-bridge 安装：
// 未取得 begin_edit 租约前捕获类型化意图（连续输入/手势按 key 合并），确认后同步重放。
export type WorkbenchEditIntent = {
    /** 连续输入/手势的合并键；null 表示离散意图，按序排队。 */
    key: string | null;
    label: string;
    /** 捕获时的项目与编辑代际，用于诊断与异步候选比对。 */
    projectEpoch: number;
    editEpoch: number;
    /** 门控冻结窗口内图不会变，重放只复验项目代际；目标有效性与图校验由动作内部复验。 */
    replay: () => void;
};

export type WorkbenchEditGate = {
    admit: (intent: WorkbenchEditIntent) => "allow" | "defer" | "deny";
    /** 手势结束/取消时丢弃尚未握手的动作，不重放迟到手势。 */
    cancelGestureIntents: () => void;
    /** 项目切换/清空时丢弃全部待握手意图。 */
    resetCaptured: () => void;
    /** 候选撤回到已提交值时按字段 key 丢弃待握手意图，旧值不得在租约到达后重放。 */
    dropPending: (key: string) => void;
};

let editGate: WorkbenchEditGate | null = null;

export function setWorkbenchEditGate(gate: WorkbenchEditGate | null): void {
    editGate = gate;
}

let generationEditLocked = false;
// 工具围栏按所有者记账：工具服务围栏、待交付恢复与旧版单开关互不相认，
// 只有安装同一所有者令牌的代码才能解除自己的冻结（docs/GATEWAY.md W2c 修订 2）。
const toolsFreezeOwners = new Set<string>();

function toolsLockedNow(): boolean {
    return toolsFreezeOwners.size > 0;
}

// 旧版单开关垫片：既有调用方（测试与旧入口）固定使用 "legacy" 所有者令牌，
// 与工具服务围栏所有者互不相认。
function setToolsLockShim(locked: boolean): void {
    if (locked) toolsFreezeOwners.add("legacy");
    else toolsFreezeOwners.delete("legacy");
}

function valueEquals(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    try {
        return JSON.stringify(a) === JSON.stringify(b);
    } catch {
        return false;
    }
}

// —— 连续输入/手势候选的硬预算校验（审码判官第三轮）——
// 候选在取得编辑许可与提交之前走与项目校验同一组上限；输入框 maxlength 只是界面约束，
// 不是提交依据。超限拒绝不改图、不握手、不进历史。
function contentCandidateIssue(content: unknown): WorkbenchIssue | null {
    if (typeof content !== "string") return makeIssue("invalid-field", "metadata.content", "必须是文本。");
    if (content.length > WORKBENCH_LIMITS.maxTextContentLength) {
        return makeIssue("too-long", "metadata.content", `长度不能超过 ${WORKBENCH_LIMITS.maxTextContentLength} 个字符。`);
    }
    return null;
}

function titleCandidateIssue(title: unknown): WorkbenchIssue | null {
    if (typeof title !== "string") return makeIssue("invalid-field", "title", "必须是文本。");
    if (title.length > WORKBENCH_LIMITS.maxTitleLength) {
        return makeIssue("too-long", "title", `长度不能超过 ${WORKBENCH_LIMITS.maxTitleLength} 个字符。`);
    }
    if (CONTROL_CHARS.test(title)) return makeIssue("invalid-field", "title", "不能包含控制字符。");
    return null;
}

function metadataPatchCandidateIssues(nodeType: string, patch: Partial<CanvasNodeMetadata>): WorkbenchIssue[] {
    const issues: WorkbenchIssue[] = [];
    if (patch.content !== undefined) {
        const issue = contentCandidateIssue(patch.content);
        if (issue) issues.push(issue);
    }
    if (patch.fontSize !== undefined) {
        if (nodeType === RULE_NODE_TYPE) issues.push(makeIssue("invalid-field", "metadata.fontSize", "规则节点不支持该字段。"));
        else if (typeof patch.fontSize !== "number" || !Number.isInteger(patch.fontSize) || patch.fontSize < 8 || patch.fontSize > 96) {
            issues.push(makeIssue("invalid-number", "metadata.fontSize", "必须是 8 到 96 的整数。"));
        }
    }
    if (patch.rule !== undefined) {
        if (nodeType !== RULE_NODE_TYPE) issues.push(makeIssue("invalid-field", "metadata.rule", "该节点类型不支持规则字段。"));
        else issues.push(...validateCharacterActionRule(patch.rule, "metadata.rule"));
    }
    return issues;
}

function positionInBudget(x: number, y: number): boolean {
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= WORKBENCH_LIMITS.maxCoordinate && Math.abs(y) <= WORKBENCH_LIMITS.maxCoordinate;
}

// 节点/连线对象按不可变方式更新：逐位引用比较即可判断图内容是否真的变化。
function sameGraphContent(a: { nodes: CanvasNodeData[]; connections: CanvasConnection[] }, b: { nodes: CanvasNodeData[]; connections: CanvasConnection[] }): boolean {
    return (
        a.nodes.length === b.nodes.length &&
        a.connections.length === b.connections.length &&
        a.nodes.every((node, index) => node === b.nodes[index]) &&
        a.connections.every((connection, index) => connection === b.connections[index])
    );
}

export type WorkbenchNotice = {
    id: number;
    kind: "info" | "warn" | "error";
    text: string;
};

export type ProjectLoadResult = { ok: true; project: WorkbenchProject } | { ok: false; stale?: boolean; errors: WorkbenchIssue[] };
export type ToolsInstallationId = { requestId: string; batchId: string; documentRevision: number; session: string };

type WorkbenchState = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    viewport: ViewportTransform;
    backgroundMode: CanvasBackgroundMode;
    selectedNodeIds: Set<string>;
    selectedConnectionId: string | null;
    history: HistoryLog;
    projectName: string;
    projectEpoch: number;
    loadToken: number;
    /** 随每次实际图修改推进的编辑代际；异步导入候选据此失效，不能只看 projectEpoch。 */
    editEpoch: number;
    /** beginProjectLoad 时刻的编辑代际；完成时必须仍与 editEpoch 一致，真实编辑使旧导入候选过期。 */
    loadEditEpoch: number;
    notice: WorkbenchNotice | null;
    generationEditLocked: boolean;
    toolsEditLocked: boolean;

    setViewport: (viewport: ViewportTransform) => void;
    setBackgroundMode: (mode: CanvasBackgroundMode) => void;

    selectNodes: (ids: Set<string>) => void;
    selectConnection: (id: string | null) => void;
    clearSelection: () => void;

    addNodeAt: (type: Extract<CanvasNodeTypeId, CanvasNodeType>, worldPosition: Position) => CanvasNodeData | null;
    addRuleNodeAt: (worldPosition: Position) => CanvasNodeData | null;
    addMediaNode: (node: CanvasNodeData) => boolean;
    addMediaNodeIfCurrent: (epoch: number, loadToken: number, editEpoch: number, node: CanvasNodeData) => boolean;
    moveNodesBy: (originPositions: ReadonlyMap<string, Position>, dx: number, dy: number) => void;
    updateNodeRect: (id: string, width: number, height: number, position?: Position) => void;
    updateNodeContent: (id: string, content: string) => boolean;
    updateNodeMetadata: (id: string, patch: Partial<CanvasNodeMetadata>) => boolean;
    renameNode: (id: string, title: string) => boolean;

    duplicateSelection: () => void;
    /** 按捕获时固定的目标复制；重放不再读取最新 selection。 */
    duplicateSelectionTargets: (targetIds: ReadonlySet<string>) => void;
    deleteSelection: () => void;
    /** 按捕获时固定的目标删除；重放不再读取最新 selection。 */
    deleteSelectionTargets: (targetNodeIds: ReadonlySet<string>, targetConnectionId: string | null) => void;
    deleteNode: (id: string) => void;
    deleteConnection: (id: string) => void;
    connectNodes: (current: ConnectionHandle, targetNodeId: string) => boolean;
    applyGraphPatch: (patch: GraphPatch) => GraphPatchResult;

    beginGesture: () => void;
    endGesture: () => void;
    undo: () => void;
    redo: () => void;

    notify: (kind: WorkbenchNotice["kind"], text: string) => void;
    dismissNotice: (id: number) => void;
    beginProjectLoad: () => number;
    completeProject: (token: number, project: WorkbenchProject) => ProjectLoadResult;
    completeProjectText: (token: number, text: string) => ProjectLoadResult;
    resetProject: () => void;
    applyGenerationProject: (text: string) => boolean;
    setGenerationEditLock: (locked: boolean) => void;
    setToolsEditLock: (locked: boolean) => void;
    /** 按所有者令牌安装工具服务围栏；同一所有者重复安装返回 false。 */
    acquireToolsFreeze: (owner: string) => boolean;
    /** 只解除同一所有者令牌的冻结；不同所有者不能互相解锁。 */
    releaseToolsFreeze: (owner: string) => boolean;
    /** 工具服务前结算连续输入与进行中手势，冻结序列化前调用。 */
    settlePendingInput: () => void;
    /** 工具交付安装（仅围栏持有期内）：beforeJson 为这一批整组撤销的基线。 */
    applyToolsDelivery: (beforeJson: string, afterJson: string, installation?: ToolsInstallationId) => boolean;
    /** 宿主 discard 匹配回执后的丢弃收口，绕过工具冻结。 */
    discardLocalProject: () => void;
};

// 手势基线与连续输入基线/计时器不参与渲染，放模块层。
let gestureBase: WorkbenchSnapshot | null = null;
let gestureEpoch = -1;
let editBase: WorkbenchSnapshot | null = null;
let editEpoch = -1;
let editTimer: ReturnType<typeof setTimeout> | null = null;

export const useWorkbenchStore = create<WorkbenchState>((set, get) => {
    let installedTools: { key: string; projectEpoch: number; editEpoch: number; nodes: CanvasNodeData[]; connections: CanvasConnection[] } | null = null;
    const currentSnapshot = () => snapshotOf(get().nodes, get().connections);

    const bumpEditEpoch = () => set((state) => ({ editEpoch: state.editEpoch + 1 }));

    const makeIntent = (key: string | null, label: string, replayAction: () => void): WorkbenchEditIntent => {
        const projectEpoch = get().projectEpoch;
        const editEpoch = get().editEpoch;
        return {
            key,
            label,
            projectEpoch,
            editEpoch,
            replay: () => {
                if (get().projectEpoch !== projectEpoch) return;
                replayAction();
            },
        };
    };

    const passGate = (intent: WorkbenchEditIntent): boolean => {
        if (generationEditLocked || toolsLockedNow()) return false;
        if (!editGate) return true;
        return editGate.admit(intent) === "allow";
    };

    // 连续输入的三态判定：defer 是"已排队待握手"，不是拒绝；只有 deny 才回显模型值。
    const gateVerdict = (intent: WorkbenchEditIntent): "allow" | "defer" | "deny" | "bypass" => {
        if (generationEditLocked || toolsLockedNow()) return "deny";
        if (!editGate) return "bypass";
        return editGate.admit(intent);
    };

    const pruneSelection = (nodes: CanvasNodeData[], selected: Set<string>): Set<string> => {
        const alive = new Set(nodes.map((node) => node.id));
        return new Set([...selected].filter((id) => alive.has(id)));
    };

    const flushEdit = () => {
        const base = editBase;
        editBase = null;
        editEpoch = -1;
        if (!base) return;
        const now = currentSnapshot();
        if (!snapshotsEqual(base, now)) set((state) => ({ history: pushSnapshot(state.history, base) }));
    };

    const settleEdit = () => {
        if (editTimer) {
            clearTimeout(editTimer);
            editTimer = null;
        }
        flushEdit();
    };

    const scheduleEditCommit = () => {
        if (!editBase) {
            editBase = currentSnapshot();
            editEpoch = get().projectEpoch;
        }
        if (editTimer) clearTimeout(editTimer);
        editTimer = setTimeout(() => {
            editTimer = null;
            if (get().projectEpoch !== editEpoch) {
                editBase = null;
                editEpoch = -1;
                return;
            }
            flushEdit();
        }, EDIT_COMMIT_DELAY_MS);
    };

    const flushGesture = () => {
        if (!gestureBase) return;
        const base = gestureBase;
        gestureBase = null;
        gestureEpoch = -1;
        const now = currentSnapshot();
        if (!snapshotsEqual(base, now)) set((state) => ({ history: pushSnapshot(state.history, base) }));
    };

    const cancelPendingWork = () => {
        installedTools = null;
        if (editTimer) {
            clearTimeout(editTimer);
            editTimer = null;
        }
        editBase = null;
        editEpoch = -1;
        gestureBase = null;
        gestureEpoch = -1;
    };

    // 离散图修改的统一入口：先整体校验，再对无实际改动的调用直接放行（不写历史、不握手、不标脏），
    // 然后经桌面编辑门（若安装）裁决，最后才结算未合并完的连续输入/手势并提交。
    // 门拒绝（defer/deny）必须先于历史结算：拒绝后图、选择、历史都不能变。
    const commitDiscrete = (
        next: Partial<Pick<WorkbenchState, "nodes" | "connections">>,
        intent: WorkbenchEditIntent | null,
    ) => {
        const state = get();
        const nextNodes = next.nodes ?? state.nodes;
        const nextConnections = next.connections ?? state.connections;
        const issues = validateWorkbenchGraph({ nodes: nextNodes, connections: nextConnections });
        if (issues.length) {
            notify("error", issues[0].message);
            return false;
        }
        if (sameGraphContent({ nodes: state.nodes, connections: state.connections }, { nodes: nextNodes, connections: nextConnections })) {
            return true;
        }
        if (intent && !passGate(intent)) return false;
        // 先结算未合并完的连续输入和进行中的手势，再记录离散操作。
        settleEdit();
        flushGesture();
        const base = currentSnapshot();
        // history 必须在回调里取：settleEdit 可能刚推入连续输入的结算快照。
        set((current) => ({ nodes: nextNodes, connections: nextConnections, history: pushSnapshot(current.history, base) }));
        bumpEditEpoch();
        return true;
    };

    // 素材节点加入共用入口；带 replay 的调用（异步导入）在重放时复验全部代际归属。
    const commitMediaNode = (node: CanvasNodeData, replay?: () => void) => {
        if (!commitDiscrete({ nodes: [...get().nodes, node] }, makeIntent(null, "添加素材", replay ?? (() => get().addMediaNode(node))))) return false;
        set({ selectedNodeIds: new Set([node.id]), selectedConnectionId: null });
        return true;
    };

    const notify = (kind: WorkbenchNotice["kind"], text: string) => {
        set((state) => ({ notice: { id: (state.notice?.id ?? 0) + 1, kind, text } }));
    };

    const applyProject = (project: WorkbenchProject) => {
        cancelPendingWork();
        editGate?.resetCaptured();
        set((state) => ({
            nodes: project.nodes,
            connections: project.connections,
            viewport: { x: project.viewport.x, y: project.viewport.y, k: project.viewport.k },
            backgroundMode: project.backgroundMode,
            selectedNodeIds: new Set<string>(),
            selectedConnectionId: null,
            history: emptyHistory(),
            projectName: project.name,
            projectEpoch: state.projectEpoch + 1,
            loadToken: state.loadToken + 1,
            editEpoch: state.editEpoch + 1,
            loadEditEpoch: state.editEpoch + 1,
            notice: { id: (state.notice?.id ?? 0) + 1, kind: "info", text: `已打开项目「${project.name}」` },
        }));
    };

    return {
        nodes: [],
        connections: [],
        viewport: { x: 0, y: 0, k: 1 },
        backgroundMode: "lines",
        selectedNodeIds: new Set<string>(),
        selectedConnectionId: null,
        history: emptyHistory(),
        projectName: "未命名项目",
        projectEpoch: 0,
        loadToken: 0,
        editEpoch: 0,
        loadEditEpoch: 0,
        notice: null,
        generationEditLocked: false,
        toolsEditLocked: false,

        setViewport: (viewport) => set({ viewport: { x: viewport.x, y: viewport.y, k: viewport.k } }),

        setBackgroundMode: (backgroundMode) => {
            if (get().backgroundMode === backgroundMode) {
                editGate?.dropPending("backgroundMode");
                return;
            }
            // 背景属于项目文档；撤回待决选择不重放旧值，实际修改也使旧项目导入失效。
            if (!passGate(makeIntent("backgroundMode", "切换背景", () => get().setBackgroundMode(backgroundMode)))) return;
            set({ backgroundMode });
            bumpEditEpoch();
        },

        selectNodes: (ids) => set({ selectedNodeIds: ids, selectedConnectionId: null }),
        selectConnection: (id) => set({ selectedConnectionId: id, selectedNodeIds: new Set() }),
        clearSelection: () => set({ selectedNodeIds: new Set(), selectedConnectionId: null }),

        addNodeAt: (type, worldPosition) => {
            const node = createCanvasNode(type, worldPosition);
            if (!commitDiscrete({ nodes: [...get().nodes, node] }, makeIntent(null, "添加节点", () => get().addNodeAt(type, worldPosition)))) return null;
            set({ selectedNodeIds: new Set([node.id]), selectedConnectionId: null });
            return node;
        },

        addRuleNodeAt: (worldPosition) => {
            const node = createCharacterActionRuleNode(worldPosition);
            if (!commitDiscrete({ nodes: [...get().nodes, node] }, makeIntent(null, "添加规则节点", () => get().addRuleNodeAt(worldPosition)))) return null;
            set({ selectedNodeIds: new Set([node.id]), selectedConnectionId: null });
            return node;
        },

        addMediaNode: (node) => commitMediaNode(node),

        addMediaNodeIfCurrent: (epoch, loadToken, editEpoch, node) => {
            const state = get();
            if (state.projectEpoch !== epoch || state.loadToken !== loadToken || state.editEpoch !== editEpoch) return false;
            return commitMediaNode(node, () => get().addMediaNodeIfCurrent(epoch, loadToken, editEpoch, node));
        },

        moveNodesBy: (originPositions, dx, dy) => {
            if (gestureEpoch !== get().projectEpoch) return;
            if (dx === 0 && dy === 0) return;
            const state = get();
            const nextNodes = state.nodes.map((node) => {
                const origin = originPositions.get(node.id);
                return origin ? { ...node, position: { x: origin.x + dx, y: origin.y + dy } } : node;
            });
            if (sameGraphContent({ nodes: nextNodes, connections: state.connections }, { nodes: state.nodes, connections: state.connections })) return;
            // 坐标硬预算：越界候选直接拒绝，不握手、不改图。
            if (!Number.isFinite(dx) || !Number.isFinite(dy) || nextNodes.some((node) => !positionInBudget(node.position.x, node.position.y))) {
                notify("error", `坐标必须在 -${WORKBENCH_LIMITS.maxCoordinate} 到 ${WORKBENCH_LIMITS.maxCoordinate} 之间。`);
                return;
            }
            // 手势按下只建立候选；首次有效位移经门控握手，结束后不再重放迟到手势。
            if (!passGate(makeIntent("gesture:move", "拖动节点", () => get().moveNodesBy(originPositions, dx, dy)))) return;
            set({ nodes: nextNodes });
            bumpEditEpoch();
        },

        updateNodeRect: (id, width, height, position) => {
            if (gestureEpoch !== get().projectEpoch) return;
            const state = get();
            const nextNodes = state.nodes.map((node) =>
                node.id === id ? { ...node, width, height, position: position ? { x: position.x, y: position.y } : node.position } : node,
            );
            if (sameGraphContent({ nodes: nextNodes, connections: state.connections }, { nodes: state.nodes, connections: state.connections })) return;
            // 尺寸/坐标硬预算：越界候选直接拒绝，不握手、不改图。
            const sizeInBudget =
                Number.isFinite(width) && Number.isFinite(height) && width >= WORKBENCH_LIMITS.minNodeSize && width <= WORKBENCH_LIMITS.maxNodeSize
                && height >= WORKBENCH_LIMITS.minNodeSize && height <= WORKBENCH_LIMITS.maxNodeSize;
            const positionOk = !position || positionInBudget(position.x, position.y);
            if (!sizeInBudget || !positionOk) {
                notify("error", "节点尺寸或坐标超出允许范围。");
                return;
            }
            if (!passGate(makeIntent("gesture:resize", "调整节点尺寸", () => get().updateNodeRect(id, width, height, position)))) return;
            set({ nodes: nextNodes });
            bumpEditEpoch();
        },

        updateNodeContent: (id, content) => {
            const current = get().nodes.find((node) => node.id === id);
            if (!current) return false;
            // 候选先走硬预算：超限拒绝不握手、不改图、不进历史。
            const issue = contentCandidateIssue(content);
            if (issue) {
                notify("error", issue.message);
                return false;
            }
            if (valueEquals(current.metadata?.content ?? "", content)) {
                // 撤回到已提交值：先取消该字段的旧待决输入，旧值不得在租约到达后重放。
                editGate?.dropPending(`content:${id}`);
                return true;
            }
            const verdict = gateVerdict(makeIntent(`content:${id}`, "编辑文本", () => {
                get().updateNodeContent(id, content);
            }));
            if (verdict === "deny") return false;
            // defer：候选已排队等待握手，不落图；租约确认后由门重放本方法应用。
            if (verdict === "defer") return true;
            scheduleEditCommit();
            set((state) => ({
                nodes: state.nodes.map((node) => (node.id === id ? { ...node, metadata: { ...node.metadata, content } } : node)),
            }));
            bumpEditEpoch();
            return true;
        },

        updateNodeMetadata: (id, patch) => {
            const current = get().nodes.find((node) => node.id === id);
            if (!current) return false;
            const metadata = current.metadata ?? {};
            const changed = Object.keys(patch).some((key) => !valueEquals((metadata as Record<string, unknown>)[key], (patch as Record<string, unknown>)[key]));
            if (!changed) {
                // 撤回到已提交配置：取消旧待决参数意图（同文本/标题）。
                editGate?.dropPending(`metadata:${id}`);
                return true;
            }
            const issues = metadataPatchCandidateIssues(current.type, patch);
            if (issues.length) {
                notify("error", issues[0].message);
                return false;
            }
            const verdict = gateVerdict(makeIntent(`metadata:${id}`, "修改参数", () => {
                get().updateNodeMetadata(id, patch);
            }));
            if (verdict === "deny") return false;
            // defer：候选已排队等待握手，不落图；租约确认后由门重放本方法应用。
            if (verdict === "defer") return true;
            scheduleEditCommit();
            set((state) => ({
                nodes: state.nodes.map((node) => (node.id === id ? { ...node, metadata: { ...node.metadata, ...patch } } : node)),
            }));
            bumpEditEpoch();
            return true;
        },

        renameNode: (id, title) => {
            const current = get().nodes.find((node) => node.id === id);
            if (!current) return false;
            const issue = titleCandidateIssue(title);
            if (issue) {
                notify("error", issue.message);
                return false;
            }
            if (current.title === title) {
                // 撤回到已提交标题：取消旧待决重命名意图。
                editGate?.dropPending(`title:${id}`);
                return true;
            }
            const verdict = gateVerdict(makeIntent(`title:${id}`, "重命名", () => {
                get().renameNode(id, title);
            }));
            if (verdict === "deny") return false;
            // defer：候选已排队等待握手，不落图；租约确认后由门重放本方法应用。
            if (verdict === "defer") return true;
            scheduleEditCommit();
            set((state) => ({
                nodes: state.nodes.map((node) => (node.id === id ? { ...node, title } : node)),
            }));
            bumpEditEpoch();
            return true;
        },

        duplicateSelection: () => {
            const { selectedNodeIds } = get();
            if (!selectedNodeIds.size) return;
            // 捕获时固定目标：等待租约期间用户改选其他节点，重放仍复制原目标。
            get().duplicateSelectionTargets(selectedNodeIds);
        },

        duplicateSelectionTargets: (targetIds) => {
            const { nodes } = get();
            const clones = duplicateNodes(nodes, targetIds);
            if (!clones.length) return;
            if (!commitDiscrete({ nodes: [...nodes, ...clones] }, makeIntent(null, "复制节点", () => get().duplicateSelectionTargets(targetIds)))) return;
            set({ selectedNodeIds: new Set(clones.map((node) => node.id)), selectedConnectionId: null });
        },

        deleteSelection: () => {
            const { selectedNodeIds, selectedConnectionId } = get();
            if (!selectedNodeIds.size && !selectedConnectionId) return;
            // 捕获时固定目标：等待租约期间用户改选其他节点，重放仍删除原目标（P1 错目标删除）。
            get().deleteSelectionTargets(selectedNodeIds, selectedConnectionId);
        },

        deleteSelectionTargets: (targetNodeIds, targetConnectionId) => {
            const { nodes, connections } = get();
            // 目标有效性复验：捕获后已消失的目标按无操作跳过，绝不改删当前选择。
            if (targetConnectionId && !connections.some((connection) => connection.id === targetConnectionId)) targetConnectionId = null;
            const aliveTargets = new Set([...targetNodeIds].filter((id) => nodes.some((node) => node.id === id)));
            if (!aliveTargets.size && !targetConnectionId) return;
            if (targetConnectionId) {
                if (!commitDiscrete({ connections: connections.filter((connection) => connection.id !== targetConnectionId) }, makeIntent(null, "删除连线", () => get().deleteSelectionTargets(new Set(), targetConnectionId)))) return;
                set((state) => ({ selectedConnectionId: state.selectedConnectionId === targetConnectionId ? null : state.selectedConnectionId }));
                return;
            }
            const next = withoutNodes(nodes, connections, aliveTargets);
            if (!commitDiscrete({ nodes: next.nodes, connections: next.connections }, makeIntent(null, "删除所选", () => get().deleteSelectionTargets(aliveTargets, null)))) return;
            set((state) => ({ selectedNodeIds: pruneSelection(next.nodes, state.selectedNodeIds) }));
        },

        deleteNode: (id) => {
            const { nodes, connections } = get();
            const next = withoutNodes(nodes, connections, new Set([id]));
            if (!commitDiscrete({ nodes: next.nodes, connections: next.connections }, makeIntent(null, "删除节点", () => get().deleteNode(id)))) return;
            set((state) => ({ selectedNodeIds: pruneSelection(next.nodes, state.selectedNodeIds) }));
        },

        deleteConnection: (id) => {
            if (!commitDiscrete({ connections: get().connections.filter((connection) => connection.id !== id) }, makeIntent(null, "删除连线", () => get().deleteConnection(id)))) return;
            set((state) => ({ selectedConnectionId: state.selectedConnectionId === id ? null : state.selectedConnectionId }));
        },

        connectNodes: (current, targetNodeId) => {
            const { nodes, connections } = get();
            if (current.nodeId === targetNodeId) return false;
            const normalized = normalizeConnection(current.nodeId, targetNodeId, nodes, current.handleType);
            if (!normalized) return false;
            const exists = connections.some((connection) => connection.fromNodeId === normalized.fromNodeId && connection.toNodeId === normalized.toNodeId);
            if (exists) return false;
            return commitDiscrete(
                { connections: [...connections, { id: `conn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, ...normalized }] },
                makeIntent(null, "添加连线", () => get().connectNodes(current, targetNodeId)),
            );
        },

        applyGraphPatch: (patch) => {
            const { nodes, connections } = get();
            const result = applyWorkbenchGraphPatch({ nodes, connections }, patch);
            if (!result.ok) return result;
            if (result.changed === 0) return result;
            const committed = commitDiscrete(
                { nodes: result.graph.nodes, connections: result.graph.connections },
                makeIntent(null, "整组修改", () => get().applyGraphPatch(patch)),
            );
            if (!committed) return { ok: false, issues: [makeIssue("edit-locked", "patch", "编辑许可未确认，整组修改未提交。")] };
            set((state) => {
                const selectedNodeIds = pruneSelection(result.graph.nodes, state.selectedNodeIds);
                const selectedConnectionId = state.selectedConnectionId && result.graph.connections.some((connection) => connection.id === state.selectedConnectionId) ? state.selectedConnectionId : null;
                return { selectedNodeIds, selectedConnectionId };
            });
            return result;
        },

        beginGesture: () => {
            settleEdit();
            if (!gestureBase) {
                gestureBase = currentSnapshot();
                gestureEpoch = get().projectEpoch;
            }
        },

        endGesture: () => {
            flushGesture();
            // 手势结束/取消后不重放迟到的手势动作。
            editGate?.cancelGestureIntents();
        },

        undo: () => {
            if (generationEditLocked || toolsLockedNow()) return;
            settleEdit();
            flushGesture();
            const { history } = get();
            const result = undoHistory(history, currentSnapshot());
            if (!result) return;
            if (!passGate(makeIntent(null, "撤销", () => get().undo()))) return;
            set((state) => ({
                nodes: result.snapshot.nodes,
                connections: result.snapshot.connections,
                history: result.log,
                selectedNodeIds: pruneSelection(result.snapshot.nodes, state.selectedNodeIds),
                selectedConnectionId: result.snapshot.connections.some((connection) => connection.id === state.selectedConnectionId) ? state.selectedConnectionId : null,
            }));
            bumpEditEpoch();
        },

        redo: () => {
            if (generationEditLocked || toolsLockedNow()) return;
            settleEdit();
            flushGesture();
            const { history } = get();
            const result = redoHistory(history, currentSnapshot());
            if (!result) return;
            if (!passGate(makeIntent(null, "重做", () => get().redo()))) return;
            set((state) => ({
                nodes: result.snapshot.nodes,
                connections: result.snapshot.connections,
                history: result.log,
                selectedNodeIds: pruneSelection(result.snapshot.nodes, state.selectedNodeIds),
                selectedConnectionId: result.snapshot.connections.some((connection) => connection.id === state.selectedConnectionId) ? state.selectedConnectionId : null,
            }));
            bumpEditEpoch();
        },

        notify,
        dismissNotice: (id) => set((state) => (state.notice?.id === id ? { notice: null } : {})),

        beginProjectLoad: () => {
            const state = get();
            const token = state.loadToken + 1;
            // 整个导入等待链绑定开始时的编辑代际：验证期间的真实编辑使候选过期（P1 异步导入覆盖新稿）。
            set({ loadToken: token, loadEditEpoch: state.editEpoch });
            return token;
        },

        completeProject: (token, project) => {
            const state = get();
            if (generationEditLocked || toolsLockedNow()) return { ok: false, stale: true, errors: [makeIssue("stale-load", "project", "当前操作进行中，项目没有替换。") ] };
            // 只看 loadToken 不够：真实编辑推进 editEpoch 后，旧候选必须整体过期，不能临提交重取。
            if (token !== state.loadToken || state.editEpoch !== state.loadEditEpoch) {
                return { ok: false, stale: true, errors: [makeIssue("stale-load", "project", "画布已变化，已取消打开该项目。")] };
            }
            const errors = validateProjectDocument(project);
            if (errors.length) return { ok: false, errors };
            applyProject(project);
            return { ok: true, project };
        },

        completeProjectText: (token, text) => {
            if (token !== get().loadToken) {
                return { ok: false, stale: true, errors: [makeIssue("stale-load", "project", "画布已变化，已取消打开该项目。")] };
            }
            const parsed = parseProject(text);
            if (!parsed.ok) return { ok: false, errors: parsed.errors };
            return get().completeProject(token, parsed.project);
        },

        resetProject: () => {
            if (generationEditLocked || toolsLockedNow()) return;
            cancelPendingWork();
            editGate?.resetCaptured();
            set((state) => ({
                nodes: [],
                connections: [],
                viewport: { x: 0, y: 0, k: 1 },
                backgroundMode: "lines",
                selectedNodeIds: new Set<string>(),
                selectedConnectionId: null,
                history: emptyHistory(),
                projectName: "未命名项目",
                projectEpoch: state.projectEpoch + 1,
                loadToken: state.loadToken + 1,
                editEpoch: state.editEpoch + 1,
                loadEditEpoch: state.editEpoch + 1,
                notice: { id: (state.notice?.id ?? 0) + 1, kind: "info", text: "已新建空项目" },
        }));
        },

        applyGenerationProject: (text) => {
            if (toolsLockedNow()) return false;
            const parsed = parseProject(text);
            if (!parsed.ok) return false;
            settleEdit();
            flushGesture();
            const before = currentSnapshot();
            const current = get();
            const changed = !snapshotsEqual(before, snapshotOf(parsed.project.nodes, parsed.project.connections));
            set((state) => ({
                nodes: parsed.project.nodes,
                connections: parsed.project.connections,
                viewport: { ...parsed.project.viewport },
                backgroundMode: parsed.project.backgroundMode,
                selectedNodeIds: new Set<string>(),
                selectedConnectionId: null,
                history: changed ? pushSnapshot(current.history, before) : current.history,
                projectName: parsed.project.name,
                editEpoch: state.editEpoch + 1,
                notice: { id: (state.notice?.id ?? 0) + 1, kind: "info", text: "已采用生成结果" },
            }));
            return true;
        },

        setGenerationEditLock: (locked) => {
            generationEditLocked = locked;
            set({ generationEditLocked: locked });
        },
        setToolsEditLock: (locked) => {
            setToolsLockShim(locked);
            set({ toolsEditLocked: toolsLockedNow() });
        },
        acquireToolsFreeze: (owner) => {
            if (toolsFreezeOwners.has(owner)) return false;
            toolsFreezeOwners.add(owner);
            set({ toolsEditLocked: true });
            return true;
        },
        releaseToolsFreeze: (owner) => {
            if (!toolsFreezeOwners.has(owner)) return false;
            toolsFreezeOwners.delete(owner);
            set({ toolsEditLocked: toolsLockedNow() });
            return true;
        },
        // 服务前结算连续输入与进行中手势：把未合并完的编辑压入历史，
        // 冻结序列化得到的才是完整实际图；不重放仍在编辑门排队待握手的意图。
        settlePendingInput: () => {
            settleEdit();
            flushGesture();
        },
        // 工具交付安装：只在围栏持有期内被围栏控制器调用，用提交前完整项目
        // 作为这一批的一次整组撤销基线（docs/GATEWAY.md W2c 修订 2）。
        applyToolsDelivery: (beforeJson, afterJson, installation) => {
            if (!toolsLockedNow()) return false;
            if (generationEditLocked) return false;
            const before = parseProject(beforeJson);
            if (!before.ok) return false;
            const parsed = parseProject(afterJson);
            if (!parsed.ok) return false;
            const installed = get();
            const afterSnapshot = snapshotOf(parsed.project.nodes, parsed.project.connections);
            const key = installation ? JSON.stringify([installation.documentRevision, installation.session, installation.requestId, installation.batchId]) : null;
            if (key !== null && installedTools?.key === key && installedTools.projectEpoch === installed.projectEpoch
                && installedTools.editEpoch === installed.editEpoch && installedTools.nodes === installed.nodes
                && installedTools.connections === installed.connections) return true;
            settleEdit();
            flushGesture();
            const beforeSnapshot = snapshotOf(before.project.nodes, before.project.connections);
            const current = get();
            const changed = !valueEquals(beforeSnapshot, afterSnapshot);
            set((state) => ({
                nodes: parsed.project.nodes,
                connections: parsed.project.connections,
                viewport: { x: parsed.project.viewport.x, y: parsed.project.viewport.y, k: parsed.project.viewport.k },
                backgroundMode: parsed.project.backgroundMode,
                selectedNodeIds: new Set<string>(),
                selectedConnectionId: null,
                history: changed ? pushSnapshot(current.history, beforeSnapshot) : current.history,
                projectName: parsed.project.name,
                editEpoch: state.editEpoch + 1,
                notice: { id: (state.notice?.id ?? 0) + 1, kind: "info", text: "已应用图工具整组修改" },
            }));
            const applied = get();
            installedTools = key === null ? null : { key, projectEpoch: applied.projectEpoch, editEpoch: applied.editEpoch,
                nodes: applied.nodes, connections: applied.connections };
            return true;
        },
        // 宿主 discard 匹配回执后的本地收口：工具围栏所有者已通过 toolsDiscardable
        // 准许这次显式丢弃，这里绕过冻结清空本地图/选择/历史，其余入口仍被冻结拦下。
        discardLocalProject: () => {
            cancelPendingWork();
            editGate?.resetCaptured();
            set((state) => ({
                nodes: [],
                connections: [],
                viewport: { x: 0, y: 0, k: 1 },
                backgroundMode: "lines",
                selectedNodeIds: new Set<string>(),
                selectedConnectionId: null,
                history: emptyHistory(),
                projectName: "未命名项目",
                projectEpoch: state.projectEpoch + 1,
                loadToken: state.loadToken + 1,
                editEpoch: state.editEpoch + 1,
                loadEditEpoch: state.editEpoch + 1,
                notice: { id: (state.notice?.id ?? 0) + 1, kind: "info", text: "已放弃恢复并新建空项目" },
            }));
        },
    };
});

export function nodeTitleOf(nodes: CanvasNodeData[], id: string) {
    return nodes.find((node) => node.id === id)?.title || "未命名";
}
