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
		"new task":        {context.Background(), base, true},
		"orchestrator":    {context.Background(), with(func(c *ports.SpawnConfig) { c.ParentSessionID = "p-1" }), false},
		"unnamed caller":  {caller.With(context.Background(), "p-1"), base, false},
		"issue intake":    {context.Background(), with(func(c *ports.SpawnConfig) { c.CreatedBy = domain.SessionCreatedByAutomation }), false},
		"run now":         {context.Background(), with(func(c *ports.SpawnConfig) { c.AutomationRunID = &run }), false},
		"moved here":      {context.Background(), with(func(c *ports.SpawnConfig) { c.MovedHere = true }), false},
		"own, moved here": {context.Background(), with(func(c *ports.SpawnConfig) { c.MovedHere, c.StartedByUser = true, true }), true},
		"own, moved here with its conversation": {context.Background(), with(func(c *ports.SpawnConfig) {
			c.MovedHere, c.StartedByUser, c.Transfer = true, true, &ports.SpawnTransfer{}
		}), true},
		"reports elsewhere": {context.Background(), with(func(c *ports.SpawnConfig) {
			c.MovedHere, c.StartedByUser, c.ReportsTo = true, true, &domain.SessionRef{Place: domain.PlaceCloud, SessionID: "s1"}
		}), false},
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
	cfg.OrchestratorSessionID = ""
	if alone := buildSystemPromptText(cfg); !strings.Contains(alone, "ao report --done --note") || !strings.Contains(alone, "give results and questions to them in your reply") {
		t.Error("a user-started V2 worker without a running orchestrator is not told to save its reports")
	}
	cfg.StartedByUser = false
	if other := buildSystemPromptText(cfg); strings.Contains(other, "ao report --done --note") {
		t.Error("a V2 worker nobody reports for is told to save reports")
	}
	cfg.StartedByUser, cfg.OrchestratorSessionID = true, "ao-1"
	cfg.V2 = false
	v1 := buildSystemPromptText(cfg)
	cfg.StartedByUser = false
	if v1 != buildSystemPromptText(cfg) {
		t.Error("the V1 worker prompt depends on who started it")
	}
}

func TestPreparedTaskIsCreditedToWhoeverClaimsIt(t *testing.T) {
	for creator, want := range map[domain.SessionCreator]bool{domain.SessionCreatedByUser: true, domain.SessionCreatedByOrchestrator: false} {
		m, st, _, _ := newManager()
		m.runBackground = func(work func()) { work() }
		token, err := m.PrepareTaskWorkspace(context.Background(), st.projects["mer"])
		if err != nil {
			t.Fatal(err)
		}
		rec, _, _, err := m.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, TaskPreparation: token, CreatedBy: creator})
		if err != nil {
			t.Fatal(err)
		}
		if got := st.sessions[rec.ID].StartedByUser; rec.ID != "mer-1" || got != want {
			t.Errorf("claimed by %s: session %s StartedByUser = %v, want %v", creator, rec.ID, got, want)
		}
	}
}

// A prepared task's row is marked only after its first prompt is built.
func TestFirstPromptKnowsTheUserStartedTheTask(t *testing.T) {
	m, st, _, _ := newManager()
	setOrchestratorMode(m, domain.OrchestratorModeV2)
	st.sessions["mer-9"] = domain.SessionRecord{ID: "mer-9", ProjectID: "mer", Kind: domain.KindOrchestrator}
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, IsTaskPreparation: true}
	_, prompt, err := m.buildSpawnTexts(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, CreatedBy: domain.SessionCreatedByUser}, "mer-1")
	if err != nil || !strings.Contains(prompt, "The user started this task themselves") {
		t.Fatalf("first prompt does not say the user started the task: err=%v", err)
	}
}
