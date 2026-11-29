import { describe, expect, it } from "vitest";

import {
    base64ByteLength,
    checkMediaFile,
    detectMediaMimeFromBytes,
    mediaKindOfMime,
    mimeFromFileName,
    normalizeMime,
    parseMediaDataUrl,
    WorkbenchMediaError,
} from "../src/workbench/media";
import { dataUrlByteLength, mp4DataUrl, pngDataUrl, webmDataUrl } from "./fixtures";

const ascii = (text: string): number[] => Array.from(text, (char) => char.charCodeAt(0));

describe("local media signatures", () => {
    it("recognizes the supported image and video headers", () => {
        expect(detectMediaMimeFromBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
        expect(detectMediaMimeFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
        expect(detectMediaMimeFromBytes(new Uint8Array([...ascii("GIF89a")]))).toBe("image/gif");
        expect(detectMediaMimeFromBytes(new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")]))).toBe("image/webp");
        expect(detectMediaMimeFromBytes(new Uint8Array([0, 0, 0, 0x1c, ...ascii("ftyp"), ...ascii("avif")]))).toBe("image/avif");
        expect(detectMediaMimeFromBytes(new Uint8Array([0, 0, 0, 0x18, ...ascii("ftyp"), ...ascii("isom")]))).toBe("video/mp4");
        expect(detectMediaMimeFromBytes(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe("video/webm");
        expect(detectMediaMimeFromBytes(new Uint8Array([...ascii("OggS")]))).toBe("video/ogg");
    });

    it("rejects scripts, text and unknown headers", () => {
        expect(detectMediaMimeFromBytes(new Uint8Array([...ascii("<svg")]))).toBeNull();
        expect(detectMediaMimeFromBytes(new Uint8Array([...ascii("<html>")]))).toBeNull();
        expect(detectMediaMimeFromBytes(new Uint8Array([0, 0, 0, 0]))).toBeNull();
    });
});

describe("media data URLs", () => {
    it("parses only local base64 media with a matching signature", () => {
        const png = pngDataUrl();
        const parsed = parseMediaDataUrl(png, "image");
        expect(parsed?.mimeType).toBe("image/png");
        expect(parsed?.bytes).toBe(dataUrlByteLength(png));
        expect(parseMediaDataUrl(mp4DataUrl(), "video")?.mimeType).toBe("video/mp4");
        expect(parseMediaDataUrl(webmDataUrl(), "video")?.mimeType).toBe("video/webm");
    });

    it("rejects remote, script, text, empty and mismatched payloads", () => {
        expect(parseMediaDataUrl("https://example.com/a.png", "image")).toBeNull();
        expect(parseMediaDataUrl("javascript:alert(1)", "image")).toBeNull();
        expect(parseMediaDataUrl("data:text/html;base64,PHNjcmlwdD4=", "image")).toBeNull();
        expect(parseMediaDataUrl("data:image/svg+xml;base64,PHN2Zz4=", "image")).toBeNull();
        expect(parseMediaDataUrl("data:image/png,abc", "image")).toBeNull();
        expect(parseMediaDataUrl("data:image/png;base64,", "image")).toBeNull();
        expect(parseMediaDataUrl("data:image/png;base64,AAAA", "image")).toBeNull();
        expect(parseMediaDataUrl(pngDataUrl().replace("image/png", "image/jpeg"), "image")).toBeNull();
        expect(parseMediaDataUrl(pngDataUrl(), "video")).toBeNull();
    });

    it("computes base64 byte length including padding", () => {
        expect(base64ByteLength("AAAA")).toBe(3);
        expect(base64ByteLength("AAA=")).toBe(2);
        expect(base64ByteLength("AA==")).toBe(1);
    });
});

describe("media file checks", () => {
    it("accepts supported image and video files within the byte budget", () => {
        expect(checkMediaFile({ name: "a.png", size: 100, type: "image/png" }, "image")).toBeNull();
        expect(checkMediaFile({ name: "a.mp4", size: 100, type: "video/mp4" }, "video")).toBeNull();
        expect(checkMediaFile({ name: "a.webm", size: 100, type: "" }, "video")).toBeNull();
    });

    it("rejects empty, oversized, unsupported and wrong-kind files", () => {
        expect(checkMediaFile({ name: "a.png", size: 0, type: "image/png" }, "image")).toContain("为空");
        expect(checkMediaFile({ name: "a.png", size: 13 * 1024 * 1024, type: "image/png" }, "image")).toContain("上限");
        expect(checkMediaFile({ name: "a.svg", size: 100, type: "image/svg+xml" }, "image")).toContain("仅支持");
        expect(checkMediaFile({ name: "a.png", size: 100, type: "image/png" }, "video")).toContain("不是");
        expect(checkMediaFile({ name: "a.exe", size: 100, type: "application/octet-stream" }, "image")).toContain("仅支持");
    });

    it("normalizes MIME aliases and maps extensions", () => {
        expect(normalizeMime("Image/JPG")).toBe("image/jpeg");
        expect(mediaKindOfMime("video/mp4")).toBe("video");
        expect(mediaKindOfMime("image/svg+xml")).toBeNull();
        expect(mimeFromFileName("A.PNG")).toBe("image/png");
        expect(mimeFromFileName("a.unknown")).toBeNull();
    });

    it("uses a typed media error for user-facing failures", () => {
        const error = new WorkbenchMediaError("decode-failed", "图片解码失败，未导入。");
        expect(error).toBeInstanceOf(Error);
        expect(error.code).toBe("decode-failed");
        expect(error.message).toContain("未导入");
    });
});
