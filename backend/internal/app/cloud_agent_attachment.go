// 画布 Agent 的附件解析：把「用户上传的任意附件」变成模型能读的内容。
//
// 设计沿用图片链路的既有不变量：
//   - 上下文只存 resource:ID，真实字节在执行前于内存水合，不写入检查点；
//   - 图片必须挂在下一条 user 消息上（tool 消息只接受字符串），
//     所以视频抽出来的帧也走同一条 image_url 通道；
//   - 文本类结果（文档摘录、转写台词）直接写进工具回执，让模型在 tool 结果里读到。
//
// 视频抽帧后会落成新的图片资源（去重键含来源节点与修订号），
// 这样压缩、数量上限、保留轮次淘汰等既有机制全部照旧生效。
package app

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"yingce/backend/internal/model"
)

const (
	// cloudAgentAttachmentMaxTextRunes 是单份文档/转写回执的正文上限。
	// 回执会进 tool 消息并长期留在上下文里，太长会挤掉真正要写的任务。
	cloudAgentAttachmentMaxTextRunes = 12000
	// cloudAgentAttachmentMaxReadBytes 是可读入内存的附件字节上限（文档解析用）。
	cloudAgentAttachmentMaxReadBytes = 24 << 20
	// cloudAgentAttachmentMaxFrames 是单个视频最多抽的帧数；实际还会受模型图片上限压制。
	cloudAgentAttachmentMaxFrames = 6
	// cloudAgentAttachmentFrameEdge 是抽帧后的最长边，避免 4K 帧白烧视觉 token。
	cloudAgentAttachmentFrameEdge = 1280
	// cloudAgentAttachmentMaxTranscribeMs 超过这个时长的音视频不做转写：
	// whisper.cpp 按音频长度线性耗时，几十分钟的素材会把一轮对话拖成几分钟。
	cloudAgentAttachmentMaxTranscribeMs = 10 * 60 * 1000
	// cloudAgentAttachmentParseTimeout 是一次附件解析的总时限：抽帧与转写都要跑外部进程。
	cloudAgentAttachmentParseTimeout = 3 * time.Minute
)

// cloudAgentNodeAttachmentResource 解析节点背后的资源：优先读节点自己的 storageKey
// （用户上传的图片/视频/音频/文档都走这条），角色卡等间接绑定回退到媒体引用。
func (s *Service) cloudAgentNodeAttachmentResource(userID, projectID string, node map[string]any) (*model.Resource, error) {
	if resourceID := cloudAgentAttachmentResourceID(node); resourceID != "" {
		resource, err := s.repo.ResourceForUser(userID, resourceID)
		if err != nil || resource == nil {
			return nil, BadAuthRequest("附件资源不存在或不属于当前用户")
		}
		if resource.Status != model.ResourceStatusReady {
			return nil, BadAuthRequest("附件还没上传完成，请稍后再让 Agent 读取")
		}
		return resource, nil
	}
	reference, _, err := cloudAgentMediaReference(s.repo, userID, projectID, node)
	if err != nil {
		return nil, err
	}
	storageKey := stringValue(reference["storageKey"])
	if resourceID, ok := strings.CutPrefix(storageKey, "resource:"); ok && resourceID != "" {
		resource, err := s.repo.ResourceForUser(userID, resourceID)
		if err == nil && resource != nil && resource.Status == model.ResourceStatusReady {
			return resource, nil
		}
	}
	return nil, BadAuthRequest("这个节点没有可读取的附件素材：请先上传图片、视频、音频或文档")
}

// cloudAgentAttachmentKind 把 MIME 归到四类可解析附件。
func cloudAgentAttachmentKind(mimeType string) string {
	mimeType = strings.ToLower(strings.TrimSpace(mimeType))
	switch {
	case strings.HasPrefix(mimeType, "image/"):
		return "image"
	case strings.HasPrefix(mimeType, "video/"):
		return "video"
	case strings.HasPrefix(mimeType, "audio/"):
		return "audio"
	case strings.HasPrefix(mimeType, "text/"),
		mimeType == "application/msword",
		mimeType == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
		return "document"
	default:
		return ""
	}
}

// cloudAgentAttachmentKindOfFile 在 MIME 之外再看文件名：docx 的字节是 zip 容器，
// 服务端嗅探出来是 application/zip，只能靠扩展名认出它是文档。
func cloudAgentAttachmentKindOfFile(mimeType string, fileName string) string {
	if kind := cloudAgentAttachmentKind(mimeType); kind != "" {
		return kind
	}
	name := strings.ToLower(strings.TrimSpace(fileName))
	switch {
	case strings.HasSuffix(name, ".docx"), strings.HasSuffix(name, ".doc"),
		strings.HasSuffix(name, ".md"), strings.HasSuffix(name, ".markdown"), strings.HasSuffix(name, ".txt"):
		return "document"
	case strings.HasSuffix(name, ".mp4"), strings.HasSuffix(name, ".mov"), strings.HasSuffix(name, ".webm"),
		strings.HasSuffix(name, ".mkv"), strings.HasSuffix(name, ".m4v"):
		return "video"
	case strings.HasSuffix(name, ".mp3"), strings.HasSuffix(name, ".wav"), strings.HasSuffix(name, ".m4a"),
		strings.HasSuffix(name, ".aac"), strings.HasSuffix(name, ".ogg"), strings.HasSuffix(name, ".flac"):
		return "audio"
	case strings.HasSuffix(name, ".png"), strings.HasSuffix(name, ".jpg"), strings.HasSuffix(name, ".jpeg"),
		strings.HasSuffix(name, ".webp"), strings.HasSuffix(name, ".gif"):
		return "image"
	}
	return ""
}

// cloudAgentAttachmentResourceID 从画布节点取资源 ID；
// 图片/视频/音频节点走 media reference（含角色卡等间接绑定），文本节点直接读 storageKey。
func cloudAgentAttachmentResourceID(node map[string]any) string {
	metadata, _ := node["metadata"].(map[string]any)
	if metadata == nil {
		return ""
	}
	if storageKey := strings.TrimSpace(stringValue(metadata["storageKey"])); strings.HasPrefix(storageKey, "resource:") {
		return strings.TrimPrefix(storageKey, "resource:")
	}
	return ""
}

// extractDocxText 从 .docx（OOXML 包）里抽取正文：word/document.xml 的 w:t 文本，
// 段落结束时补换行；表格单元格用制表符分隔，保持可读。
func extractDocxText(raw []byte) (string, error) {
	reader, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return "", fmt.Errorf("docx 不是有效的 Office 压缩包")
	}
	var document *zip.File
	for _, file := range reader.File {
		if file.Name == "word/document.xml" {
			document = file
			break
		}
	}
	if document == nil {
		return "", fmt.Errorf("docx 缺少 word/document.xml，可能是 .doc 改名而来")
	}
	stream, err := document.Open()
	if err != nil {
		return "", fmt.Errorf("无法读取 docx 正文：%w", err)
	}
	defer stream.Close()

	var builder strings.Builder
	decoder := xml.NewDecoder(bufio.NewReader(stream))
	inText := false
	for {
		token, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", fmt.Errorf("docx 正文解析失败：%w", err)
		}
		switch element := token.(type) {
		case xml.StartElement:
			switch element.Name.Local {
			case "t":
				inText = true
			case "tab":
				builder.WriteString("\t")
			case "br":
				builder.WriteString("\n")
			}
		case xml.EndElement:
			switch element.Name.Local {
			case "t":
				inText = false
			case "p":
				builder.WriteString("\n")
			case "tc":
				builder.WriteString("\t")
			}
		case xml.CharData:
			if inText {
				builder.Write(element)
			}
		}
	}
	return normalizeAttachmentText(builder.String()), nil
}

// extractPlainText 处理 .txt / .md：按文本读，识别 UTF-8 BOM 与 UTF-16 两种常见保存方式。
func extractPlainText(raw []byte) string {
	if len(raw) >= 2 {
		if raw[0] == 0xFF && raw[1] == 0xFE {
			return normalizeAttachmentText(decodeUTF16(raw[2:], false))
		}
		if raw[0] == 0xFE && raw[1] == 0xFF {
			return normalizeAttachmentText(decodeUTF16(raw[2:], true))
		}
	}
	return normalizeAttachmentText(strings.TrimPrefix(string(raw), "\xef\xbb\xbf"))
}

func decodeUTF16(raw []byte, bigEndian bool) string {
	units := make([]uint16, 0, len(raw)/2)
	for i := 0; i+1 < len(raw); i += 2 {
		if bigEndian {
			units = append(units, uint16(raw[i])<<8|uint16(raw[i+1]))
		} else {
			units = append(units, uint16(raw[i+1])<<8|uint16(raw[i]))
		}
	}
	var builder strings.Builder
	for i := 0; i < len(units); i++ {
		value := units[i]
		if value >= 0xD800 && value <= 0xDBFF && i+1 < len(units) {
			low := units[i+1]
			if low >= 0xDC00 && low <= 0xDFFF {
				builder.WriteRune(((rune(value)-0xD800)<<10 | (rune(low) - 0xDC00)) + 0x10000)
				i++
				continue
			}
		}
		builder.WriteRune(rune(value))
	}
	return builder.String()
}

// normalizeAttachmentText 压掉解析出来的空白噪声：连续空行收成一个、去行尾空格。
func normalizeAttachmentText(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	lines := strings.Split(text, "\n")
	out := make([]string, 0, len(lines))
	blank := 0
	for _, line := range lines {
		trimmed := strings.TrimRight(line, " \t")
		if strings.TrimSpace(trimmed) == "" {
			blank++
			if blank > 1 {
				continue
			}
			out = append(out, "")
			continue
		}
		blank = 0
		out = append(out, trimmed)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// readAttachmentText 读取资源并按 MIME 抽取文本；返回正文、截断标记与可读的降级原因。
func readAttachmentText(raw []byte, mimeType string, fileName string) (string, bool, string) {
	var text string
	var err error
	switch {
	case strings.HasSuffix(strings.ToLower(fileName), ".docx"):
		text, err = extractDocxText(raw)
	case strings.Contains(strings.ToLower(mimeType), "wordprocessingml"):
		text, err = extractDocxText(raw)
	case strings.HasSuffix(strings.ToLower(fileName), ".doc"), mimeType == "application/msword":
		return "", false, "旧版 .doc 二进制格式暂不能直接解析：请用 Word 另存为 .docx 后重新上传"
	default:
		text = extractPlainText(raw)
	}
	if err != nil {
		return "", false, "文档解析失败：" + err.Error()
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return "", false, "文档里没有可读取的正文（可能是扫描件或纯图片排版）"
	}
	runes := []rune(text)
	if len(runes) > cloudAgentAttachmentMaxTextRunes {
		return string(runes[:cloudAgentAttachmentMaxTextRunes]), true, ""
	}
	return text, false, ""
}

// cloudAgentAttachmentFrame 是一帧已经存成画布图片资源的抽帧结果。
type cloudAgentAttachmentFrame struct {
	ResourceID string
	AtMs       int64
	Width      int
	Height     int
}

// extractVideoFrames 用 ffmpeg 均匀抽样若干帧，并把每帧存成用户名下的图片资源。
// 帧本身是派生数据：只用于这一轮对话读取，去重键含来源资源与时间点，重复查看不会重复占用空间。
func (s *Service) extractVideoFrames(ctx context.Context, userID string, resource *model.Resource, source io.Reader, frames int) ([]cloudAgentAttachmentFrame, string) {
	if frames <= 0 || resource == nil {
		return nil, ""
	}
	ffmpeg, err := renderFfmpegBinary()
	if err != nil {
		return nil, "视频抽帧不可用：" + err.Error()
	}
	tmpDir, err := os.MkdirTemp("", "yingce-attach-*")
	if err != nil {
		return nil, "视频抽帧失败：无法创建临时目录"
	}
	defer os.RemoveAll(tmpDir)
	input := filepath.Join(tmpDir, "input"+extForMime(resource.MimeType))
	file, err := os.Create(input)
	if err != nil {
		return nil, "视频抽帧失败：无法写入临时文件"
	}
	if _, err := io.Copy(file, source); err != nil {
		file.Close()
		return nil, "视频抽帧失败：读取视频流失败"
	}
	if err := file.Close(); err != nil {
		return nil, "视频抽帧失败：写入临时文件失败"
	}

	durationMs := resource.DurationMs
	if durationMs <= 0 {
		durationMs = cloudAgentProbeMediaDuration(ffmpeg, input)
	}
	if durationMs > 0 {
		// 最多 1 帧/秒，短素材不重复抽同一瞬间。
		if maxFrames := int(durationMs / 1000); maxFrames > 0 && maxFrames < frames {
			frames = maxFrames
		}
	}
	if frames < 1 {
		frames = 1
	}
	fps := "1"
	if durationMs > 0 {
		fps = strconv.FormatFloat(float64(frames)/(float64(durationMs)/1000), 'f', 4, 64)
	}
	pattern := filepath.Join(tmpDir, "frame-%03d.jpg")
	args := []string{
		"-nostdin", "-y", "-i", input,
		"-vf", fmt.Sprintf("fps=%s,scale='min(%d,iw)':-2", fps, cloudAgentAttachmentFrameEdge),
		"-frames:v", strconv.Itoa(frames),
		"-q:v", "3", pattern,
	}
	cmd := exec.CommandContext(ctx, ffmpeg, args...)
	hideCommandWindow(cmd)
	if output, runErr := cmd.CombinedOutput(); runErr != nil {
		detail := strings.TrimSpace(string(output))
		if len(detail) > 200 {
			detail = detail[len(detail)-200:]
		}
		return nil, "视频抽帧失败：" + detail
	}

	entries, err := filepath.Glob(pattern)
	if err != nil || len(entries) == 0 {
		return nil, "视频抽帧失败：没有取到可用画面（可能不是有效视频）"
	}
	result := make([]cloudAgentAttachmentFrame, 0, len(entries))
	step := int64(0)
	if len(entries) > 0 && durationMs > 0 {
		step = durationMs / int64(len(entries))
	}
	for index, entry := range entries {
		data, readErr := os.ReadFile(entry)
		if readErr != nil || len(data) == 0 {
			continue
		}
		width, height := imageSize(data)
		stored, storeErr := s.storeAttachmentFrame(userID, resource.ID, index, data, width, height)
		if storeErr != nil || stored == nil {
			continue
		}
		result = append(result, cloudAgentAttachmentFrame{ResourceID: stored.ID, AtMs: int64(index) * step, Width: width, Height: height})
	}
	if len(result) == 0 {
		return nil, "视频抽帧失败：画面无法保存"
	}
	return result, ""
}

// cloudAgentProbeMediaDuration 在资源记录没有时长时用 ffmpeg 读一次容器时长。
func cloudAgentProbeMediaDuration(ffmpeg string, input string) int64 {
	cmd := exec.Command(ffmpeg, "-hide_banner", "-i", input)
	hideCommandWindow(cmd)
	output, _ := cmd.CombinedOutput()
	text := string(output)
	marker := "Duration: "
	index := strings.Index(text, marker)
	if index < 0 {
		return 0
	}
	stamp := text[index+len(marker):]
	if len(stamp) < 11 {
		return 0
	}
	parts := strings.Split(stamp[:11], ":")
	if len(parts) != 3 {
		return 0
	}
	hours, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	minutes, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	seconds, err3 := strconv.ParseFloat(strings.TrimSpace(parts[2]), 64)
	if err1 != nil || err2 != nil || err3 != nil {
		return 0
	}
	return int64((hours*3600 + minutes*60 + seconds) * 1000)
}

// storeAttachmentFrame 把一帧写成图片资源；同一来源同一帧重复查看时复用已有资源。
func (s *Service) storeAttachmentFrame(userID string, sourceResourceID string, index int, data []byte, width int, height int) (*model.Resource, error) {
	uploadKey := fmt.Sprintf("agent-frame:%s:%d", sourceResourceID, index)
	existing, err := s.resourceForUploadKey(userID, &uploadKey)
	if err != nil {
		return nil, err
	}
	if existing != nil && existing.Status == model.ResourceStatusReady {
		return existing, nil
	}
	fileName := fmt.Sprintf("frame-%s-%02d.jpg", sourceResourceID, index+1)
	resource, _, err := s.storeResource(userID, "image", fileName, "image/jpeg", int64(len(data)), width, height, 0, bytes.NewReader(data), &uploadKey, false)
	return resource, err
}

// transcribeAttachment 读取音视频资源并转写为文本；未配置转写服务时返回可读原因而不是失败。
func (s *Service) transcribeAttachment(ctx context.Context, userID string, resource *model.Resource) (string, bool, string) {
	baseURL := strings.TrimSpace(os.Getenv(whisperLangEnv))
	if baseURL == "" {
		return "", false, "未配置本地转写服务（CANVAS_WHISPER_BASE_URL），这段音视频目前只能读到时长与画面，无法读到台词。可以请用户补一份文字稿。"
	}
	if resource.DurationMs > cloudAgentAttachmentMaxTranscribeMs {
		return "", false, fmt.Sprintf("音视频时长 %d 秒，超过自动转写上限 %d 秒，本轮只解析了画面与基本信息。", resource.DurationMs/1000, cloudAgentAttachmentMaxTranscribeMs/1000)
	}
	_, reader, err := s.OpenResource(userID, resource.ID)
	if err != nil || reader == nil {
		return "", false, "无法读取待转写的音视频资源"
	}
	defer reader.Close()
	wavPath, cleanup, err := prepareWhisperWav(ctx, reader, resource.MimeType)
	if cleanup != nil {
		defer cleanup()
	}
	if err != nil {
		return "", false, "音频预处理失败：" + err.Error()
	}
	segments, _, err := newWhisperClient(baseURL).transcribe(ctx, wavPath, "")
	if err != nil {
		return "", false, "转写失败：" + err.Error()
	}
	lines := make([]string, 0, len(segments))
	for _, segment := range segments {
		if text := strings.TrimSpace(segment.Text); text != "" {
			lines = append(lines, text)
		}
	}
	text := normalizeAttachmentText(strings.Join(lines, "\n"))
	if text == "" {
		return "", false, "音轨里没有识别到人声（可能是纯音乐或环境声）"
	}
	runes := []rune(text)
	if len(runes) > cloudAgentAttachmentMaxTextRunes {
		return string(runes[:cloudAgentAttachmentMaxTextRunes]), true, ""
	}
	return text, false, ""
}

func imageSize(data []byte) (int, int) {
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return 0, 0
	}
	return config.Width, config.Height
}

// cloudAgentVideoFrames 打开视频资源并抽帧；读取失败时给出可读原因而不是报错，
// 让模型知道"这段视频没看到画面"，而不是把整轮对话打断。
func (s *Service) cloudAgentVideoFrames(ctx context.Context, userID string, resource *model.Resource, frames int) ([]cloudAgentAttachmentFrame, string) {
	_, reader, err := s.OpenResource(userID, resource.ID)
	if err != nil || reader == nil {
		return nil, "无法读取视频资源，画面没有加载"
	}
	defer reader.Close()
	return s.extractVideoFrames(ctx, userID, resource, reader, frames)
}

// cloudAgentDocumentText 读取文档资源并按类型抽取正文。fileName 只用于区分 .docx 与 .doc，
// 资源表不保存原始文件名，调用方传节点标题，缺失时退回对象键的文件名部分。
func (s *Service) cloudAgentDocumentText(userID string, resource *model.Resource, fileName string) (string, bool, string) {
	if resource.Size > cloudAgentAttachmentMaxReadBytes {
		return "", false, fmt.Sprintf("文档超过 %d MB，本轮没有读取正文，请让用户提供精简版", cloudAgentAttachmentMaxReadBytes>>20)
	}
	if strings.TrimSpace(fileName) == "" {
		fileName = path.Base(resource.ObjectKey)
	}
	_, reader, err := s.OpenResource(userID, resource.ID)
	if err != nil || reader == nil {
		return "", false, "无法读取文档资源"
	}
	defer reader.Close()
	raw, err := io.ReadAll(io.LimitReader(reader, cloudAgentAttachmentMaxReadBytes))
	if err != nil {
		return "", false, "读取文档失败"
	}
	return readAttachmentText(raw, resource.MimeType, fileName)
}

// cloudAgentNodeAttachmentKind 是画布节点类型对应的附件种类；未知/非媒体节点返回空。
func cloudAgentNodeAttachmentKind(nodeType string) string {
	switch strings.ToLower(strings.TrimSpace(nodeType)) {
	case "image":
		return "image"
	case "video":
		return "video"
	case "audio":
		return "audio"
	case "text", "script":
		return "document"
	default:
		return ""
	}
}
