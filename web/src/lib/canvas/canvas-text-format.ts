import { type CanvasNodeData } from "@/types/canvas";

/** 文本和 Markdown 共用节点，只有展示格式不同。 */
export function isMarkdownText(node: CanvasNodeData | null | undefined) {
    return node?.metadata?.textFormat === "markdown";
}

/**
 * 判断一个文本节点是否该按 Markdown 渲染：显式格式优先，其次看上传文件的 MIME 与扩展名。
 * 资产面板把 txt 与 md 合并成「文档」，渲染方式只能从节点自身推出来。
 */
export function isMarkdownDocument(node: CanvasNodeData | null | undefined) {
    if (!node) return false;
    if (isMarkdownText(node)) return true;
    const mimeType = (node.metadata?.mimeType || "").toLowerCase();
    if (mimeType.includes("markdown")) return true;
    return /\.(md|markdown)$/i.test(node.metadata?.originalFileName || node.title || "");
}
