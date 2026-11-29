import type { CanvasConnection, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import { CanvasNodeType } from "@/types/canvas";
import { base64ByteLength } from "../src/workbench/media";
import { RULE_NODE_SIZE, RULE_NODE_TITLE, RULE_NODE_TYPE, createDefaultCharacterActionRule } from "../src/workbench/rule-node";
import { PROJECT_FORMAT, PROJECT_VERSION } from "../src/workbench/limits";
import type { WorkbenchProject } from "../src/workbench/project-format";

function base64Of(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function concat(...parts: number[][]): Uint8Array {
    return new Uint8Array(parts.flat());
}

export function pngDataUrl(payload = 24): string {
    const bytes = concat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], Array.from({ length: payload }, (_, index) => (index * 7 + 1) % 256));
    return `data:image/png;base64,${base64Of(bytes)}`;
}

export function mp4DataUrl(payload = 24): string {
    const bytes = concat([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], Array.from({ length: payload }, (_, index) => (index * 11 + 3) % 256));
    return `data:video/mp4;base64,${base64Of(bytes)}`;
}

export function webmDataUrl(payload = 16): string {
    const bytes = concat([0x1a, 0x45, 0xdf, 0xa3], Array.from({ length: payload }, (_, index) => (index * 5 + 1) % 256));
    return `data:video/webm;base64,${base64Of(bytes)}`;
}

export function dataUrlByteLength(url: string): number {
    return base64ByteLength(url.slice(url.indexOf(",") + 1));
}

export function makeTextNode(id = "text-1", overrides: Partial<CanvasNodeData> = {}): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Text,
        title: "文本",
        position: { x: 0, y: 0 },
        width: 340,
        height: 240,
        metadata: { content: "合成文本", status: "idle", fontSize: 14 },
        ...overrides,
    };
}

export function makeImageNode(id = "image-1", overrides: Partial<CanvasNodeData> = {}, metadata: Partial<CanvasNodeMetadata> = {}): CanvasNodeData {
    const content = pngDataUrl();
    return {
        id,
        type: CanvasNodeType.Image,
        title: "图片",
        position: { x: 400, y: 0 },
        width: 640,
        height: 320,
        metadata: { content, status: "success", naturalWidth: 120, naturalHeight: 80, bytes: dataUrlByteLength(content), mimeType: "image/png", ...metadata },
        ...overrides,
    };
}

export function makeVideoNode(id = "video-1", overrides: Partial<CanvasNodeData> = {}, metadata: Partial<CanvasNodeMetadata> = {}): CanvasNodeData {
    const content = mp4DataUrl();
    return {
        id,
        type: CanvasNodeType.Video,
        title: "视频",
        position: { x: 800, y: 0 },
        width: 640,
        height: 360,
        metadata: { content, status: "success", naturalWidth: 1280, naturalHeight: 720, bytes: dataUrlByteLength(content), mimeType: "video/mp4", ...metadata },
        ...overrides,
    };
}

export function makeRuleNode(id = "rule-1", overrides: Partial<CanvasNodeData> = {}): CanvasNodeData {
    return {
        id,
        type: RULE_NODE_TYPE,
        title: RULE_NODE_TITLE,
        position: { x: 1200, y: 0 },
        width: RULE_NODE_SIZE.width,
        height: RULE_NODE_SIZE.height,
        metadata: { status: "idle", rule: createDefaultCharacterActionRule() },
        ...overrides,
    };
}

export function makeConnection(id = "conn-1", fromNodeId = "text-1", toNodeId = "image-1"): CanvasConnection {
    return { id, fromNodeId, toNodeId };
}

export function makeProject(overrides: Partial<WorkbenchProject> = {}): WorkbenchProject {
    const nodes = overrides.nodes ?? [makeTextNode(), makeImageNode(), makeVideoNode(), makeRuleNode()];
    const connections = overrides.connections ?? (overrides.nodes ? [] : [makeConnection("conn-1", "text-1", "image-1"), makeConnection("conn-2", "rule-1", "video-1")]);
    return {
        format: PROJECT_FORMAT,
        version: PROJECT_VERSION,
        name: "合成项目",
        viewport: { x: 40, y: 20, k: 0.8 },
        backgroundMode: "dots",
        nodes,
        connections,
        ...overrides,
    };
}
