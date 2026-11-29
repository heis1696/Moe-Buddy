// 裁剪自上游 web/src/lib/canvas/canvas-node-factory.ts（commit 9f2bd9f1）。
// 变更：保留 createCanvasNode 与媒体元数据构造；移除生成参数、引用与配置节点补丁等 AI 生成相关入口。
import { getNodeSpec } from "@/constant/canvas";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId, type Position } from "@/types/canvas";

export function createCanvasNode(type: CanvasNodeTypeId, position: Position, metadata?: CanvasNodeMetadata): CanvasNodeData {
    const spec = getNodeSpec(type);
    const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    return {
        id,
        type,
        title: spec.title,
        position: {
            x: position.x - spec.width / 2,
            y: position.y - spec.height / 2,
        },
        width: spec.width,
        height: spec.height,
        metadata: { ...spec.metadata, ...metadata },
    };
}

export type ImportedMedia = {
    url: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

export function imageMetadata(image: ImportedMedia): CanvasNodeMetadata {
    return { content: image.url, status: "success", naturalWidth: image.width, naturalHeight: image.height, bytes: image.bytes, mimeType: image.mimeType };
}

export function videoMetadata(video: ImportedMedia): CanvasNodeMetadata {
    return { content: video.url, status: "success", naturalWidth: video.width, naturalHeight: video.height, bytes: video.bytes, mimeType: video.mimeType || "video/mp4" };
}
