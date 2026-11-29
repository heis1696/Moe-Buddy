// “角色动作生成规则”节点的本地配置。这里只描述参数，不执行生成、不解析脚本。
import type { CanvasNodeData, Position } from "@/types/canvas";
import { checkExactKeys, isPlainObject, makeIssue, type WorkbenchIssue } from "./issues";

export const RULE_NODE_TYPE = "rule:character-action";
export const RULE_NODE_TITLE = "角色动作生成规则";
export const RULE_NODE_SIZE = { width: 430, height: 390 } as const;

export type RuleAnchorMode = "feet" | "center";
export type RuleBackgroundMode = "transparent" | "solid";

export type CharacterActionRule = {
    anchor: {
        mode: RuleAnchorMode;
        offsetX: number;
        offsetY: number;
        tolerancePx: number;
    };
    background: {
        mode: RuleBackgroundMode;
        color: string;
        tolerance: number;
    };
    grid: {
        enabled: boolean;
        columns: number;
        rows: number;
        phaseX: number;
        phaseY: number;
    };
    padding: {
        top: number;
        right: number;
        bottom: number;
        left: number;
    };
    qc: {
        anchor: boolean;
        background: boolean;
        grid: boolean;
        size: boolean;
        minWidth: number;
        minHeight: number;
        maxWidth: number;
        maxHeight: number;
    };
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const DEFAULTS: CharacterActionRule = {
    anchor: { mode: "feet", offsetX: 0, offsetY: 0, tolerancePx: 4 },
    background: { mode: "transparent", color: "#f4f2ed", tolerance: 12 },
    grid: { enabled: true, columns: 4, rows: 4, phaseX: 0, phaseY: 0 },
    padding: { top: 24, right: 24, bottom: 24, left: 24 },
    qc: { anchor: true, background: true, grid: true, size: true, minWidth: 256, minHeight: 256, maxWidth: 2048, maxHeight: 2048 },
};

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function numberOr(value: unknown, fallback: number, min: number, max: number, integer = false): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    const clamped = clamp(value, min, max);
    return integer ? Math.round(clamped) : clamped;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

export function createDefaultCharacterActionRule(): CharacterActionRule {
    return {
        anchor: { ...DEFAULTS.anchor },
        background: { ...DEFAULTS.background },
        grid: { ...DEFAULTS.grid },
        padding: { ...DEFAULTS.padding },
        qc: { ...DEFAULTS.qc },
    };
}

// 界面编辑用：把任意输入压回合法范围，并复制成新对象，避免共享引用。
export function normalizeCharacterActionRule(value: unknown): CharacterActionRule {
    const input = isPlainObject(value) ? value : {};
    const anchor = isPlainObject(input.anchor) ? input.anchor : {};
    const background = isPlainObject(input.background) ? input.background : {};
    const grid = isPlainObject(input.grid) ? input.grid : {};
    const padding = isPlainObject(input.padding) ? input.padding : {};
    const qc = isPlainObject(input.qc) ? input.qc : {};

    const minWidth = numberOr(qc.minWidth, DEFAULTS.qc.minWidth, 1, 100_000, true);
    const minHeight = numberOr(qc.minHeight, DEFAULTS.qc.minHeight, 1, 100_000, true);
    const maxWidth = numberOr(qc.maxWidth, DEFAULTS.qc.maxWidth, minWidth, 100_000, true);
    const maxHeight = numberOr(qc.maxHeight, DEFAULTS.qc.maxHeight, minHeight, 100_000, true);
    const color = typeof background.color === "string" && HEX_COLOR.test(background.color) ? background.color : DEFAULTS.background.color;

    return {
        anchor: {
            mode: anchor.mode === "center" ? "center" : "feet",
            offsetX: numberOr(anchor.offsetX, DEFAULTS.anchor.offsetX, -100_000, 100_000),
            offsetY: numberOr(anchor.offsetY, DEFAULTS.anchor.offsetY, -100_000, 100_000),
            tolerancePx: numberOr(anchor.tolerancePx, DEFAULTS.anchor.tolerancePx, 0, 512),
        },
        background: {
            mode: background.mode === "solid" ? "solid" : "transparent",
            color,
            tolerance: numberOr(background.tolerance, DEFAULTS.background.tolerance, 0, 255),
        },
        grid: {
            enabled: booleanOr(grid.enabled, DEFAULTS.grid.enabled),
            columns: numberOr(grid.columns, DEFAULTS.grid.columns, 1, 64, true),
            rows: numberOr(grid.rows, DEFAULTS.grid.rows, 1, 64, true),
            phaseX: numberOr(grid.phaseX, DEFAULTS.grid.phaseX, -1, 1),
            phaseY: numberOr(grid.phaseY, DEFAULTS.grid.phaseY, -1, 1),
        },
        padding: {
            top: numberOr(padding.top, DEFAULTS.padding.top, 0, 4096),
            right: numberOr(padding.right, DEFAULTS.padding.right, 0, 4096),
            bottom: numberOr(padding.bottom, DEFAULTS.padding.bottom, 0, 4096),
            left: numberOr(padding.left, DEFAULTS.padding.left, 0, 4096),
        },
        qc: {
            anchor: booleanOr(qc.anchor, DEFAULTS.qc.anchor),
            background: booleanOr(qc.background, DEFAULTS.qc.background),
            grid: booleanOr(qc.grid, DEFAULTS.qc.grid),
            size: booleanOr(qc.size, DEFAULTS.qc.size),
            minWidth,
            minHeight,
            maxWidth,
            maxHeight,
        },
    };
}

function checkNumber(value: unknown, path: string, min: number, max: number, issues: WorkbenchIssue[], integer = false): void {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push(makeIssue("invalid-number", path, "必须是有限数值。"));
        return;
    }
    if (integer && !Number.isInteger(value)) {
        issues.push(makeIssue("invalid-number", path, "必须是整数。"));
        return;
    }
    if (value < min || value > max) {
        issues.push(makeIssue("out-of-range", path, `必须在 ${min} 到 ${max} 之间。`));
    }
}

function checkBoolean(value: unknown, path: string, issues: WorkbenchIssue[]): void {
    if (typeof value !== "boolean") issues.push(makeIssue("invalid-field", path, "必须是布尔值。"));
}

function requireSection(value: unknown, path: string, keys: readonly string[], issues: WorkbenchIssue[]): Record<string, unknown> | null {
    if (!isPlainObject(value)) {
        issues.push(makeIssue("invalid-field", path, "必须是对象。"));
        return null;
    }
    checkExactKeys(value, keys, path, issues);
    return value;
}

export function validateCharacterActionRule(value: unknown, path = "rule"): WorkbenchIssue[] {
    const issues: WorkbenchIssue[] = [];
    const rule = requireSection(value, path, ["anchor", "background", "grid", "padding", "qc"], issues);
    if (!rule) return issues;

    const anchor = requireSection(rule.anchor, `${path}.anchor`, ["mode", "offsetX", "offsetY", "tolerancePx"], issues);
    if (anchor) {
        if (anchor.mode !== "feet" && anchor.mode !== "center") issues.push(makeIssue("invalid-enum", `${path}.anchor.mode`, "锚点模式只能是脚底或中心。"));
        checkNumber(anchor.offsetX, `${path}.anchor.offsetX`, -100_000, 100_000, issues);
        checkNumber(anchor.offsetY, `${path}.anchor.offsetY`, -100_000, 100_000, issues);
        checkNumber(anchor.tolerancePx, `${path}.anchor.tolerancePx`, 0, 512, issues);
    }

    const background = requireSection(rule.background, `${path}.background`, ["mode", "color", "tolerance"], issues);
    if (background) {
        if (background.mode !== "transparent" && background.mode !== "solid") issues.push(makeIssue("invalid-enum", `${path}.background.mode`, "背景模式只能是透明或纯色。"));
        if (typeof background.color !== "string" || !HEX_COLOR.test(background.color)) issues.push(makeIssue("invalid-color", `${path}.background.color`, "背景色必须是 #RRGGBB。"));
        checkNumber(background.tolerance, `${path}.background.tolerance`, 0, 255, issues);
    }

    const grid = requireSection(rule.grid, `${path}.grid`, ["enabled", "columns", "rows", "phaseX", "phaseY"], issues);
    if (grid) {
        checkBoolean(grid.enabled, `${path}.grid.enabled`, issues);
        checkNumber(grid.columns, `${path}.grid.columns`, 1, 64, issues, true);
        checkNumber(grid.rows, `${path}.grid.rows`, 1, 64, issues, true);
        checkNumber(grid.phaseX, `${path}.grid.phaseX`, -1, 1, issues);
        checkNumber(grid.phaseY, `${path}.grid.phaseY`, -1, 1, issues);
    }

    const padding = requireSection(rule.padding, `${path}.padding`, ["top", "right", "bottom", "left"], issues);
    if (padding) {
        for (const side of ["top", "right", "bottom", "left"] as const) checkNumber(padding[side], `${path}.padding.${side}`, 0, 4096, issues);
    }

    const qc = requireSection(rule.qc, `${path}.qc`, ["anchor", "background", "grid", "size", "minWidth", "minHeight", "maxWidth", "maxHeight"], issues);
    if (qc) {
        for (const key of ["anchor", "background", "grid", "size"] as const) checkBoolean(qc[key], `${path}.qc.${key}`, issues);
        checkNumber(qc.minWidth, `${path}.qc.minWidth`, 1, 100_000, issues, true);
        checkNumber(qc.minHeight, `${path}.qc.minHeight`, 1, 100_000, issues, true);
        checkNumber(qc.maxWidth, `${path}.qc.maxWidth`, 1, 100_000, issues, true);
        checkNumber(qc.maxHeight, `${path}.qc.maxHeight`, 1, 100_000, issues, true);
        if (typeof qc.minWidth === "number" && typeof qc.maxWidth === "number" && qc.maxWidth < qc.minWidth) {
            issues.push(makeIssue("invalid-range", `${path}.qc.maxWidth`, "最大宽度不能小于最小宽度。"));
        }
        if (typeof qc.minHeight === "number" && typeof qc.maxHeight === "number" && qc.maxHeight < qc.minHeight) {
            issues.push(makeIssue("invalid-range", `${path}.qc.maxHeight`, "最大高度不能小于最小高度。"));
        }
    }

    return issues;
}

export function isRuleNode(node: Pick<CanvasNodeData, "type">): boolean {
    return node.type === RULE_NODE_TYPE;
}

export function createCharacterActionRuleNode(position: Position): CanvasNodeData {
    return {
        id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: RULE_NODE_TYPE,
        title: RULE_NODE_TITLE,
        position: { x: position.x - RULE_NODE_SIZE.width / 2, y: position.y - RULE_NODE_SIZE.height / 2 },
        width: RULE_NODE_SIZE.width,
        height: RULE_NODE_SIZE.height,
        metadata: { status: "idle", rule: createDefaultCharacterActionRule() },
    };
}

export function ruleAnchorLabel(mode: RuleAnchorMode): string {
    return mode === "feet" ? "脚底" : "中心";
}

export function ruleBackgroundLabel(mode: RuleBackgroundMode): string {
    return mode === "solid" ? "纯色" : "透明";
}
