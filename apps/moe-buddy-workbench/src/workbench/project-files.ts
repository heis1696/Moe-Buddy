// 浏览器文件操作：只负责读取本地文本和触发下载，不解析项目结构。
import { WORKBENCH_LIMITS } from "./limits";
import { sanitizeProjectName } from "./project-format";

export const PROJECT_FILE_EXTENSION = ".moe-workbench.json";

export function projectFileName(name: string): string {
    const safe = sanitizeProjectName(name).replace(/[\\/:*?"<>|]/g, "-");
    return `${safe}${PROJECT_FILE_EXTENSION}`;
}

export async function readProjectFile(file: File): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
    if (!Number.isFinite(file.size) || file.size <= 0) return { ok: false, message: "项目文件为空。" };
    if (file.size > WORKBENCH_LIMITS.maxProjectBytes) {
        return { ok: false, message: `项目超过 ${Math.round(WORKBENCH_LIMITS.maxProjectBytes / (1024 * 1024))} MB 上限。` };
    }
    try {
        const text = await file.text();
        return { ok: true, text };
    } catch {
        return { ok: false, message: "无法读取项目文件。" };
    }
}

export function downloadProjectFile(text: string, name: string): string {
    const fileName = projectFileName(name);
    const blob = new Blob([text], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    return fileName;
}
