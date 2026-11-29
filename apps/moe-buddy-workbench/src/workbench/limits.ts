// 工作台本地项目与素材的硬上限。项目、图修改和浏览器导入共用同一组数字，避免各处判断漂移。
export const PROJECT_FORMAT = "moe-buddy-workbench-project";
export const PROJECT_VERSION = 1;

export const WORKBENCH_LIMITS = {
    maxNodes: 128,
    maxConnections: 512,
    maxTitleLength: 64,
    maxTextContentLength: 200_000,
    maxIdLength: 128,
    maxCoordinate: 1_000_000,
    minNodeSize: 1,
    maxNodeSize: 100_000,
    maxImageBytes: 12 * 1024 * 1024,
    maxVideoBytes: 32 * 1024 * 1024,
    // JSON 中含 base64 素材，文本预算按 UTF-8 字节计。
    maxProjectBytes: 96 * 1024 * 1024,
    maxProjectNameLength: 64,
    minViewportScale: 0.02,
    maxViewportScale: 8,
} as const;

export function workbenchByteLength(text: string): number {
    return new TextEncoder().encode(text).length;
}
