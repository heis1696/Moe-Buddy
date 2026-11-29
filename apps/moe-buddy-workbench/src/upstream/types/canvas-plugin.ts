// 裁剪自上游 web/src/types/canvas-plugin.ts（commit 9f2bd9f1）。
// 工作台不接入插件运行时，只保留内建节点注册所需的定义字段。
import type { ReactNode } from "react";

import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

export type CanvasNodeResource = { kind: "image" | "video" | "audio" | "text"; text?: string; url?: string };

export type CanvasNodeDefinition = {
    type: string;
    title: string;
    icon?: ReactNode;
    minimapColor?: string;
    defaultSize: { width: number; height: number };
    defaultMetadata?: CanvasNodeMetadata;
    hasSourceHandle?: boolean;
    interactionToggle?: boolean;
    forceInteractive?: (node: CanvasNodeData) => boolean;
    transparentBackground?: boolean;
    keepAspectRatio?: (node: CanvasNodeData) => boolean;
    hidePanel?: boolean;
    resource?: (node: CanvasNodeData) => CanvasNodeResource | null;
};
