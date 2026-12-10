package database

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"yingce/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

// 视觉输入曾经默认关闭，历史渠道模型把 maxImages 写成了 0，
// 导致多模态模型在 Agent 里看不到附件。v122 只回填已知支持图片输入的家族，
// 管理员手工调过的值（>0）和普通文本模型保持不动。
func TestTextModelVisionDefaultsMigration(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "migration.db")), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.ChannelModel{}); err != nil {
		t.Fatal(err)
	}

	config := func(maxImages int) string {
		raw, _ := json.Marshal(map[string]any{
			"version": 1,
			"text": map[string]any{
				"contextWindowTokens": 128000,
				"maxOutputTokens":     16384,
				"references":          map[string]any{"promptMaxChars": 32000, "maxImages": maxImages, "maxImageBytes": 0},
			},
		})
		return string(raw)
	}
	rows := []model.ChannelModel{
		{ID: "vision", ChannelID: "c1", ModelKey: "gpt-4o", Capability: "text", CapabilityConfigJSON: config(0)},
		{ID: "plain", ChannelID: "c1", ModelKey: "deepseek-chat", Capability: "text", CapabilityConfigJSON: config(0)},
		{ID: "manual", ChannelID: "c1", ModelKey: "claude-3-5-sonnet", Capability: "text", CapabilityConfigJSON: config(2)},
	}
	if err := db.Create(&rows).Error; err != nil {
		t.Fatal(err)
	}

	var target *migration
	for index := range schemaMigrations {
		if schemaMigrations[index].version == 122 {
			target = &schemaMigrations[index]
			break
		}
	}
	if target == nil {
		t.Fatal("migration 122 not registered")
	}
	if err := target.apply(db); err != nil {
		t.Fatal(err)
	}

	readImages := func(id string) int {
		var row model.ChannelModel
		if err := db.First(&row, "id = ?", id).Error; err != nil {
			t.Fatal(err)
		}
		var parsed struct {
			Text struct {
				References struct {
					MaxImages     int   `json:"maxImages"`
					MaxImageBytes int64 `json:"maxImageBytes"`
				} `json:"references"`
			} `json:"text"`
		}
		if err := json.Unmarshal([]byte(row.CapabilityConfigJSON), &parsed); err != nil {
			t.Fatal(err)
		}
		return parsed.Text.References.MaxImages
	}
	if got := readImages("vision"); got != 9 {
		t.Fatalf("gpt-4o maxImages = %d, want 9", got)
	}
	if got := readImages("plain"); got != 0 {
		t.Fatalf("deepseek-chat maxImages = %d, want 0", got)
	}
	if got := readImages("manual"); got != 2 {
		t.Fatalf("admin-configured maxImages = %d, want 2 (must not be overwritten)", got)
	}
	// 迁移必须可重复执行：再跑一次结果不变。
	if err := target.apply(db); err != nil {
		t.Fatal(err)
	}
	if got := readImages("vision"); got != 9 {
		t.Fatalf("migration is not repeatable: maxImages = %d", got)
	}
}
