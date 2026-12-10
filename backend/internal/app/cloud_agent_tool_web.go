package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"yingce/backend/internal/repository"
)

// 联网工具：给 Agent 一个"能查外部事实"的最小闭环。
//
// 设计取舍：
//   - 搜索优先走用户自建 key（Tavily / Serper），没有 key 时回退 DuckDuckGo 的
//     无脚本 HTML 端点。这样开箱可用，又不强制部署方先申请账号。
//   - 只返回标题、链接、摘要，不替模型总结：摘要由模型自己读，避免我们引入
//     一层不可审计的中间摘要。
//   - 抓取只做正文抽取与截断，不执行脚本、不带凭据、不复用 Cookie。

const (
	webToolTimeout    = 20 * time.Second
	webFetchMaxBytes  = 1 << 20
	webFetchMaxRunes  = 6000
	webSearchMaxLimit = 10
	webUserAgent      = "Mozilla/5.0 (compatible; YingceAgent/1.0; +https://yingce.local)"
)

var (
	webHTTPClient = &http.Client{Timeout: webToolTimeout}

	// DuckDuckGo HTML 端点的结果块结构多年稳定，用正则配对链接与摘要比引入
	// 完整 DOM 解析更省；抓正文另行用标签剥离。
	ddgResultPattern  = regexp.MustCompile(`(?s)<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>`)
	ddgSnippetPattern = regexp.MustCompile(`(?s)<a[^>]*class="result__snippet"[^>]*>(.*?)</a>`)
	htmlTagPattern    = regexp.MustCompile(`(?s)<[^>]*>`)
	scriptStyleRegex  = regexp.MustCompile(`(?is)<(script|style|noscript|svg)[^>]*>.*?</(script|style|noscript|svg)>`)
	blankLinePattern  = regexp.MustCompile(`\n{3,}`)
	multiSpacePattern = regexp.MustCompile(`[ \t\f\v\r]+`)
)

type webSearchResult struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet"`
}

type webSearchArgs struct {
	Query string `json:"query"`
	Limit int    `json:"limit"`
}

type webFetchArgs struct {
	URL      string `json:"url"`
	MaxChars int    `json:"maxChars"`
}

// cloudAgentHandleWebSearch 执行联网搜索并返回候选结果。
func cloudAgentHandleWebSearch(_ *repository.Repository, _ string, _ *cloudAgentRuntime, call cloudAgentCall, _ ...*Service) (any, error) {
	var args webSearchArgs
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	query := strings.TrimSpace(args.Query)
	if query == "" {
		return nil, BadAuthRequest("web_search 需要非空 query")
	}
	if utf8.RuneCountInString(query) > 300 {
		query = string([]rune(query)[:300])
	}
	limit := args.Limit
	if limit <= 0 {
		limit = 5
	}
	if limit > webSearchMaxLimit {
		limit = webSearchMaxLimit
	}
	ctx, cancel := context.WithTimeout(context.Background(), webToolTimeout)
	defer cancel()
	results, provider, err := runWebSearch(ctx, query, limit)
	if err != nil {
		return nil, BadAuthRequest("联网搜索失败：" + err.Error())
	}
	return map[string]any{
		"query":    query,
		"provider": provider,
		"results":  results,
		"note":     "摘要是搜索服务的原文片段，可能不完整；结论前用 web_fetch 读原页核实，并在回答里给出链接。",
	}, nil
}

// cloudAgentHandleWebFetch 抓取单页并抽取正文。
func cloudAgentHandleWebFetch(_ *repository.Repository, _ string, _ *cloudAgentRuntime, call cloudAgentCall, _ ...*Service) (any, error) {
	var args webFetchArgs
	if err := decodeCloudAgentJSONObject(call.Function.Arguments, &args); err != nil {
		return nil, cloudAgentJSONArgumentError(err)
	}
	target := strings.TrimSpace(args.URL)
	parsed, err := url.Parse(target)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, BadAuthRequest("web_fetch 只接受 http(s) 完整链接")
	}
	maxRunes := args.MaxChars
	if maxRunes <= 0 || maxRunes > webFetchMaxRunes {
		maxRunes = webFetchMaxRunes
	}
	ctx, cancel := context.WithTimeout(context.Background(), webToolTimeout)
	defer cancel()
	page, err := fetchWebPage(ctx, parsed.String(), maxRunes)
	if err != nil {
		return nil, BadAuthRequest("抓取网页失败：" + err.Error())
	}
	page["url"] = parsed.String()
	return page, nil
}

// WebSearchProviders 报告当前可用的联网检索通道，供能力接口与设置页展示。
// 顺序即实际尝试顺序：配了专用 key 的排在前面，免费兜底始终在最后。
func WebSearchProviders() []string {
	providers := make([]string, 0, 4)
	if strings.TrimSpace(os.Getenv("TAVILY_API_KEY")) != "" {
		providers = append(providers, "tavily")
	}
	if strings.TrimSpace(os.Getenv("SERPER_API_KEY")) != "" {
		providers = append(providers, "serper")
	}
	if strings.TrimSpace(os.Getenv("SEARXNG_BASE_URL")) != "" {
		providers = append(providers, "searxng")
	}
	// DuckDuckGo HTML 无需密钥，是兜底通道；它不稳定，所以永远排在最后并如实标注。
	providers = append(providers, "duckduckgo")
	return providers
}

func runWebSearch(ctx context.Context, query string, limit int) ([]webSearchResult, string, error) {
	var failures []string
	if key := strings.TrimSpace(os.Getenv("TAVILY_API_KEY")); key != "" {
		results, err := searchTavily(ctx, key, query, limit)
		if err == nil {
			return results, "tavily", nil
		}
		failures = append(failures, "tavily: "+err.Error())
	}
	if key := strings.TrimSpace(os.Getenv("SERPER_API_KEY")); key != "" {
		results, err := searchSerper(ctx, key, query, limit)
		if err == nil {
			return results, "serper", nil
		}
		failures = append(failures, "serper: "+err.Error())
	}
	// 自建 SearXNG：国内可部署，且不需要第三方 key，比直连 DuckDuckGo 稳。
	if base := strings.TrimSpace(os.Getenv("SEARXNG_BASE_URL")); base != "" {
		results, err := searchSearxng(ctx, base, query, limit)
		if err == nil {
			return results, "searxng", nil
		}
		failures = append(failures, "searxng: "+err.Error())
	}
	results, err := searchDuckDuckGo(ctx, query, limit)
	if err != nil {
		failures = append(failures, "duckduckgo: "+err.Error())
		return nil, "", fmt.Errorf("%s（可配置 TAVILY_API_KEY 或 SERPER_API_KEY 提升稳定性）", strings.Join(failures, "；"))
	}
	return results, "duckduckgo", nil
}

func searchTavily(ctx context.Context, key, query string, limit int) ([]webSearchResult, error) {
	payload, _ := json.Marshal(map[string]any{
		"api_key":             key,
		"query":               query,
		"max_results":         limit,
		"search_depth":        "basic",
		"include_answer":      false,
		"include_raw_content": false,
	})
	body, err := webJSONRequest(ctx, http.MethodPost, "https://api.tavily.com/search", payload, nil)
	if err != nil {
		return nil, err
	}
	var decoded struct {
		Results []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Content string `json:"content"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return nil, fmt.Errorf("响应解析失败")
	}
	results := make([]webSearchResult, 0, len(decoded.Results))
	for _, item := range decoded.Results {
		results = append(results, webSearchResult{Title: cleanWebText(item.Title), URL: item.URL, Snippet: cleanWebText(item.Content)})
	}
	return results, nil
}

func searchSerper(ctx context.Context, key, query string, limit int) ([]webSearchResult, error) {
	payload, _ := json.Marshal(map[string]any{"q": query, "num": limit})
	body, err := webJSONRequest(ctx, http.MethodPost, "https://google.serper.dev/search", payload, map[string]string{"X-API-KEY": key})
	if err != nil {
		return nil, err
	}
	var decoded struct {
		Organic []struct {
			Title   string `json:"title"`
			Link    string `json:"link"`
			Snippet string `json:"snippet"`
		} `json:"organic"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return nil, fmt.Errorf("响应解析失败")
	}
	results := make([]webSearchResult, 0, len(decoded.Organic))
	for _, item := range decoded.Organic {
		results = append(results, webSearchResult{Title: cleanWebText(item.Title), URL: item.Link, Snippet: cleanWebText(item.Snippet)})
	}
	return results, nil
}

// searchSearxng 走自建实例的 JSON 接口；实例地址由 SEARXNG_BASE_URL 指向。
func searchSearxng(ctx context.Context, base, query string, limit int) ([]webSearchResult, error) {
	endpoint := strings.TrimRight(base, "/") + "/search?" + url.Values{
		"q":      {query},
		"format": {"json"},
		"count":  {strconv.Itoa(limit)},
	}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", webUserAgent)
	req.Header.Set("Accept", "application/json")
	body, err := doWebRequest(req)
	if err != nil {
		return nil, err
	}
	var decoded struct {
		Results []struct {
			Title   string `json:"title"`
			URL     string `json:"url"`
			Content string `json:"content"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return nil, fmt.Errorf("响应解析失败（实例需在 settings.yml 打开 formats: [json]）")
	}
	results := make([]webSearchResult, 0, len(decoded.Results))
	for _, item := range decoded.Results {
		if len(results) >= limit {
			break
		}
		results = append(results, webSearchResult{Title: cleanWebText(item.Title), URL: item.URL, Snippet: cleanWebText(item.Content)})
	}
	if len(results) == 0 {
		return nil, fmt.Errorf("实例没有返回结果")
	}
	return results, nil
}

func searchDuckDuckGo(ctx context.Context, query string, limit int) ([]webSearchResult, error) {	form := url.Values{"q": {query}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://html.duckduckgo.com/html/", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", webUserAgent)
	body, err := doWebRequest(req)
	if err != nil {
		return nil, err
	}
	html := string(body)
	links := ddgResultPattern.FindAllStringSubmatch(html, -1)
	snippets := ddgSnippetPattern.FindAllStringSubmatch(html, -1)
	results := make([]webSearchResult, 0, limit)
	for index, match := range links {
		if len(results) >= limit {
			break
		}
		href := decodeDuckDuckGoLink(match[1])
		if href == "" {
			continue
		}
		snippet := ""
		if index < len(snippets) && len(snippets[index]) > 1 {
			snippet = cleanWebText(snippets[index][1])
		}
		results = append(results, webSearchResult{Title: cleanWebText(match[2]), URL: href, Snippet: snippet})
	}
	if len(results) == 0 {
		return nil, fmt.Errorf("没有解析到结果，可能被反爬拦截")
	}
	return results, nil
}

// decodeDuckDuckGoLink 还原 /l/?uddg= 跳转链接，失败时丢弃非 http(s) 目标。
func decodeDuckDuckGoLink(raw string) string {
	value := strings.TrimSpace(raw)
	if strings.HasPrefix(value, "//") {
		value = "https:" + value
	}
	parsed, err := url.Parse(value)
	if err != nil {
		return ""
	}
	if target := parsed.Query().Get("uddg"); target != "" {
		if decoded, err := url.QueryUnescape(target); err == nil {
			value = decoded
		}
	}
	final, err := url.Parse(value)
	if err != nil || (final.Scheme != "http" && final.Scheme != "https") {
		return ""
	}
	return final.String()
}

func fetchWebPage(ctx context.Context, target string, maxRunes int) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", webUserAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5")
	body, err := doWebRequest(req)
	if err != nil {
		return nil, err
	}
	text, truncated := htmlToReadableText(string(body), maxRunes)
	if strings.TrimSpace(text) == "" {
		return nil, fmt.Errorf("页面没有可读正文（可能是纯前端渲染或需要登录）")
	}
	return map[string]any{
		"text":      text,
		"truncated": truncated,
		"chars":     utf8.RuneCountInString(text),
		"note":      "正文由标签剥离得到，脚本与样式已移除；如需完整信息可再抓取同站其它页面。",
	}, nil
}

// htmlToReadableText 去脚本样式与标签，压掉多余空白，按 rune 截断。
func htmlToReadableText(raw string, maxRunes int) (string, bool) {
	cleaned := scriptStyleRegex.ReplaceAllString(raw, "\n")
	cleaned = strings.ReplaceAll(cleaned, "<br", "\n<br")
	cleaned = strings.ReplaceAll(cleaned, "</p>", "\n")
	cleaned = strings.ReplaceAll(cleaned, "</div>", "\n")
	cleaned = strings.ReplaceAll(cleaned, "</li>", "\n")
	cleaned = strings.ReplaceAll(cleaned, "</h1>", "\n")
	cleaned = strings.ReplaceAll(cleaned, "</h2>", "\n")
	cleaned = strings.ReplaceAll(cleaned, "</h3>", "\n")
	cleaned = htmlTagPattern.ReplaceAllString(cleaned, " ")
	cleaned = html.UnescapeString(cleaned)
	cleaned = multiSpacePattern.ReplaceAllString(cleaned, " ")
	cleaned = blankLinePattern.ReplaceAllString(cleaned, "\n\n")
	cleaned = strings.TrimSpace(cleaned)
	runes := []rune(cleaned)
	if len(runes) > maxRunes {
		return string(runes[:maxRunes]), true
	}
	return cleaned, false
}

func cleanWebText(raw string) string {
	text := htmlTagPattern.ReplaceAllString(raw, " ")
	text = html.UnescapeString(text)
	text = multiSpacePattern.ReplaceAllString(text, " ")
	return strings.TrimSpace(text)
}

func webJSONRequest(ctx context.Context, method, endpoint string, payload []byte, headers map[string]string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, method, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", webUserAgent)
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	return doWebRequest(req)
}

func doWebRequest(req *http.Request) ([]byte, error) {
	resp, err := webHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("上游返回 HTTP %d", resp.StatusCode)
	}
	limit := int64(webFetchMaxBytes)
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err != nil {
		return nil, err
	}
	return body, nil
}
