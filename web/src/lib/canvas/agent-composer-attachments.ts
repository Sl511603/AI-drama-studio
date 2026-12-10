// Agent 输入框附件：在画布里，粘贴、拖入、上传的图片和转换的长文本都先成为画布节点，
// 再以节点引用（@[node:ID]）随消息发出，Agent 能看图，也能拿它当生成参考，后端不用改。
// 这里只放纯函数：附件状态签名、发送前补引用、选区合并、文件校验和复制文本。
import { canvasNodeMentionToken, canvasResourceMentionToken, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { CanvasNodeData } from "@/types/canvas";

/** 附件种类：与画布节点、后端解析器一一对应。 */
export type AgentAttachmentKind = "image" | "video" | "audio" | "text";

/** 每条消息最多附带的附件数（所有种类合计）。 */
export const AGENT_ATTACHMENT_MAX = 12;
/** 按种类的条数上限：视频/音频体积大且解析要抽帧或转写，单独收口。 */
export const AGENT_ATTACHMENT_LIMITS: Record<AgentAttachmentKind, number> = { image: 9, video: 3, audio: 3, text: 5 };
/** 粘贴的文字超过这个字数时，建议转成画布文本节点再引用。 */
export const AGENT_LONG_TEXT_CHARS = 2000;
const AGENT_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const AGENT_VIDEO_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm", "video/x-matroska", "video/x-m4v"]);
const AGENT_AUDIO_TYPES = new Set(["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/mp4", "audio/m4a", "audio/aac", "audio/ogg", "audio/flac", "audio/x-flac"]);
const AGENT_TEXT_EXTENSIONS = /\.(md|markdown|txt|docx|doc)$/iu;
const AGENT_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif)$/iu;
const AGENT_VIDEO_EXTENSIONS = /\.(mp4|mov|webm|mkv|m4v)$/iu;
const AGENT_AUDIO_EXTENSIONS = /\.(mp3|wav|m4a|aac|ogg|flac)$/iu;

/**
 * 按 MIME 判附件种类，MIME 缺失（.md / .doc 常见）时退回扩展名。
 * 返回 null 表示不支持，调用方据此给出可读的拒绝原因。
 */
export function agentAttachmentKindOf(file: Pick<File, "name" | "type">): AgentAttachmentKind | null {
    const type = (file.type || "").toLowerCase();
    if (AGENT_IMAGE_TYPES.has(type) || (!type && AGENT_IMAGE_EXTENSIONS.test(file.name))) return "image";
    if (AGENT_VIDEO_TYPES.has(type) || AGENT_VIDEO_EXTENSIONS.test(file.name)) return "video";
    if (AGENT_AUDIO_TYPES.has(type) || AGENT_AUDIO_EXTENSIONS.test(file.name)) return "audio";
    if (type.startsWith("text/") || AGENT_TEXT_EXTENSIONS.test(file.name)) return "text";
    return null;
}

export function agentAttachmentKindLabel(kind: AgentAttachmentKind) {
    return kind === "image" ? "图片" : kind === "video" ? "视频" : kind === "audio" ? "音频" : "文档";
}

export type AgentAttachmentStatus = "pending" | "uploading" | "ready" | "error" | "local_only";
export type AgentAttachmentState = { status: AgentAttachmentStatus; progress?: number; error?: string };

/** 同一个文件的去重键：同一次粘贴里 files 和 items 会给出同一张图。 */
export function agentAttachmentFileKey(file: Pick<File, "name" | "size" | "lastModified">) {
    return `${file.name}:${file.size}:${file.lastModified}`;
}

/**
 * 附件节点的上传状态签名。画布每次拖动、编辑都会重新发布节点，面板只在签名变化时重渲染。
 * 节点还没出现在画布上（占位图正在读取尺寸）时为 pending。
 */
export function agentAttachmentStatusKey(nodes: readonly CanvasNodeData[] | undefined, nodeIdsCsv: string): string {
    if (!nodeIdsCsv) return "";
    return nodeIdsCsv
        .split(",")
        .map((id) => {
            const metadata = nodes?.find((node) => node.id === id)?.metadata;
            if (!nodes?.some((node) => node.id === id)) return `${id}=pending`;
            if (metadata?.fileUpload === "uploading") return `${id}=uploading:${metadata.fileUploadProgress ?? ""}`;
            if (metadata?.fileUpload === "error") return `${id}=error:${encodeURIComponent(metadata.errorDetails || "")}`;
            // storageKey 不是服务端资源，说明只存在本机，Agent 在服务端读不到这张图。
            if (metadata?.storageKey && !metadata.storageKey.startsWith("resource:")) return `${id}=local_only`;
            return `${id}=ready`;
        })
        .join("|");
}

export function parseAgentAttachmentStatus(key: string): Map<string, AgentAttachmentState> {
    const states = new Map<string, AgentAttachmentState>();
    for (const part of key ? key.split("|") : []) {
        const split = part.indexOf("=");
        const id = part.slice(0, split);
        const rest = part.slice(split + 1);
        const colon = rest.indexOf(":");
        const status = (colon < 0 ? rest : rest.slice(0, colon)) as AgentAttachmentStatus;
        const extra = colon < 0 ? "" : rest.slice(colon + 1);
        if (status === "uploading") states.set(id, { status, ...(extra ? { progress: Number(extra) } : {}) });
        else if (status === "error") states.set(id, { status, error: decodeURIComponent(extra) || "上传失败" });
        else states.set(id, { status });
    }
    return states;
}

/** 发送前：把附件节点的引用补到正文末尾，正文里已经引用过的跳过。 */
export function appendAgentNodeReferences(text: string, nodeIds: readonly string[]) {
    const missing = [...new Set(nodeIds)].map(canvasNodeMentionToken).filter((token) => !text.includes(token));
    if (!missing.length) return text;
    const body = text.replace(/\s+$/u, "");
    return body ? `${body}\n${missing.join(" ")}` : missing.join(" ");
}

/** 移除附件时，正文里对它的引用一起去掉。 */
export function removeAgentNodeReference(text: string, nodeId: string) {
    const token = canvasNodeMentionToken(nodeId);
    if (!text.includes(token)) return text;
    return text
        .split(token)
        .join("")
        .replace(/[ \t]{2,}/gu, " ")
        .replace(/[ \t]+\n/gu, "\n")
        .trim();
}

/** 长文本转节点：把正文里刚粘贴的那段换成节点引用；找不到原文时返回 null。 */
export function replaceAgentPastedText(text: string, pasted: string, token: string): string | null {
    const normalize = (value: string) => value.replace(/\r\n?/gu, "\n");
    const source = normalize(text);
    const target = normalize(pasted);
    for (const candidate of [target, target.trim()]) {
        const index = candidate ? source.indexOf(candidate) : -1;
        if (index >= 0) return `${source.slice(0, index)}${token} ${source.slice(index + candidate.length)}`.trim();
    }
    return null;
}

/** 附件节点排在选区前面作为重点，去重后最多 limit 个，超出的只报数量。 */
export function mergeAgentFocusNodeIds(priority: readonly string[], selected: readonly string[], limit: number) {
    const merged = [...new Set([...priority, ...selected])];
    return { focusNodeIds: merged.slice(0, limit), focusNodeOmittedCount: Math.max(0, merged.length - limit) };
}

export type AgentAcceptedFile = { file: File; kind: AgentAttachmentKind };
export type AgentAttachmentFileCheck = { accepted: AgentAcceptedFile[]; problems: string[]; hasGif: boolean };

/** 粘贴、拖入、上传共用的校验：图片 / 视频 / 音频 / 文档分开计数，单文件大小统一按上传上限约束。 */
export function checkAgentAttachmentFiles(
    files: readonly File[],
    options: { existingCount: number; existingKeys: ReadonlySet<string>; maxBytes: number; existingKinds?: readonly AgentAttachmentKind[] },
): AgentAttachmentFileCheck {
    const seen = new Set<string>();
    const accepted: AgentAcceptedFile[] = [];
    const problems: string[] = [];
    const counts: Record<AgentAttachmentKind, number> = { image: 0, video: 0, audio: 0, text: 0 };
    for (const kind of options.existingKinds || []) counts[kind] += 1;
    let hasGif = false;
    for (const file of files) {
        const key = agentAttachmentFileKey(file);
        if (seen.has(key)) continue;
        seen.add(key);
        if (options.existingKeys.has(key)) {
            problems.push(`「${file.name || "文件"}」已经添加过`);
            continue;
        }
        if (/^image\/hei[cf]/u.test(file.type) || /\.(heic|heif)$/iu.test(file.name)) {
            problems.push("暂不支持 HEIC 图片，请导出为 JPG 或 PNG 后再添加");
            continue;
        }
        const kind = agentAttachmentKindOf(file);
        if (!kind) {
            problems.push(`「${file.name || "文件"}」格式不支持：可添加图片、视频、音频或 MD / TXT / DOCX / DOC`);
            continue;
        }
        if (file.size > options.maxBytes) {
            problems.push(`「${file.name || "文件"}」超过 ${Math.round(options.maxBytes / 1024 / 1024)}MB 上传上限`);
            continue;
        }
        if (options.existingCount + accepted.length >= AGENT_ATTACHMENT_MAX) {
            problems.push(`每条消息最多 ${AGENT_ATTACHMENT_MAX} 个附件`);
            break;
        }
        if (counts[kind] >= AGENT_ATTACHMENT_LIMITS[kind]) {
            problems.push(`每条消息最多 ${AGENT_ATTACHMENT_LIMITS[kind]} 个${agentAttachmentKindLabel(kind)}`);
            continue;
        }
        counts[kind] += 1;
        if (file.type === "image/gif") hasGif = true;
        accepted.push({ file, kind });
    }
    return { accepted: accepted, problems: [...new Set(problems)], hasGif };
}

/** 复制消息：引用令牌换成「@名称」，保留换行；找不到名称的引用写成「@引用」。 */
export function agentCopyText(text: string, references: readonly CanvasResourceReference[]) {
    let value = text;
    for (const reference of references) {
        const token = canvasResourceMentionToken(reference);
        if (token.startsWith("@[") && value.includes(token)) value = value.split(token).join(`@${reference.label || reference.title || "引用"}`);
    }
    return value.replace(/@\[[^\]]+\]/gu, "@引用");
}
