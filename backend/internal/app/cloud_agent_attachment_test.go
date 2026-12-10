package app

import (
	"archive/zip"
	"bytes"
	"strings"
	"testing"
)

// buildDocx 在内存里拼一个最小 OOXML 包：只放 word/document.xml，
// 段落用 w:p 包 w:t，表格单元格用 w:tc —— 正好覆盖抽取器关心的三种结构。
func buildDocx(t *testing.T, paragraphs ...string) []byte {
	t.Helper()
	var document strings.Builder
	document.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`)
	for _, paragraph := range paragraphs {
		document.WriteString(`<w:p><w:r><w:t>` + paragraph + `</w:t></w:r></w:p>`)
	}
	document.WriteString(`<w:tbl><w:tr><w:tc><w:p><w:r><w:t>第一格</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>第二格</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`)
	document.WriteString(`</w:body></w:document>`)
	return zipDocx(t, document.String())
}

// buildDocxBody 用现成的 body XML 拼 docx，便于构造空正文等边界样本。
func buildDocxBody(t *testing.T, body string) []byte {
	t.Helper()
	return zipDocx(t, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`+body+`</w:body></w:document>`)
}

func zipDocx(t *testing.T, document string) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	file, err := writer.Create("word/document.xml")
	if err != nil {
		t.Fatalf("create docx entry: %v", err)
	}
	if _, err := file.Write([]byte(document)); err != nil {
		t.Fatalf("write docx entry: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close docx: %v", err)
	}
	return buffer.Bytes()
}

func TestExtractDocxTextKeepsParagraphsAndCells(t *testing.T) {	raw := buildDocx(t, "第一段：主角走进雨里。", "第二段：他停下脚步。")
	text, err := extractDocxText(raw)
	if err != nil {
		t.Fatalf("extract docx: %v", err)
	}
	for _, want := range []string{"第一段：主角走进雨里。", "第二段：他停下脚步。", "第一格", "第二格"} {
		if !strings.Contains(text, want) {
			t.Fatalf("docx text missing %q, got %q", want, text)
		}
	}
	if strings.Contains(text, "<w:p>") {
		t.Fatalf("docx text still contains markup: %q", text)
	}
	// 段落之间必须有换行，否则正文会粘成一行。
	if !strings.Contains(text, "雨里。\n第二段") {
		t.Fatalf("paragraphs are not newline separated: %q", text)
	}
}

func TestExtractDocxTextRejectsNonOfficeZip(t *testing.T) {
	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	file, _ := writer.Create("hello.txt")
	_, _ = file.Write([]byte("not a docx"))
	_ = writer.Close()
	if _, err := extractDocxText(buffer.Bytes()); err == nil {
		t.Fatal("expected error for zip without word/document.xml")
	}
	if _, err := extractDocxText([]byte("plain text")); err == nil {
		t.Fatal("expected error for non-zip bytes")
	}
}

func TestExtractPlainTextHandlesBOMAndCRLF(t *testing.T) {
	utf8BOM := append([]byte{0xEF, 0xBB, 0xBF}, []byte("第一行\r\n\r\n\r\n第二行\r\n")...)
	if got := extractPlainText(utf8BOM); got != "第一行\n\n第二行" {
		t.Fatalf("utf8 bom text = %q", got)
	}
	utf16LE := []byte{0xFF, 0xFE, 0x2D, 0x4E, 0x87, 0x65} // 「中文」 little endian
	if got := extractPlainText(utf16LE); got != "中文" {
		t.Fatalf("utf16 text = %q", got)
	}
}

func TestReadAttachmentTextReportsDocAndEmpty(t *testing.T) {
	if _, _, note := readAttachmentText([]byte("x"), "application/msword", "合同.doc"); !strings.Contains(note, "另存为 .docx") {
		t.Fatalf("legacy doc should explain the workaround, got %q", note)
	}
	// 只有空段落的 docx：没有正文可读，必须给出原因而不是把空串当正文交给模型。
	empty := buildDocxBody(t, `<w:p><w:r><w:t></w:t></w:r></w:p>`)
	if text, _, note := readAttachmentText(empty, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "空.docx"); text != "" || note == "" {
		t.Fatalf("empty docx should report a reason, got text=%q note=%q", text, note)
	}
}

func TestCloudAgentAttachmentKind(t *testing.T) {
	cases := map[string]string{
		"image/png":  "image",
		"video/mp4":  "video",
		"audio/mpeg": "audio",
		"text/markdown": "document",
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "document",
		"application/msword": "document",
		"application/zip":    "",
	}
	for mime, want := range cases {
		if got := cloudAgentAttachmentKind(mime); got != want {
			t.Fatalf("kind(%q) = %q, want %q", mime, got, want)
		}
	}
}

func TestDefaultTextVisionImagesMatchesKnownMultimodalFamilies(t *testing.T) {
	// 只对公开声明支持图片输入的家族默认开启；其它模型保持关闭，避免上游 400。
	for _, name := range []string{"gpt-4o-mini", "gpt-4.1", "claude-3-7-sonnet", "gemini-2.5-pro", "qwen2.5-vl-72b", "glm-4v-plus", "doubao-vision-pro"} {
		if got := defaultTextVisionImages(name); got != 9 {
			t.Fatalf("vision images for %q = %d, want 9", name, got)
		}
	}
	for _, name := range []string{"deepseek-chat", "gpt-3.5-turbo", "", "text-embedding-3-large"} {
		if got := defaultTextVisionImages(name); got != 0 {
			t.Fatalf("vision images for %q = %d, want 0", name, got)
		}
	}
}
