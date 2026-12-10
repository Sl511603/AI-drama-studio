import { describe, expect, test } from "bun:test";

import { buildCanvasAssetCatalog, CANVAS_ASSET_KIND_LABELS, CANVAS_ASSET_KINDS, canvasAssetKind } from "@/lib/canvas/canvas-asset-catalog";
import { documentDownloadExtension, normalizeDocumentText, truncateDocumentText, CANVAS_DOCUMENT_MAX_TEXT_CHARS } from "@/lib/canvas/canvas-document-text";
import { isMarkdownDocument } from "@/lib/canvas/canvas-text-format";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function textNode(id: string, title: string, metadata: Partial<CanvasNodeData["metadata"]> = {}): CanvasNodeData {
    return { id, type: CanvasNodeType.Text, title, position: { x: 0, y: 0 }, width: 360, height: 240, metadata: { content: "正文", status: "success", ...metadata } };
}

describe("资产目录的文档分类", () => {
    test("txt / md / docx 都归入同一个「文档」分类", () => {
        const nodes = [textNode("a", "梗概.txt"), textNode("b", "大纲.md"), textNode("c", "剧本.docx", { content: "雨夜追逐", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })];
        expect(nodes.map((node) => canvasAssetKind(node))).toEqual(["document", "document", "document"]);
        const groups = buildCanvasAssetCatalog(nodes);
        expect(CANVAS_ASSET_KINDS).toEqual(["document", "image", "video", "audio"]);
        const documents = groups.find((group) => group.kind === "document")!;
        expect(documents.label).toBe("文档");
        expect(documents.entries).toHaveLength(3);
        expect(groups.some((group) => (group.kind as string) === "markdown")).toBe(false);
    });

    test("没有正文也没有资源的文本节点不算资产", () => {
        expect(canvasAssetKind(textNode("empty", "空节点", { content: "" }))).toBeNull();
        expect(CANVAS_ASSET_KIND_LABELS.document).toBe("文档");
    });

    test("Markdown 由节点自身判定，与资产分类无关", () => {
        expect(isMarkdownDocument(textNode("md", "大纲.md"))).toBe(true);
        expect(isMarkdownDocument(textNode("md2", "大纲", { mimeType: "text/markdown" }))).toBe(true);
        expect(isMarkdownDocument(textNode("md3", "大纲", { textFormat: "markdown" }))).toBe(true);
        expect(isMarkdownDocument(textNode("txt", "梗概.txt"))).toBe(false);
        expect(isMarkdownDocument(textNode("docx", "剧本.docx", { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }))).toBe(false);
    });

    test("下载扩展名跟随节点的 Markdown 语义", () => {
        expect(documentDownloadExtension(textNode("md", "大纲.md"))).toBe("md");
        expect(documentDownloadExtension(textNode("md2", "大纲", { textFormat: "markdown" }))).toBe("md");
        expect(documentDownloadExtension(textNode("txt", "梗概.txt"))).toBe("txt");
        expect(documentDownloadExtension(textNode("docx", "剧本.docx"))).toBe("txt");
    });
});

describe("文档正文规整", () => {
    test("统一换行、去掉行尾空白、压缩空行", () => {
        expect(normalizeDocumentText("第一行  \r\n\r\n\r\n\r\n第二行\t\n")).toBe("第一行\n\n第二行");
    });

    test("超长正文按上限截断并注明", () => {
        const long = "字".repeat(CANVAS_DOCUMENT_MAX_TEXT_CHARS + 10);
        const result = truncateDocumentText(long);
        expect(result.length).toBeGreaterThan(CANVAS_DOCUMENT_MAX_TEXT_CHARS);
        expect(result.startsWith("字".repeat(10))).toBe(true);
        expect(result).toContain("已截断");
        expect(truncateDocumentText("短正文")).toBe("短正文");
    });
});
