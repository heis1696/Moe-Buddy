// 工作台节点操作：媒体节点构造、删除连带清理、复制。纯函数，配套测试见 history.test.ts 同目录。
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type Position } from "@/types/canvas";
import { imageMetadata, videoMetadata, type ImportedMedia } from "@/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { WORKBENCH_LIMITS } from "./limits";
import { normalizeCharacterActionRule } from "./rule-node";

export function buildMediaNode(kind: "image" | "video", media: ImportedMedia, worldPosition: Position, title?: string): CanvasNodeData {
    const size = fitNodeSize(media.width, media.height);
    const metadata: CanvasNodeMetadata = kind === "image" ? imageMetadata(media) : videoMetadata(media);
    return {
        id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: kind === "image" ? CanvasNodeType.Image : CanvasNodeType.Video,
        title: (title || (kind === "image" ? "图片" : "视频")).slice(0, WORKBENCH_LIMITS.maxTitleLength),
        position: { x: worldPosition.x - size.width / 2, y: worldPosition.y - size.height / 2 },
        width: size.width,
        height: size.height,
        metadata,
    };
}

// 删除节点时一并移除与其相连的连线。
export function withoutNodes(nodes: CanvasNodeData[], connections: CanvasConnection[], removedIds: ReadonlySet<string>): { nodes: CanvasNodeData[]; connections: CanvasConnection[] } {
    return {
        nodes: nodes.filter((node) => !removedIds.has(node.id)),
        connections: connections.filter((connection) => !removedIds.has(connection.fromNodeId) && !removedIds.has(connection.toNodeId)),
    };
}

export function duplicateNodes(nodes: CanvasNodeData[], selectedIds: ReadonlySet<string>, offset = 24): CanvasNodeData[] {
    return nodes
        .filter((node) => selectedIds.has(node.id))
        .map((node) => ({
            ...node,
            id: `${node.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            position: { x: node.position.x + offset, y: node.position.y + offset },
            metadata: node.metadata ? { ...node.metadata, ...(node.metadata.rule !== undefined ? { rule: normalizeCharacterActionRule(node.metadata.rule) } : {}) } : undefined,
        }));
}
