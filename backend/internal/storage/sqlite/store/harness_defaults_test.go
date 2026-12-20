package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestHarnessDefaultsPersistIndependentlyAndReset(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || len(initial.HarnessDefaults) != 0 {
		t.Fatalf("initial defaults = %+v, %v", initial, err)
	}
	var wg sync.WaitGroup
	for _, agent := range []domain.AgentHarness{domain.HarnessCodex, domain.HarnessClaudeCode} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.SetHarnessDefault(ctx, agent, domain.HarnessDefault{DisabledModels: []string{string(agent) + "-model"}}, time.Now()); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	saved, err := s.GetAppSettings(ctx)
	if err != nil || len(saved.HarnessDefaults) != 2 {
		t.Fatalf("saved = %+v, %v", saved, err)
	}
	if !slices.Equal(saved.HarnessDefaults["codex"].DisabledModels, []string{"codex-model"}) || !slices.Equal(saved.HarnessDefaults["claude-code"].DisabledModels, []string{"claude-code-model"}) {
		t.Fatalf("defaults lost values: %+v", saved.HarnessDefaults)
	}
	if err := s.SetHarnessDefault(ctx, domain.HarnessCodex, domain.HarnessDefault{}, time.Now()); err != nil {
		t.Fatal(err)
	}
	reset, err := s.GetAppSettings(ctx)
	if err != nil || len(reset.HarnessDefaults) != 1 || reset.HarnessDefaults["claude-code"].IsZero() {
		t.Fatalf("reset changed another harness: %+v, %v", reset, err)
	}
	if reset.DefaultSessionMode != initial.DefaultSessionMode || reset.VersionRefresh != initial.VersionRefresh {
		t.Fatal("harness defaults changed unrelated settings")
	}
}

func TestDefaultModelAndStandaloneDefaultPersist(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dataDir)
	initial, err := s.GetAppSettings(ctx)
	if err != nil || initial.StandaloneDefault != (domain.StandaloneDefault{}) {
		t.Fatalf("initial standalone default = %+v, %v", initial.StandaloneDefault, err)
	}
	value := domain.HarnessDefault{DefaultModel: "gpt-5", DefaultEffort: "high"}
	if err := s.SetHarnessDefault(ctx, domain.HarnessCodex, value, time.Now()); err != nil {
		t.Fatal(err)
	}
	standalone := domain.StandaloneDefault{Agent: domain.HarnessClaudeCode, Model: "opus", Effort: "max"}
	if err := s.SetStandaloneDefault(ctx, standalone, time.Now()); err != nil {
		t.Fatal(err)
	}
	saved, err := s.GetAppSettings(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got := saved.HarnessDefaults["codex"]; got.DefaultModel != "gpt-5" || got.DefaultEffort != "high" {
		t.Fatalf("harness default = %+v", got)
	}
	if saved.StandaloneDefault != standalone {
		t.Fatalf("standalone default = %+v", saved.StandaloneDefault)
	}
	// Keys written by builds before defaultModel existed never become defaults.
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	if _, err := raw.ExecContext(ctx, `UPDATE app_settings SET harness_defaults = json('{"aider":{"model":"old","effort":"low"}}') WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	legacy, err := s.GetAppSettings(ctx)
	if err != nil || !legacy.HarnessDefaults["aider"].IsZero() {
		t.Fatalf("legacy keys = %+v, %v", legacy.HarnessDefaults["aider"], err)
	}
}

func TestAgentOrderPersistsAndClears(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || len(initial.AgentOrder) != 0 {
		t.Fatalf("initial agent order = %v, %v", initial.AgentOrder, err)
	}
	order := []string{"opencode-v2", "codex", "opencode"}
	if err := s.SetAgentOrder(ctx, order, time.Now()); err != nil {
		t.Fatal(err)
	}
	saved, err := s.GetAppSettings(ctx)
	if err != nil || !slices.Equal(saved.AgentOrder, order) {
		t.Fatalf("saved agent order = %v, %v", saved.AgentOrder, err)
	}
	if err := s.SetAgentOrder(ctx, nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	cleared, err := s.GetAppSettings(ctx)
	if err != nil || len(cleared.AgentOrder) != 0 {
		t.Fatalf("cleared agent order = %v, %v", cleared.AgentOrder, err)
	}
	if cleared.DefaultSessionMode != initial.DefaultSessionMode {
		t.Fatal("agent order changed unrelated settings")
	}
}
