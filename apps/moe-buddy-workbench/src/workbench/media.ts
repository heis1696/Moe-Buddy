// 本地素材导入：只接受白名单内的图片/视频格式，校验文件签名后再解码真实尺寸。
// 解码失败直接报错，不生成占位尺寸；项目里也只接受 data: URL，不接受远程地址或脚本。
import type { ImportedMedia } from "@/lib/canvas/canvas-node-factory";
import { WORKBENCH_LIMITS } from "./limits";

export type MediaKind = "image" | "video";

export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"] as const;
export const VIDEO_MIME_TYPES = ["video/mp4", "video/webm", "video/ogg"] as const;
export const IMAGE_ACCEPT = IMAGE_MIME_TYPES.join(",");
export const VIDEO_ACCEPT = VIDEO_MIME_TYPES.join(",");

const EXTENSION_MIME: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    avif: "image/avif",
    mp4: "video/mp4",
    webm: "video/webm",
    ogv: "video/ogg",
    ogg: "video/ogg",
};

export class WorkbenchMediaError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "WorkbenchMediaError";
        this.code = code;
    }
}

export function normalizeMime(value: string | undefined | null): string {
    const mime = (value || "").split(";")[0].trim().toLowerCase();
    if (mime === "image/jpg" || mime === "image/pjpeg") return "image/jpeg";
    return mime;
}

export function mediaKindOfMime(mime: string): MediaKind | null {
    const normalized = normalizeMime(mime);
    if ((IMAGE_MIME_TYPES as readonly string[]).includes(normalized)) return "image";
    if ((VIDEO_MIME_TYPES as readonly string[]).includes(normalized)) return "video";
    return null;
}

export function mimeFromFileName(name: string): string | null {
    const extension = name.split(".").pop()?.toLowerCase() || "";
    return EXTENSION_MIME[extension] || null;
}

export function mediaByteLimit(kind: MediaKind): number {
    return kind === "image" ? WORKBENCH_LIMITS.maxImageBytes : WORKBENCH_LIMITS.maxVideoBytes;
}

export function formatByteLimit(bytes: number): string {
    return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.round(bytes / 1024)} KB`;
}

// 只检查文件元数据，供导入前快速拒绝；内容签名随后由 parseMediaDataUrl 再校验。
export function checkMediaFile(file: { name: string; size: number; type: string }, kind: MediaKind): string | null {
    if (!Number.isFinite(file.size) || file.size <= 0) return "素材文件为空。";
    const limit = mediaByteLimit(kind);
    if (file.size > limit) return `素材超过 ${formatByteLimit(limit)} 上限。`;
    const declared = normalizeMime(file.type);
    const fromName = mimeFromFileName(file.name);
    const mime = declared || fromName || "";
    const mimeKind = mediaKindOfMime(mime);
    if (!mimeKind) return kind === "image" ? "仅支持 PNG、JPEG、WebP、GIF 或 AVIF 图片。" : "仅支持 MP4、WebM 或 Ogg 视频。";
    if (mimeKind !== kind) return kind === "image" ? "所选文件不是受支持的图片。" : "所选文件不是受支持的视频。";
    return null;
}

export function base64ByteLength(base64: string): number {
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    return Math.floor((base64.length * 3) / 4) - padding;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
    let result = "";
    for (let index = start; index < end && index < bytes.length; index += 1) result += String.fromCharCode(bytes[index]);
    return result;
}

// 按文件头识别真实类型；不认识的格式一律拒绝。
export function detectMediaMimeFromBytes(bytes: Uint8Array): string | null {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 6) {
        const gif = ascii(bytes, 0, 6);
        if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
    }
    if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
    if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
        const brand = ascii(bytes, 8, 12);
        if (brand === "avif" || brand === "avis") return "image/avif";
        if (["isom", "iso2", "iso5", "iso6", "mp41", "mp42", "M4V ", "avc1", "dash", "msdh", "msix"].includes(brand)) return "video/mp4";
    }
    if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
    if (bytes.length >= 4 && ascii(bytes, 0, 4) === "OggS") return "video/ogg";
    return null;
}

function decodeBase64Prefix(base64: string, maxBytes: number): Uint8Array | null {
    const prefixLength = Math.min(base64.length, Math.ceil(maxBytes / 3) * 4);
    const prefix = base64.slice(0, prefixLength);
    try {
        const binary = atob(prefix);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        return bytes;
    } catch {
        return null;
    }
}

export type ParsedMediaDataUrl = {
    mimeType: string;
    base64: string;
    bytes: number;
};

// 严格解析项目中的本地素材地址：仅 data:<白名单 MIME>;base64,<合法 base64>，且文件头必须与 MIME 一致。
export function parseMediaDataUrl(value: unknown, expectedKind?: MediaKind): ParsedMediaDataUrl | null {
    if (typeof value !== "string" || value.length === 0) return null;
    const match = /^data:([a-z0-9.+/-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
    if (!match) return null;
    const mimeType = normalizeMime(match[1]);
    const kind = mediaKindOfMime(mimeType);
    if (!kind) return null;
    if (expectedKind && kind !== expectedKind) return null;
    const base64 = match[2];
    if (base64.length === 0 || base64.length % 4 !== 0) return null;
    const bytes = base64ByteLength(base64);
    if (bytes <= 0) return null;
    const prefix = decodeBase64Prefix(base64, 64);
    if (!prefix) return null;
    const sniffed = detectMediaMimeFromBytes(prefix);
    if (sniffed !== mimeType) return null;
    return { mimeType, base64, bytes };
}

export function readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            if (typeof reader.result === "string" && reader.result.startsWith("data:")) resolve(reader.result);
            else reject(new WorkbenchMediaError("read-failed", "无法读取素材文件。"));
        };
        reader.onerror = () => reject(new WorkbenchMediaError("read-failed", "无法读取素材文件。"));
        reader.readAsDataURL(file);
    });
}

function decodeImageSize(url: string): Promise<{ width: number; height: number }> {
    return new Promise((resolve, reject) => {
        const image = new Image();
        let settled = false;
        const finish = (width: number, height: number, error?: WorkbenchMediaError) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            image.onload = null;
            image.onerror = null;
            if (error) reject(error);
            else resolve({ width, height });
        };
        const timer = window.setTimeout(() => finish(0, 0, new WorkbenchMediaError("decode-timeout", "图片读取超时，未导入。")), 15_000);
        image.onload = () => {
            const width = image.naturalWidth;
            const height = image.naturalHeight;
            if (width > 0 && height > 0) finish(width, height);
            else finish(0, 0, new WorkbenchMediaError("decode-failed", "无法识别图片尺寸，未导入。"));
        };
        image.onerror = () => finish(0, 0, new WorkbenchMediaError("decode-failed", "图片解码失败，未导入。"));
        image.src = url;
    });
}

function decodeVideoSize(url: string): Promise<{ width: number; height: number }> {
    return new Promise((resolve, reject) => {
        const video = document.createElement("video");
        let settled = false;
        const finish = (width: number, height: number, error?: WorkbenchMediaError) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            video.onloadedmetadata = null;
            video.onerror = null;
            if (error) reject(error);
            else resolve({ width, height });
        };
        const timer = window.setTimeout(() => finish(0, 0, new WorkbenchMediaError("decode-timeout", "视频读取超时，未导入。")), 20_000);
        video.preload = "metadata";
        video.muted = true;
        video.onloadedmetadata = () => {
            const width = video.videoWidth;
            const height = video.videoHeight;
            if (width > 0 && height > 0) finish(width, height);
            else finish(0, 0, new WorkbenchMediaError("decode-failed", "无法识别视频尺寸，未导入。"));
        };
        video.onerror = () => finish(0, 0, new WorkbenchMediaError("decode-failed", "视频解码失败，未导入。"));
        video.src = url;
    });
}

// 项目打开时复验素材真实尺寸；解码失败由调用方保留原稿并提示。
export function decodeLocalMediaSize(url: string, kind: MediaKind): Promise<{ width: number; height: number }> {
    return kind === "image" ? decodeImageSize(url) : decodeVideoSize(url);
}

// 浏览器导入入口：元数据检查、读取、文件头校验、真实尺寸解码，任一步失败都不返回节点数据。
export async function importLocalMedia(file: File, kind: MediaKind): Promise<ImportedMedia> {
    const metadataIssue = checkMediaFile({ name: file.name, size: file.size, type: file.type }, kind);
    if (metadataIssue) throw new WorkbenchMediaError("unsupported-media", metadataIssue);
    const declared = normalizeMime(file.type) || mimeFromFileName(file.name) || "";
    if (!declared) throw new WorkbenchMediaError("unsupported-media", "无法识别素材类型。");
    const rawUrl = await readFileAsDataUrl(file);
    const comma = rawUrl.indexOf(",");
    if (comma < 0) throw new WorkbenchMediaError("read-failed", "无法读取素材文件。");
    // FileReader 在部分系统上会写入 application/octet-stream；用已核实的类型重建 data URL 后再校验签名。
    const url = `data:${declared};base64,${rawUrl.slice(comma + 1)}`;
    const parsed = parseMediaDataUrl(url, kind);
    if (!parsed) throw new WorkbenchMediaError("invalid-media", "素材内容与文件类型不一致，未导入。");
    if (parsed.bytes > mediaByteLimit(kind)) throw new WorkbenchMediaError("oversized-media", `素材超过 ${formatByteLimit(mediaByteLimit(kind))} 上限。`);
    if (declared !== parsed.mimeType) throw new WorkbenchMediaError("invalid-media", "素材内容与文件类型不一致，未导入。");
    const size = kind === "image" ? await decodeImageSize(url) : await decodeVideoSize(url);
    return { url, width: size.width, height: size.height, bytes: parsed.bytes, mimeType: parsed.mimeType };
}
