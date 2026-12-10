package app

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestHtmlToReadableTextStripsScriptsAndDecodesEntities(t *testing.T) {
	raw := `<html><head><style>.a{color:red}</style><script>alert("x")</script></head>
	<body><h1>标题 &amp; 副标题</h1><p>第一段<br>换行</p><div>第二段</div>
	<script>var a = 1;</script></body></html>`
	text, truncated := htmlToReadableText(raw, 6000)
	if truncated {
		t.Fatal("短文不应被截断")
	}
	for _, unwanted := range []string{"<", "alert", "color:red", "var a"} {
		if strings.Contains(text, unwanted) {
			t.Fatalf("正文残留 %q：%s", unwanted, text)
		}
	}
	if !strings.Contains(text, "标题 & 副标题") || !strings.Contains(text, "第一段") {
		t.Fatalf("正文丢失关键内容：%s", text)
	}
}

func TestHtmlToReadableTextTruncatesByRune(t *testing.T) {
	raw := strings.Repeat("字", 100)
	text, truncated := htmlToReadableText(raw, 10)
	if !truncated {
		t.Fatal("超长正文应标记截断")
	}
	if got := utf8.RuneCountInString(text); got != 10 {
		t.Fatalf("按 rune 截断后应为 10 个字符，实际 %d", got)
	}
}

func TestDecodeDuckDuckGoLinkUnwrapsRedirect(t *testing.T) {
	wrapped := "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1"
	if got := decodeDuckDuckGoLink(wrapped); got != "https://example.com/a?b=1" {
		t.Fatalf("跳转链接未还原：%s", got)
	}
	if got := decodeDuckDuckGoLink("https://example.com/plain"); got != "https://example.com/plain" {
		t.Fatalf("直链被改动：%s", got)
	}
	if got := decodeDuckDuckGoLink("javascript:alert(1)"); got != "" {
		t.Fatalf("非 http(s) 链接应被丢弃，实际 %q", got)
	}
}

// 真实联网用例：无网络环境直接跳过，避免 CI 抖动。
func TestWebSearchAgainstLiveProvider(t *testing.T) {
	if testing.Short() {
		t.Skip("short 模式跳过联网用例")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	results, provider, err := runWebSearch(ctx, "golang html unescape", 3)
	if err != nil {
		t.Skipf("当前环境无法联网（%v），跳过", err)
	}
	if len(results) == 0 {
		t.Fatalf("provider %s 返回空结果", provider)
	}
	for _, item := range results {
		if item.URL == "" || !strings.HasPrefix(item.URL, "http") {
			t.Fatalf("结果链接不合法：%+v", item)
		}
	}
	t.Logf("provider=%s 首条：%s %s", provider, results[0].Title, results[0].URL)
}
