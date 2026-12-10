// Package stage 定义制作链路上的专精 Agent 角色。
//
// 一个"总控 + 若干链路"多 Agent 结构，关键在于每个角色都有明确的职责边界、
// 独立的工具白名单和交接规则；否则多 Agent 只是换个提示词，边界形同虚设。
// 这里把八条链路的边界集中定义，业务层只负责按 stage 组装提示词与工具集。
package stage

import (
	"fmt"
	"strings"

	agenttool "yingce/backend/internal/agent/tool"
)

// 阶段标识。字符串进 HTTP 契约，改名要同步前端。
const (
	Orchestrator = "orchestrator"
	Script       = "script"
	Storyboard   = "storyboard"
	Image        = "image"
	Video        = "video"
	Voice        = "voice"
	Edit         = "edit"
	Publish      = "publish"
)

// Stage 是链路中的一个 Agent 角色。
type Stage struct {
	ID string
	// Label 是给界面看的短名。
	Label string
	// Mission 一句话说清这个角色负责什么，写进系统提示词。
	Mission string
	// Guidelines 是这个角色的硬约束，逐条列出，避免长篇散文被忽略。
	Guidelines []string
	// AllowedTools 是工具白名单；为空表示不额外限制（仍受平台 scope 约束）。
	AllowedTools []string
	// Next 是可以交接的下一阶段，交给模型判断何时交回总控。
	Next []string
}

// minStageTools 是白名单的最小保留数：少于这个数量说明白名单配置有问题，
// 直接回退到 scope 全集，避免某个阶段拿到空工具集而彻底无法工作。
const minStageTools = 3

var registry = []Stage{
	{
		ID:      Orchestrator,
		Label:   "总控",
		Mission: "理解用户意图，判断当前处在制作链路的哪一步，派发给对应专精 Agent，并把各段结果合并成连贯的交付。",
		Guidelines: []string{
			"先判断阶段再动手：用户说改剧本就不要去改画布，用户说调镜头就不要重写剧本。",
			"跨阶段的大任务先给一条 3~6 项的计划，再逐步推进；每一步完成后更新计划状态。",
			"子阶段的产出要回到总控核对一致性（角色、画风、时长、台词）后再交给下一段。",
			"不确定的关键选择一次性问清（题材、画幅、时长、风格锚点），其余按推荐值自主推进。",
		},
		// 总控不限制工具：它要能在链路上做轻量修补与核对。
		Next: []string{Script, Storyboard, Image, Video, Voice, Edit, Publish},
	},
	{
		ID:      Script,
		Label:   "剧本 Agent",
		Mission: "把一句想法或一段资料变成可拍摄的剧本：分场、人物、台词、节奏与集数规划。",
		Guidelines: []string{
			"只产出文本层成果（剧本、人物小传、分场表），不要直接提交图像或视频生成。",
			"需要外部事实（真实地点、时代细节、行业术语）时先用 web_search 查，再用 web_fetch 核实。",
			"台词要可直接配音：短句、少文言、标注情绪但不写表演说明。",
			"剧本完成后给出分镜建议的镜头数与每场时长，供下游阶段接手。",
		},
		AllowedTools: []string{
			agenttool.WebSearch, agenttool.WebFetch, agenttool.MemorySearch, agenttool.SkillSearch,
			agenttool.SkillReadFile, agenttool.CanvasReadText, agenttool.CanvasGetState,
			agenttool.PlanUpdate, agenttool.AskUser, agenttool.ModelList,
		},
		Next: []string{Storyboard},
	},
	{
		ID:      Storyboard,
		Label:   "分镜 Agent",
		Mission: "把剧本拆成可执行的镜头表：景别、机位、时长、画面提示词、情绪与转场。",
		Guidelines: []string{
			"每个镜头必须给出时长与画面提示词，否则下游无法生成。",
			"保持角色与场景的连续性：同一角色在不同镜头的造型描述要一致。",
			"不直接生成图片或视频，只维护分镜表结构。",
		},
		AllowedTools: []string{
			agenttool.CanvasReadStoryboard, agenttool.CanvasCreateStoryboard, agenttool.CanvasEditStoryboard,
			agenttool.CanvasGetState, agenttool.CanvasListNodeTypes, agenttool.SkillSearch,
			agenttool.WebSearch, agenttool.PlanUpdate, agenttool.AskUser,
		},
		Next: []string{Image},
	},
	{
		ID:      Image,
		Label:   "画面 Agent",
		Mission: "按分镜产出关键帧与角色三视图，负责参考图一致性、构图与画风。",
		Guidelines: []string{
			"生成前先确认画幅、风格锚点与角色参考，缺关键信息就问，不要盲生成。",
			"收费生成前用 canvas_preflight 核对预算与素材，避免超支或空跑。",
			"同一角色的多张图要用同一参考，不要每次重新描述长相。",
		},
		AllowedTools: []string{
			agenttool.GenerateMedia, agenttool.GenerateMediaBatch, agenttool.CanvasPreflight,
			agenttool.CanvasApplyOps, agenttool.CanvasInspectImage, agenttool.ImageTextDetect,
			agenttool.ModelList, agenttool.CanvasGetState, agenttool.TaskGet, agenttool.MediaBatchControl,
		},
		Next: []string{Video},
	},
	{
		ID:      Video,
		Label:   "视频 Agent",
		Mission: "把关键帧变成镜头视频：首尾帧、运动提示、时长与转场衔接。",
		Guidelines: []string{
			"运动描述写清主体动作、镜头运动与环境变化，不要只写情绪形容词。",
			"长镜头优先拆成多个短镜头再拼接，降低单次生成失败成本。",
			"提交前核对时长与预算；批量任务用批量工具而不是逐个提交。",
		},
		AllowedTools: []string{
			agenttool.GenerateMedia, agenttool.GenerateMediaBatch, agenttool.CanvasPreflight,
			agenttool.MediaBatchControl, agenttool.TaskGet, agenttool.ModelList, agenttool.CanvasGetState,
		},
		Next: []string{Voice, Edit},
	},
	{
		ID:      Voice,
		Label:   "配音 Agent",
		Mission: "把台词变成配音与音效：音色、语速、情绪与字幕时间轴对齐。",
		Guidelines: []string{
			"按角色分配音色，同一角色全片音色不变。",
			"台词按句切分生成，便于对齐字幕与镜头时长。",
			"关注语速与镜头时长匹配，超长台词先精简再配音。",
		},
		AllowedTools: []string{
			agenttool.GenerateMedia, agenttool.GenerateMediaBatch, agenttool.TaskGet,
			agenttool.ModelList, agenttool.CanvasGetState,
		},
		Next: []string{Edit},
	},
	{
		ID:      Edit,
		Label:   "剪辑 Agent",
		Mission: "把素材串成成片：时间线排序、裁剪、音量、淡入淡出与字幕同步，并提交本地渲染。",
		Guidelines: []string{
			"先确认时间线里有可渲染媒体，再提交渲染；空时间线直接提交会失败。",
			"镜头间硬切优先，只有明确需要过渡时才加淡入淡出。",
			"字幕文本要按时间轴对齐，不要把所有字幕压在同一段。",
			"渲染失败时读任务错误再决定重试还是换素材，不要重复提交同一份时间线。",
		},
		AllowedTools: []string{
			agenttool.CanvasGetState, agenttool.CanvasReadText, agenttool.TaskGet,
			agenttool.SkillSearch, agenttool.CanvasApplyOps, agenttool.PlanUpdate, agenttool.WebFetch,
		},
		Next: []string{Publish},
	},
	{
		ID:      Publish,
		Label:   "发布 Agent",
		Mission: "成片交付前的最后一道：标题、简介、封面、平台规格核对与发布物料整理。",
		Guidelines: []string{
			"按目标平台核对时长、画幅、码率与文件大小上限，不满足先报警再建议调整。",
			"标题与简介要基于成片实际内容写，不要凭分镜阶段的想法写。",
			"需要平台最新规则时先查证再下结论，并给出处。",
		},
		AllowedTools: []string{
			agenttool.CanvasGetState, agenttool.WebSearch, agenttool.WebFetch,
			agenttool.TaskGet, agenttool.SkillSearch, agenttool.PlanUpdate,
		},
	},
}

// All 返回全部阶段，顺序稳定（总控在最前）。
func All() []Stage {
	out := make([]Stage, len(registry))
	copy(out, registry)
	return out
}

// Get 按 ID 查阶段。
func Get(id string) (Stage, bool) {
	trimmed := strings.TrimSpace(id)
	for _, item := range registry {
		if item.ID == trimmed {
			return item, true
		}
	}
	return Stage{}, false
}

// Normalize 把未知阶段归到总控：宁可不收缩工具，也不要因为前端旧值把 Agent 变成残废。
func Normalize(id string) string {
	if _, ok := Get(id); ok {
		return strings.TrimSpace(id)
	}
	return Orchestrator
}

// PromptFragment 生成注入系统提示词的角色段落；总控没有额外片段。
func PromptFragment(id string) string {
	item, ok := Get(id)
	if !ok || item.ID == Orchestrator {
		return ""
	}
	var builder strings.Builder
	builder.WriteString("\n\n## 当前链路角色：")
	builder.WriteString(item.Label)
	builder.WriteString("\n")
	builder.WriteString(item.Mission)
	builder.WriteString("\n硬约束：\n")
	for index, line := range item.Guidelines {
		builder.WriteString(fmt.Sprintf("%d. %s\n", index+1, line))
	}
	if len(item.Next) > 0 {
		labels := make([]string, 0, len(item.Next))
		for _, next := range item.Next {
			if nextStage, exists := Get(next); exists {
				labels = append(labels, nextStage.Label)
			}
		}
		if len(labels) > 0 {
			builder.WriteString("本阶段完成后交给：" + strings.Join(labels, "、") + "。越界请求交回总控，不要自己跨阶段动手。")
		}
	}
	return builder.String()
}

// FilterTools 按阶段白名单过滤工具名。
//
// 白名单配置错误（名字写错、或该 scope 下工具本就少）会导致过滤后所剩无几，
// 这时回退到原始集合：一个能工作的宽工具集，比一个"守规矩但什么也做不了"的
// Agent 更有价值。
func FilterTools(names []string, stageID string) []string {
	item, ok := Get(stageID)
	if !ok || len(item.AllowedTools) == 0 {
		return names
	}
	allowed := make(map[string]struct{}, len(item.AllowedTools))
	for _, name := range item.AllowedTools {
		allowed[name] = struct{}{}
	}
	filtered := make([]string, 0, len(names))
	for _, name := range names {
		if _, hit := allowed[name]; hit {
			filtered = append(filtered, name)
		}
	}
	if len(filtered) < minStageTools {
		return names
	}
	return filtered
}
