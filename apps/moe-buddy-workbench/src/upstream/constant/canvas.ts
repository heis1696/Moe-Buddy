// 裁剪自上游 web/src/constant/canvas.ts（commit 9f2bd9f1）。
// 变更：标题改为中文字面量（移除 i18n），并移除插件类型解析（工作台只有内建节点）。
import { CanvasNodeType } from "@/types/canvas";
import type { CanvasNodeMetadata } from "@/types/canvas";

type CanvasNodeSpec = {
    width: number;
    height: number;
    title: string;
    metadata?: CanvasNodeMetadata;
};

export const NODE_DEFAULT_SIZE = {
    [CanvasNodeType.Image]: { width: 340, height: 240, title: "图片" },
    [CanvasNodeType.Text]: { width: 340, height: 240, title: "文本" },
    [CanvasNodeType.Config]: { width: 340, height: 240, title: "配置" },
    [CanvasNodeType.Video]: { width: 420, height: 236, title: "视频" },
    [CanvasNodeType.Audio]: { width: 340, height: 120, title: "音频" },
    [CanvasNodeType.Group]: { width: 760, height: 480, title: "分组" },
} satisfies Record<CanvasNodeType, { width: number; height: number; title: string }>;

export const NODE_SPECS = {
    [CanvasNodeType.Image]: {
        width: 340,
        height: 240,
        title: "图片",
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Text]: {
        width: 340,
        height: 240,
        title: "文本",
        metadata: { content: "", status: "idle", fontSize: 14 },
    },
    [CanvasNodeType.Config]: {
        width: 340,
        height: 240,
        title: "配置",
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Video]: {
        width: 420,
        height: 236,
        title: "视频",
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Audio]: {
        width: 340,
        height: 120,
        title: "音频",
        metadata: { content: "", status: "idle" },
    },
    [CanvasNodeType.Group]: {
        width: 760,
        height: 480,
        title: "分组",
        metadata: { status: "idle" },
    },
} satisfies Record<CanvasNodeType, CanvasNodeSpec>;

export function getNodeSpec(type: string): CanvasNodeSpec {
    if ((Object.values(CanvasNodeType) as string[]).includes(type)) return NODE_SPECS[type as CanvasNodeType];
    return { width: 340, height: 240, title: "节点", metadata: {} };
}
