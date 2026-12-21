package session

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A session without a project takes the Settings default agent when its spawn
// names none; a named agent always wins.
func TestStandaloneSpawnUsesTheSettingsDefaultAgent(t *testing.T) {
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: fc, Store: newFakeStore()})
	svc.SetStandaloneDefaultAgent(func(context.Context) domain.AgentHarness { return domain.HarnessCodex })
	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker}); err != nil {
		t.Fatal(err)
	}
	if fc.spawnedCfg.Harness != domain.HarnessCodex {
		t.Fatalf("harness = %q, want the standalone default", fc.spawnedCfg.Harness)
	}
	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode}); err != nil {
		t.Fatal(err)
	}
	if fc.spawnedCfg.Harness != domain.HarnessClaudeCode {
		t.Fatalf("harness = %q, want the named agent", fc.spawnedCfg.Harness)
	}

	unset := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: newFakeStore()})
	unset.SetStandaloneDefaultAgent(func(context.Context) domain.AgentHarness { return "" })
	_, _, _, err := unset.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker})
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != "HARNESS_REQUIRED" {
		t.Fatalf("without a default: %v, want HARNESS_REQUIRED", err)
	}
}
