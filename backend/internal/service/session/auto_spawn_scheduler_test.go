package session

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/automation"
	sessionmanager "github.com/OrchestratorInc/agent-orchestrator/backend/internal/session_manager"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// A schedule whose agent exits at once used to retry every 15s tick until the
// next occurrence. The real scheduler, breaker and store must stop it after
// three tries and leave the run failed with a reason, never pending.
func TestScheduledRunFailsOnceRealBreakerPauses(t *testing.T) {
	ctx := context.Background()
	store := sqlitetest.MustOpen(t)
	now := time.Date(2026, 11, 27, 4, 0, 0, 0, time.UTC)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	attempts := 0
	fc := &fakeCommander{spawnHook: func(context.Context) { attempts++ }, spawnErr: fmt.Errorf("spawn: %w: agent exited", sessionmanager.ErrRuntimeCreate)}
	sessions := NewWithDeps(Deps{Manager: fc, Store: store, Clock: func() time.Time { return now }})
	ids := 0
	scheduler := automation.New(automation.Deps{Store: store, Spawner: automationSpawner{sessions}, Clock: func() time.Time { return now }, NewID: func() string { ids++; return fmt.Sprint(ids) }})
	def, err := store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "mer", DisplayName: "Daily", Prompt: "Review", Kind: domain.KindWorker,
		RRuleText: "DTSTART:20261127T040000Z\nRRULE:FREQ=DAILY", Timezone: "UTC", Enabled: true, NextRunAt: now, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}

	for tick := 0; tick < 20; tick++ {
		wait, _ := scheduler.StartTick(ctx, now)
		_ = wait()
		now = now.Add(15 * time.Second)
	}
	if attempts != autoSpawnFailureLimit {
		t.Fatalf("agent launches = %d over 20 ticks, want %d", attempts, autoSpawnFailureLimit)
	}
	runs, err := store.ListAutomationRuns(ctx, domain.AutomationRunFilter{AutomationID: def.ID, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(runs.Items) != 1 {
		t.Fatalf("runs = %+v, want one occurrence", runs.Items)
	}
	run := runs.Items[0]
	if run.Status != domain.AutomationRunFailed || !strings.Contains(run.ErrorMessage, "RUNTIME_CREATE_FAILED") || !strings.Contains(run.ErrorMessage, "paused") {
		t.Fatalf("run = %s %q, want failed with the pause reason", run.Status, run.ErrorMessage)
	}

	// A manual start in the same project still goes through.
	fc.spawnErr = nil
	if _, _, _, err := sessions.Spawn(ctx, manualStart); err != nil {
		t.Fatalf("manual start = %v, want it to run while automatic starts are paused", err)
	}
}

type automationSpawner struct{ *Service }

func (s automationSpawner) SetAutomationModel(context.Context, domain.SessionID, string, string, string, string) error {
	return nil
}

func (s automationSpawner) SendAutomationPrompt(ctx context.Context, id domain.SessionID, message, _, _, _ string) error {
	return s.Send(ctx, id, message, nil)
}
