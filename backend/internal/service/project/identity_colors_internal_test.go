package project

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Orchestrators without a chosen color start apart: each takes the next palette
// color no project chose, in registration order.
func TestIdentitiesHandOutDistinctDefaultColors(t *testing.T) {
	at := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	rows := []domain.ProjectRecord{
		{ID: "web", DisplayName: "web", RegisteredAt: at},
		{ID: "api", DisplayName: "api", RegisteredAt: at.Add(time.Minute), Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Color: "green.drummer"}}},
		{ID: "docs", DisplayName: "docs", RegisteredAt: at.Add(2 * time.Minute)},
		{ID: "ops", DisplayName: "ops", RegisteredAt: at.Add(3 * time.Minute)},
	}
	got := identities(rows)
	want := map[string]string{"web": "blue", "api": "green.drummer", "docs": "violet", "ops": "amber"}
	for id, color := range want {
		if got[id].Color != color {
			t.Fatalf("%s color = %q, want %q (all: %+v)", id, got[id].Color, color, got)
		}
	}
}
