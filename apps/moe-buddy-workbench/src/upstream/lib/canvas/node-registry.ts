// 裁剪自上游 web/src/lib/canvas/node-registry.ts（commit 9f2bd9f1）。
// 变更：移除 i18n 依赖与插件注册/注销动态机制，保留内建节点定义表与查询入口。
import type { CanvasNodeDefinition } from "@/types/canvas-plugin";
import { CanvasNodeType } from "@/types/canvas";

const definitions = new Map<string, CanvasNodeDefinition>();

export function registerNodeDefinitions(defs: CanvasNodeDefinition[]) {
    defs.forEach((def) => {
        definitions.set(def.type, def);
    });
}

export function getNodeDefinition(type: string) {
    return definitions.get(type);
}

const FALLBACK_SPEC = { width: 340, height: 240, title: "节点", metadata: {} as CanvasNodeDefinition["defaultMetadata"] };

// 提供默认尺寸、标题与元数据，供 createCanvasNode 使用。
export function getNodeSpec(type: string) {
    const def = definitions.get(type);
    if (!def) return FALLBACK_SPEC;
    return { width: def.defaultSize.width, height: def.defaultSize.height, title: def.title, metadata: def.defaultMetadata };
}

export function isBuiltinNodeType(type: string) {
    return (Object.values(CanvasNodeType) as string[]).includes(type);
}
