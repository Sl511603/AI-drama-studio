package app

import (
	"strings"
	"testing"

	agentstage "yingce/backend/internal/agent/stage"
)

// 阶段接线最容易出的错不是"过滤没生效"，而是"过滤按两套规则生效"：
// 下发给模型的工具集与执行器放行的工具集不一致，于是模型调了看得到的工具
// 却被判越权。以下用例把这两侧钉在同一个推导路径上。

func cloudAgentStageTestRequest(stageID string) CloudAgentRequest {
	req := CloudAgentRequest{
		CanvasID: "agent-canvas", Prompt: "做镜头", Model: "text-test",
		ChannelID: "channel", ChannelModelKey: "text-test",
		PermissionMode: "auto", ContextScope: []string{"canvas"},
		IdempotencyKey: "agent-stage-key", Stage: stageID,
	}
	req.Budget.MaxCredits = 1
	return req
}

func cloudAgentToolNameSet(tools []map[string]any) map[string]struct{} {
	out := make(map[string]struct{}, len(tools))
	for _, item := range tools {
		function, ok := item["function"].(map[string]any)
		if !ok {
			continue
		}
		name, _ := function["name"].(string)
		out[name] = struct{}{}
	}
	return out
}

func TestCloudAgentStageNarrowsOfferedTools(t *testing.T) {
	orchestrator := cloudAgentToolNameSet(cloudAgentTools(cloudAgentStageTestRequest(agentstage.Orchestrator)))
	for _, stageID := range []string{agentstage.Script, agentstage.Storyboard, agentstage.Image, agentstage.Video, agentstage.Voice, agentstage.Edit, agentstage.Publish} {
		stageTools := cloudAgentToolNameSet(cloudAgentTools(cloudAgentStageTestRequest(stageID)))
		if len(stageTools) == 0 {
			t.Fatalf("%s: 阶段工具集为空，Agent 无法工作", stageID)
		}
		if len(stageTools) >= len(orchestrator) {
			t.Fatalf("%s: 阶段工具集 %d 未小于总控 %d", stageID, len(stageTools), len(orchestrator))
		}
		for name := range stageTools {
			if _, ok := orchestrator[name]; !ok {
				t.Fatalf("%s: 工具 %s 不在 scope 允许范围内（阶段白名单越过了 scope）", stageID, name)
			}
		}
	}
}

func TestCloudAgentStageOfferedToolsMatchAuthorization(t *testing.T) {
	for _, stageID := range []string{agentstage.Orchestrator, agentstage.Script, agentstage.Image, agentstage.Edit, agentstage.Publish} {
		req := cloudAgentStageTestRequest(stageID)
		offered := cloudAgentToolNameSet(cloudAgentTools(req))
		for _, name := range CloudAgentSupportedToolNames() {
			allowed := cloudAgentToolAllowed(req, name)
			_, visible := offered[name]
			if visible != allowed {
				t.Fatalf("%s: 工具 %s 下发=%v 放行=%v，两者必须一致", stageID, name, visible, allowed)
			}
		}
	}
}

func TestCloudAgentStageFallsBackWhenScopeBlocksWhitelist(t *testing.T) {
	// 只读模式下画面 Agent 的生成工具全部被 scope 拒绝；此时必须回退到
	// scope 全集，而不是让这个角色拿着空工具集空转。
	req := cloudAgentStageTestRequest(agentstage.Image)
	req.PermissionMode = "read_only"
	tools := cloudAgentToolNameSet(cloudAgentTools(req))
	if len(tools) < 3 {
		t.Fatalf("只读画面 Agent 只剩 %d 个工具，应回退到 scope 全集", len(tools))
	}
	if _, ok := tools["canvas_get_state"]; !ok {
		t.Fatalf("回退后应保留只读的读取工具，实际=%v", tools)
	}
}

func TestCloudAgentStageInjectsPromptFragment(t *testing.T) {
	profile := cloudAgentProfileSnapshot{Revision: agentProfileRevision(nil), Hash: agentProfileHash("")}
	fragment, _, err := compileCloudAgentPolicies(cloudAgentStageTestRequest(agentstage.Script), defaultCanvasAppearance().AgentName, "", profile)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"当前链路角色", "剧本 Agent", "硬约束", "web_search"} {
		if !strings.Contains(fragment, want) {
			t.Fatalf("剧本阶段提示词缺少 %q", want)
		}
	}
	if !strings.Contains(fragment, `"stage":"script"`) {
		t.Fatalf("执行上下文应带上阶段标识，实际提示词未包含 stage:script")
	}

	orchestrator, _, err := compileCloudAgentPolicies(cloudAgentStageTestRequest(agentstage.Orchestrator), defaultCanvasAppearance().AgentName, "", profile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(orchestrator, "当前链路角色") {
		t.Fatal("总控不应注入子角色段落")
	}
}

func TestValidateCloudAgentRequestRejectsUnknownStage(t *testing.T) {
	req := cloudAgentStageTestRequest("make-movie")
	if err := validateCloudAgentRequest(&req); err == nil {
		t.Fatal("未知阶段必须被拒绝，不能静默退回总控")
	}
	req = cloudAgentStageTestRequest(" " + agentstage.Edit + " ")
	if err := validateCloudAgentRequest(&req); err != nil {
		t.Fatalf("阶段标识应允许首尾空白并归一：%v", err)
	}
	if req.Stage != agentstage.Edit {
		t.Fatalf("阶段未归一化：%q", req.Stage)
	}
	req = cloudAgentStageTestRequest("")
	if err := validateCloudAgentRequest(&req); err != nil {
		t.Fatalf("省略阶段应视为总控：%v", err)
	}
}

func TestCloudAgentStagesExposeFullChain(t *testing.T) {
	items := CloudAgentStages()
	if len(items) < 8 {
		t.Fatalf("链路阶段至少 8 个（总控 + 七条链路），实际 %d", len(items))
	}
	if items[0]["orchestrator"] != true {
		t.Fatal("总控必须排在最前，前端按顺序渲染链路")
	}
	for _, item := range items {
		if item["label"] == "" || item["mission"] == "" {
			t.Fatalf("阶段 %v 缺少展示字段", item["id"])
		}
	}
}
