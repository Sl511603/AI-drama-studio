package app

import (
	"yingce/backend/internal/agent/stage"
	agenttool "yingce/backend/internal/agent/tool"
)

// 链路阶段（总控 + 七条专精链路）把"多 Agent"从口头编排落到两个可验证的边界上：
// 系统提示词里的角色硬约束，以及工具白名单。除此之外不再加抽象层——一个
// 只换提示词的多 Agent 等于什么都没做，一个只换工具集的多 Agent 又会让角色
// 说话与手头能力不一致。
//
// 阶段由客户端在每次请求里声明并随 run 落库（CloudAgentRequest 整体序列化），
// 因此同一个 run 的每一步都重建出同一份提示词与工具集；阶段不参与计费身份，
// 但参与 run 指纹，换阶段不会误命中旧 run 的幂等键。

// cloudAgentStageID 归一化阶段标识：未知或空值一律回到总控（不收缩工具）。
func cloudAgentStageID(req CloudAgentRequest) string {
	return stage.Normalize(req.Stage)
}

// cloudAgentStageFragment 生成注入系统提示词的角色段落；总控返回空串。
func cloudAgentStageFragment(req CloudAgentRequest) string {
	return stage.PromptFragment(cloudAgentStageID(req))
}

// cloudAgentStageDefinitions 在 scope 过滤之后再按阶段白名单收缩工具。
//
// 顺序不能反：scope 表达"这个模式下允许做什么"（只读、无技能、无视觉），
// 阶段白名单表达"这个角色需要做什么"。先 scope 后 stage 才能保证收缩结果
// 永远是 scope 的子集；反过来会让阶段白名单把只读模式下本该被拒绝的写工具
// 重新捞回来。
//
// 白名单本身配错（该 scope 下工具太少）时 stage.FilterTools 会回退原集合，
// 这里必须沿用同一函数得到同一结果，否则"模型看得到但调不动"。
func cloudAgentStageDefinitions(req CloudAgentRequest, includeProfileTool bool) []agenttool.Definition {
	definitions := cloudAgentRegistry().Definitions(cloudAgentToolScope(req, includeProfileTool))
	stageID := cloudAgentStageID(req)
	if stageID == stage.Orchestrator || len(definitions) == 0 {
		return definitions
	}
	names := make([]string, 0, len(definitions))
	for _, definition := range definitions {
		names = append(names, definition.Name)
	}
	filtered := stage.FilterTools(names, stageID)
	if len(filtered) == len(names) {
		return definitions
	}
	allowed := make(map[string]struct{}, len(filtered))
	for _, name := range filtered {
		allowed[name] = struct{}{}
	}
	out := make([]agenttool.Definition, 0, len(filtered))
	for _, definition := range definitions {
		if _, hit := allowed[definition.Name]; hit {
			out = append(out, definition)
		}
	}
	return out
}

// cloudAgentStageToolAllowed 判断某工具是否属于当前阶段。
//
// 与 cloudAgentStageDefinitions 用同一条路径（同样的 scope、同样的回退规则）
// 推导，保证"下发给模型的工具集"与"执行器放行的工具集"是同一个集合。
// 多算一次 Definitions 是有意的：授权判定不允许有第二套实现。
func cloudAgentStageToolAllowed(req CloudAgentRequest, name string) bool {
	if cloudAgentStageID(req) == stage.Orchestrator {
		return true
	}
	for _, definition := range cloudAgentStageDefinitions(req, true) {
		if definition.Name == name {
			return true
		}
	}
	return false
}

// CloudAgentStages 是给前端与 SDK 的阶段目录。
// 只暴露角色说明与交接关系，不暴露工具白名单明细——白名单是实现细节，
// 前端展示它只会诱导用户去猜"为什么这个按钮没了"。
func CloudAgentStages() []map[string]any {
	items := stage.All()
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		out = append(out, map[string]any{
			"id":          item.ID,
			"label":       item.Label,
			"mission":     item.Mission,
			"guidelines":  item.Guidelines,
			"next":        item.Next,
			"toolCount":   len(item.AllowedTools),
			"orchestrator": item.ID == stage.Orchestrator,
		})
	}
	return out
}
