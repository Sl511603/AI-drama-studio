package model

import "strings"

// textVisionModelHints 是公开声明支持图片输入的模型家族片段（小写包含匹配）。
//
// 只收上游文档明确写了 image input 的系列：宁可漏判（管理员手动开），
// 不要错判——错判会让模型收到图片内容后被上游 400 拒绝。
var textVisionModelHints = []string{
	"gpt-4o", "gpt-4.1", "gpt-4-turbo", "gpt-5", "o3-", "o4-mini",
	"claude-3", "claude-4", "claude-sonnet", "claude-opus", "claude-haiku",
	"gemini-1.5", "gemini-2", "gemini-exp",
	"qwen-vl", "qwen2-vl", "qwen2.5-vl", "qwen3-vl", "qvq",
	"glm-4v", "glm-4.1v", "glm-4.5v",
	"doubao-vision", "doubao-1.5-vision", "doubao-seed",
	"moonshot-v1-vision", "kimi-latest",
	"step-1v", "yi-vision", "internvl", "llava", "minicpm-v", "pixtral",
}

// DefaultTextVisionImages 返回该模型默认允许的图片张数；不认识的模型返回 0（默认关闭）。
// 能力建档与历史数据回填都走这一份判断，避免两处名单漂移。
func DefaultTextVisionImages(modelName string) int {
	name := strings.ToLower(strings.TrimSpace(modelName))
	if name == "" {
		return 0
	}
	for _, hint := range textVisionModelHints {
		if strings.Contains(name, hint) {
			return 9
		}
	}
	return 0
}
