package sessionmanager

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestStartedByUser(t *testing.T) {
	run := domain.AutomationRunID("run-1")
	base := ports.SpawnConfig{ProjectID: "p", Kind: domain.KindWorker, CreatedBy: domain.SessionCreatedByUser}
	with := func(edit func(*ports.SpawnConfig)) ports.SpawnConfig {
		cfg := base
		edit(&cfg)
		return cfg
	}
	for name, tc := range map[string]struct {
		ctx  context.Context
		cfg  ports.SpawnConfig
		want bool
	}{
		"new task":         {context.Background(), base, true},
		"orchestrator":     {context.Background(), with(func(c *ports.SpawnConfig) { c.ParentSessionID = "p-1" }), false},
		"unnamed caller":   {caller.With(context.Background(), "p-1"), base, false},
		"issue intake":     {context.Background(), with(func(c *ports.SpawnConfig) { c.CreatedBy = domain.SessionCreatedByAutomation }), false},
		"run now":          {context.Background(), with(func(c *ports.SpawnConfig) { c.AutomationRunID = &run }), false},
		"moved here":       {context.Background(), with(func(c *ports.SpawnConfig) { c.MovedHere = true }), false},
		"unknown creator":  {context.Background(), with(func(c *ports.SpawnConfig) { c.CreatedBy = "" }), false},
		"new orchestrator": {context.Background(), with(func(c *ports.SpawnConfig) { c.Kind = domain.KindOrchestrator }), false},
	} {
		if got := startedByUser(tc.ctx, tc.cfg); got != tc.want {
			t.Errorf("%s: startedByUser = %v, want %v", name, got, tc.want)
		}
	}
}

func TestUserStartedV2WorkerAnswersTheUser(t *testing.T) {
	cfg := systemPromptConfig{Role: sessionPromptRoleWorker, OrchestratorSessionID: "ao-1", V2: true, Project: promptProject{ID: "ao", Repo: "o/r"}}
	own := buildSystemPromptText(cfg)
	if !strings.Contains(own, "It wakes the orchestrator.") || strings.Contains(own, "The user started this task themselves") {
		t.Error("an orchestrator's V2 worker prompt changed")
	}
	cfg.StartedByUser = true
	mine := buildSystemPromptText(cfg)
	for _, want := range []string{"give results and questions to them in your reply", "ao report --done --note", "only when the user asks you to", "tell the user."} {
		if !strings.Contains(mine, want) {
			t.Errorf("user-started worker prompt lacks %q", want)
		}
	}
	if strings.Contains(mine, "It wakes the orchestrator") {
		t.Error("a user-started worker is told its reports wake the orchestrator")
	}
	cfg.V2 = false
	v1 := buildSystemPromptText(cfg)
	cfg.StartedByUser = false
	if v1 != buildSystemPromptText(cfg) {
		t.Error("the V1 worker prompt depends on who started it")
	}
}
