// 打开项目前的本地素材复验：格式校验通过后，再实际解码图片/视频并比对记录的尺寸。
// 任一项失败时调用方不提交项目，当前画布保持原稿。
import { CanvasNodeType } from "@/types/canvas";
import { makeIssue, type WorkbenchIssue } from "./issues";
import { decodeLocalMediaSize, parseMediaDataUrl, WorkbenchMediaError } from "./media";
import type { WorkbenchProject } from "./project-format";

export async function verifyProjectMedia(project: WorkbenchProject): Promise<WorkbenchIssue[]> {
    const issues: WorkbenchIssue[] = [];
    for (let index = 0; index < project.nodes.length; index += 1) {
        const node = project.nodes[index];
        if (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video) continue;
        const kind = node.type === CanvasNodeType.Image ? "image" : "video";
        const path = `nodes[${index}].metadata.content`;
        const parsed = parseMediaDataUrl(node.metadata?.content, kind);
        if (!parsed) {
            issues.push(makeIssue("invalid-media", path, "本地素材无法识别。"));
            continue;
        }
        try {
            const size = await decodeLocalMediaSize(String(node.metadata?.content), kind);
            const expectedWidth = node.metadata?.naturalWidth;
            const expectedHeight = node.metadata?.naturalHeight;
            if (size.width !== expectedWidth || size.height !== expectedHeight) {
                issues.push(makeIssue("media-size-mismatch", path, "素材实际尺寸与项目记录不一致。"));
            }
        } catch (error) {
            issues.push(makeIssue("media-decode-failed", path, error instanceof WorkbenchMediaError ? error.message : "素材解码失败。"));
        }
    }
    return issues;
}
