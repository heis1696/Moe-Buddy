// 工作台校验共用的错误形状与对象字段检查。
export type WorkbenchIssue = {
    code: string;
    path: string;
    message: string;
};

export function makeIssue(code: string, path: string, message: string): WorkbenchIssue {
    return { code, path, message };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkExactKeys(value: Record<string, unknown>, allowed: readonly string[], path: string, issues: WorkbenchIssue[]): void {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) issues.push(makeIssue("unknown-field", `${path}.${key}`, `包含不支持的字段：${key}`));
    }
}
