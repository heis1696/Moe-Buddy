// 本地项目格式：只负责结构、校验、序列化与解析；浏览器下载/读取文件在 project-files.ts。
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";
import { validateWorkbenchGraph } from "./graph-validation";
import { checkExactKeys, isPlainObject, makeIssue, type WorkbenchIssue } from "./issues";
import { PROJECT_FORMAT, PROJECT_VERSION, WORKBENCH_LIMITS, workbenchByteLength } from "./limits";

export type WorkbenchProject = {
    format: typeof PROJECT_FORMAT;
    version: typeof PROJECT_VERSION;
    name: string;
    viewport: ViewportTransform;
    backgroundMode: CanvasBackgroundMode;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

export type ProjectResult<T> = ({ ok: true } & T) | { ok: false; errors: WorkbenchIssue[] };

const PROJECT_KEYS = ["format", "version", "name", "viewport", "backgroundMode", "nodes", "connections"] as const;
const BACKGROUND_MODES: CanvasBackgroundMode[] = ["lines", "dots", "blank"];
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function sanitizeProjectName(name: string): string {
    const cleaned = name.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, WORKBENCH_LIMITS.maxProjectNameLength);
    return cleaned || "未命名项目";
}

export function validateProjectDocument(value: unknown): WorkbenchIssue[] {
    const issues: WorkbenchIssue[] = [];
    if (!isPlainObject(value)) return [makeIssue("invalid-project", "project", "不是有效的项目对象。")];
    checkExactKeys(value, PROJECT_KEYS, "project", issues);
    if (value.format !== PROJECT_FORMAT) issues.push(makeIssue("invalid-format", "format", "不是创作工作台项目文件。"));
    if (value.version !== PROJECT_VERSION) issues.push(makeIssue("unsupported-version", "version", "项目版本不受支持。"));
    if (typeof value.name !== "string" || value.name.length === 0 || value.name.length > WORKBENCH_LIMITS.maxProjectNameLength || CONTROL_CHARS.test(value.name)) {
        issues.push(makeIssue("invalid-field", "name", "项目名称不合法。"));
    }

    if (!isPlainObject(value.viewport)) {
        issues.push(makeIssue("invalid-field", "viewport", "视口必须是对象。"));
    } else {
        checkExactKeys(value.viewport, ["x", "y", "k"], "viewport", issues);
        for (const [key, min, max] of [
            ["x", -WORKBENCH_LIMITS.maxCoordinate, WORKBENCH_LIMITS.maxCoordinate],
            ["y", -WORKBENCH_LIMITS.maxCoordinate, WORKBENCH_LIMITS.maxCoordinate],
            ["k", WORKBENCH_LIMITS.minViewportScale, WORKBENCH_LIMITS.maxViewportScale],
        ] as const) {
            const coordinate = value.viewport[key];
            if (typeof coordinate !== "number" || !Number.isFinite(coordinate) || coordinate < min || coordinate > max) {
                issues.push(makeIssue("invalid-number", `viewport.${key}`, "视口数值不合法。"));
            }
        }
    }

    if (!BACKGROUND_MODES.includes(value.backgroundMode as CanvasBackgroundMode)) {
        issues.push(makeIssue("invalid-enum", "backgroundMode", "背景模式不合法。"));
    }

    issues.push(...validateWorkbenchGraph({ nodes: value.nodes, connections: value.connections }));
    return issues;
}

export function createProjectDocument(input: {
    name?: string;
    viewport?: ViewportTransform;
    backgroundMode?: CanvasBackgroundMode;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
}): ProjectResult<{ project: WorkbenchProject }> {
    const project: WorkbenchProject = {
        format: PROJECT_FORMAT,
        version: PROJECT_VERSION,
        name: sanitizeProjectName(input.name || "未命名项目"),
        viewport: input.viewport ? { x: input.viewport.x, y: input.viewport.y, k: input.viewport.k } : { x: 0, y: 0, k: 1 },
        backgroundMode: input.backgroundMode || "lines",
        nodes: input.nodes,
        connections: input.connections,
    };
    const errors = validateProjectDocument(project);
    return errors.length ? { ok: false, errors } : { ok: true, project };
}

export function serializeProject(project: WorkbenchProject): ProjectResult<{ text: string; bytes: number }> {
    const errors = validateProjectDocument(project);
    if (errors.length) return { ok: false, errors };
    const text = JSON.stringify(project, null, 2);
    const bytes = workbenchByteLength(text);
    if (bytes > WORKBENCH_LIMITS.maxProjectBytes) {
        return {
            ok: false,
            errors: [makeIssue("too-large", "project", `项目超过 ${Math.round(WORKBENCH_LIMITS.maxProjectBytes / (1024 * 1024))} MB 上限。`)],
        };
    }
    return { ok: true, text, bytes };
}

export function parseProject(text: string, options: { maxBytes?: number } = {}): ProjectResult<{ project: WorkbenchProject }> {
    if (typeof text !== "string" || text.length === 0) {
        return { ok: false, errors: [makeIssue("empty-project", "project", "项目文件为空。")] };
    }
    const maxBytes = options.maxBytes ?? WORKBENCH_LIMITS.maxProjectBytes;
    if (workbenchByteLength(text) > maxBytes) {
        return { ok: false, errors: [makeIssue("too-large", "project", `项目超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限。`)] };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { ok: false, errors: [makeIssue("invalid-json", "project", "项目文件不是有效的 JSON。")] };
    }
    const errors = validateProjectDocument(parsed);
    if (errors.length) return { ok: false, errors };
    return { ok: true, project: parsed as WorkbenchProject };
}
