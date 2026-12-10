import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

/** docx 的 MIME；浏览器有时不给 type，所以还要看扩展名。 */
export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const LEGACY_DOC_MIME = "application/msword";

/** 单篇文档可编辑正文的上限；超过就截断并在末尾注明，避免把几十兆的稿子塞进画布节点。 */
export const CANVAS_DOCUMENT_MAX_TEXT_CHARS = 200_000;

type DocumentNode = Pick<CanvasNodeData, "title" | "metadata">;

function documentName(node: DocumentNode) {
    return String(node.metadata?.originalFileName || node.title || "");
}

export function isDocxDocument(node: DocumentNode) {
    const mime = (node.metadata?.mimeType || "").toLowerCase();
    return mime === DOCX_MIME || /\.docx$/i.test(documentName(node));
}

export function isLegacyWordDocument(node: DocumentNode) {
    const mime = (node.metadata?.mimeType || "").toLowerCase();
    return (mime === LEGACY_DOC_MIME || /\.doc$/i.test(documentName(node))) && !isDocxDocument(node);
}

/** 纯文本类（txt / md）之外，只有 docx 能抽正文；旧版 doc 是 OLE 二进制，前端不解析。 */
export function isReadableDocument(node: DocumentNode) {
    return node.metadata?.mimeType === "text/plain" || /\.txt$/i.test(documentName(node)) || isDocxDocument(node);
}

/** 上传的 Word 文档在正文抽取完成前只存了一行说明，需要补抽正文才能编辑。 */
export function needsDocumentTextExtraction(node: DocumentNode) {
    if (!node.metadata?.storageKey) return false;
    if (!isDocxDocument(node)) return false;
    return node.metadata?.documentTextExtracted !== true;
}

/** 逐节点遍历 docx 的 document.xml，把段落、制表符、换行还原成可编辑正文。 */
export function docxXmlToText(xml: string) {
    const parsed = new DOMParser().parseFromString(xml, "application/xml");
    if (parsed.getElementsByTagName("parsererror").length) return "";
    const body = Array.from(parsed.getElementsByTagName("*")).find((element) => element.localName === "body");
    if (!body) return "";
    const chunks: string[] = [];
    walkDocx(body, chunks);
    return normalizeDocumentText(chunks.join(""));
}

function walkDocx(element: Element, chunks: string[]) {
    for (const child of Array.from(element.children)) {
        switch (child.localName) {
            case "t":
                chunks.push(child.textContent || "");
                continue;
            case "tab":
                chunks.push("\t");
                continue;
            case "br":
            case "cr":
                chunks.push("\n");
                continue;
            case "delText":
                // 修订模式下已删除的文字不属于正文。
                continue;
            default:
                walkDocx(child, chunks);
                if (child.localName === "p") chunks.push("\n");
                else if (child.localName === "tc") chunks.push("\t");
                else if (child.localName === "tr") chunks.push("\n");
        }
    }
}

export function normalizeDocumentText(text: string) {
    return text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.replace(/[ \t]+$/g, ""))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export function truncateDocumentText(text: string) {
    if (text.length <= CANVAS_DOCUMENT_MAX_TEXT_CHARS) return text;
    return `${text.slice(0, CANVAS_DOCUMENT_MAX_TEXT_CHARS)}\n\n（正文超过 ${CANVAS_DOCUMENT_MAX_TEXT_CHARS.toLocaleString("zh-CN")} 字，已截断）`;
}

/** 解析一个本地文件（上传或拖入）的正文；仅支持 txt / md / docx。 */
export async function readDocumentTextFromBlob(blob: Blob, fileName: string) {
    if (/\.docx$/i.test(fileName) || blob.type === DOCX_MIME) {
        return truncateDocumentText(docxXmlToText(await readDocxXml(await blob.arrayBuffer())));
    }
    if (/\.doc$/i.test(fileName) || blob.type === LEGACY_DOC_MIME) {
        throw new Error("旧版 Word（.doc）无法直接解析，请另存为 .docx 后再上传");
    }
    return truncateDocumentText(normalizeDocumentText(await blob.text()));
}

/** 从已上传资源里补抽正文：用于本轮之前上传、节点上只留了一行说明的 Word 文档。 */
export async function readStoredDocumentText(node: CanvasNodeData, resolveUrl: (storageKey: string, fallback: string) => Promise<string>) {
    const storageKey = node.metadata?.storageKey;
    const fileName = documentName(node);
    if (storageKey) {
        const url = await resolveUrl(storageKey, "");
        if (url) {
            const response = await fetch(url);
            if (response.ok) return readDocumentTextFromBlob(await response.blob(), fileName);
        }
    }
    const inline = (node.metadata?.content || "").trim();
    if (inline) return inline;
    throw new Error("无法读取该文档正文，请重新上传");
}

async function readDocxXml(data: ArrayBuffer) {
    const { unzipSync, strFromU8 } = await import("fflate");
    let entries: Record<string, Uint8Array>;
    try {
        entries = unzipSync(new Uint8Array(data));
    } catch {
        throw new Error("文件不是有效的 .docx（无法解开压缩包）");
    }
    const documentXml = entries["word/document.xml"];
    if (!documentXml) throw new Error("文件不是有效的 .docx（缺少正文）");
    return strFromU8(documentXml);
}

/** 文本节点的下载扩展名：Markdown 存回 .md，其余按纯文本。 */
export function documentDownloadExtension(node: CanvasNodeData) {
    if (node.metadata?.textFormat === "markdown") return "md";
    if (/\.markdown$/i.test(documentName(node))) return "markdown";
    if (/\.md$/i.test(documentName(node))) return "md";
    if (node.type === CanvasNodeType.Text && node.metadata?.mimeType === "text/markdown") return "md";
    return "txt";
}
