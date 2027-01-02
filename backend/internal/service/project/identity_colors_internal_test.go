package project

import (
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// Orchestrators without a chosen color start apart: each takes the next palette
// color no project chose, in registration order. A saved default color is shown as it is.
func TestIdentitiesHandOutDistinctDefaultColors(t *testing.T) {
	at := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	rows := []domain.ProjectRecord{
		{ID: "web", DisplayName: "web", RegisteredAt: at},
		{ID: "api", DisplayName: "api", RegisteredAt: at.Add(time.Minute), Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Color: "green.drummer"}}},
		{ID: "docs", DisplayName: "docs", RegisteredAt: at.Add(2 * time.Minute)},
		{ID: "ops", DisplayName: "ops", RegisteredAt: at.Add(3 * time.Minute)},
		{ID: "old", DisplayName: "old", RegisteredAt: at.Add(-time.Minute), DefaultColor: "pink"},
	}
	got := identities(rows)
	want := map[string]string{"web": "blue", "api": "green.drummer", "docs": "violet", "ops": "amber", "old": "pink"}
	for id, color := range want {
		if got[id].Color != color {
			t.Fatalf("%s color = %q, want %q (all: %+v)", id, got[id].Color, color, got)
		}
	}
}

// A project whose orchestrator agent has no Chat driver is marked, so V2
// shows it as a project; one with no saved agent is not.
func TestIdentitiesMarkAgentsWithNoChat(t *testing.T) {
	at := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	rows := []domain.ProjectRecord{
		{ID: "web", DisplayName: "web", RegisteredAt: at, Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: domain.HarnessClaudeCode}}},
		{ID: "old", DisplayName: "old", RegisteredAt: at, Config: domain.ProjectConfig{Orchestrator: domain.RoleOverride{Harness: "aider"}}},
		{ID: "new", DisplayName: "new", RegisteredAt: at},
	}
	svc := &Service{supportsChat: func(h domain.AgentHarness) bool { return h == domain.HarnessClaudeCode }}
	got := svc.identities(rows)
	if got["web"].ChatUnsupported || !got["old"].ChatUnsupported || got["new"].ChatUnsupported {
		t.Fatalf("chat marks = web %v, old %v, new %v; want only old", got["web"].ChatUnsupported, got["old"].ChatUnsupported, got["new"].ChatUnsupported)
	}
	if (&Service{}).identities(rows)["old"].ChatUnsupported {
		t.Fatal("with no Chat check, every agent counts as supported")
	}
}

// A removed project keeps its chosen name, so it can come back to find it taken.
func TestIdentitiesNeverShowOneNameTwice(t *testing.T) {
	at := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	named := domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: "Ada"}}
	got := identities([]domain.ProjectRecord{
		{ID: "old", RegisteredAt: at, Config: named},
		{ID: "new", RegisteredAt: at.Add(time.Minute), Config: named},
	})
	if got["old"].Name != "Ada" || got["new"].Name != "Ada-2" {
		t.Fatalf("names = %q and %q, want Ada and Ada-2", got["old"].Name, got["new"].Name)
	}
}
