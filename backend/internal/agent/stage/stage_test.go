package stage

import (
	"strings"
	"testing"

	agenttool "yingce/backend/internal/agent/tool"
)

// 白名单里的名字必须真实存在于工具策略，否则该阶段会静默少一批工具。
func TestAllowedToolsExistInPolicy(t *testing.T) {
	known := make(map[string]struct{})
	for _, name := range agenttool.Names() {
		known[name] = struct{}{}
	}
	for _, item := range All() {
		for _, name := range item.AllowedTools {
			if _, ok := known[name]; !ok {
				t.Errorf("阶段 %s 的白名单包含未知工具 %s", item.ID, name)
			}
		}
	}
}

func TestNormalizeFallsBackToOrchestrator(t *testing.T) {
	if got := Normalize(""); got != Orchestrator {
		t.Fatalf("空阶段应归到总控，实际 %s", got)
	}
	if got := Normalize("不存在的阶段"); got != Orchestrator {
		t.Fatalf("未知阶段应归到总控，实际 %s", got)
	}
	if got := Normalize(Storyboard); got != Storyboard {
		t.Fatalf("已知阶段不应被改写，实际 %s", got)
	}
}

func TestEveryStageHasDistinctIdentity(t *testing.T) {
	seen := map[string]bool{}
	for _, item := range All() {
		if item.ID == "" || item.Label == "" || item.Mission == "" {
			t.Fatalf("阶段标识不完整：%+v", item)
		}
		if seen[item.ID] {
			t.Fatalf("阶段重复：%s", item.ID)
		}
		seen[item.ID] = true
	}
	if len(All()) < 8 {
		t.Fatalf("制作链路至少要有总控 + 7 个环节，实际 %d", len(All()))
	}
}

func TestPromptFragmentOnlyForLeafStages(t *testing.T) {
	if got := PromptFragment(Orchestrator); got != "" {
		t.Fatalf("总控不应注入额外角色片段，实际 %q", got)
	}
	fragment := PromptFragment(Script)
	for _, want := range []string{"当前链路角色", "剧本 Agent", "硬约束"} {
		if !strings.Contains(fragment, want) {
			t.Fatalf("剧本片段缺少 %q：%s", want, fragment)
		}
	}
}

func TestFilterToolsNarrowsAndFallsBack(t *testing.T) {
	names := []string{agenttool.WebSearch, agenttool.WebFetch, agenttool.GenerateMedia, agenttool.PlanUpdate}
	narrowed := FilterTools(names, Script)
	if len(narrowed) != 3 {
		t.Fatalf("剧本阶段应保留 3 个工具，实际 %v", narrowed)
	}
	for _, name := range narrowed {
		if name == agenttool.GenerateMedia {
			t.Fatal("剧本阶段不应拿到视频生成工具")
		}
	}
	// 白名单之外的阶段（总控）不收缩。
	if got := FilterTools(names, Orchestrator); len(got) != len(names) {
		t.Fatalf("总控不应收缩工具，实际 %v", got)
	}
	// 只剩 2 个命中时回退原集合，避免 Agent 无工具可用。
	sparse := FilterTools([]string{agenttool.WebSearch, agenttool.WebFetch}, Script)
	if len(sparse) != 2 {
		t.Fatalf("少量命中应回退原集合，实际 %v", sparse)
	}
	tooFew := FilterTools([]string{agenttool.WebSearch, agenttool.GenerateMedia}, Script)
	if len(tooFew) != 2 {
		t.Fatalf("命中不足下限时应回退原集合，实际 %v", tooFew)
	}
}
