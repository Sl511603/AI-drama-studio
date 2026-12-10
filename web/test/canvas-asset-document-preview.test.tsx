import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { CanvasAssetPreview } from "@/components/canvas/canvas-asset-preview";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function documentNode(id: string, title: string, content: string, metadata: Partial<CanvasNodeData["metadata"]> = {}): CanvasNodeData {
    return { id, type: CanvasNodeType.Text, title, position: { x: 0, y: 0 }, width: 360, height: 240, metadata: { content, status: "success", ...metadata } };
}

test("合并后的「文档」分类里，Markdown 按渲染结果展示", () => {
    const html = renderToStaticMarkup(<CanvasAssetPreview node={documentNode("md", "大纲.md", "# 标题\n\n- 一\n- 二")} kind="document" />);
    expect(html).toContain("ai-message-markdown-heading");
    expect(html).toContain("ai-message-markdown-list-item");
    expect(html).not.toContain("<pre");
});

test("普通文本文档保持原样输出，不做 Markdown 加工", () => {
    const html = renderToStaticMarkup(<CanvasAssetPreview node={documentNode("txt", "梗概.txt", "第一场：雨夜\n第二场：霓虹")} kind="document" />);
    expect(html).toContain("<pre");
    expect(html).toContain("第一场：雨夜");
    expect(html).not.toContain("ai-message-markdown");
});

test("上传的 docx 节点用 MIME 判断，不按 Markdown 渲染", () => {
    const html = renderToStaticMarkup(<CanvasAssetPreview node={documentNode("docx", "剧本.docx", "雨夜追逐戏", { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })} kind="document" />);
    expect(html).toContain("<pre");
    expect(html).toContain("雨夜追逐戏");
});
