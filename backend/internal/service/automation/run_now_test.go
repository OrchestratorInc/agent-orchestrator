package automation

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// Run now queues one run with the automation's own prompt, refuses a second
// while one waits, and refuses a paused automation.
func TestRunNowQueuesOneRunOfTheAutomation(t *testing.T) {
	ctx := context.Background()
	store := sqlitetest.MustOpen(t)
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "p1", Path: "/tmp/p1", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, time.December, 5, 9, 0, 0, 0, time.UTC)
	tick := 0
	clock := func() time.Time { tick++; return base.Add(time.Duration(tick) * time.Second) }
	ids := 0
	spawner := &promptSpawner{}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: clock, NewID: func() string { ids++; return "id-" + string(rune('a'+ids)) }})

	auto, err := svc.Create(ctx, CreateInput{ProjectID: "p1", DisplayName: "Weekly", Prompt: "Summarize the week", Kind: domain.KindWorker, Cron: "0 9 * * 1", Timezone: "UTC"})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, err := svc.RunNow(ctx, "missing"); !isAPIError(err, apierr.KindNotFound) {
		t.Fatalf("unknown automation = %v, want not found", err)
	}
	run, err := svc.RunNow(ctx, auto.ID)
	if err != nil || run.Status != domain.AutomationRunPending || run.AutomationID != auto.ID {
		t.Fatalf("RunNow = %#v %v", run, err)
	}
	select {
	case <-svc.Kicks():
	default:
		t.Fatal("Run now did not kick the scheduler")
	}
	if _, err := svc.RunNow(ctx, auto.ID); !isAPIError(err, apierr.KindConflict) {
		t.Fatalf("second Run now while one waits = %v, want conflict", err)
	}

	_ = svc.Tick(ctx, clock())
	if len(spawner.prompts) != 1 || spawner.prompts[0] != "Summarize the week" {
		t.Fatalf("spawned prompts = %q, want the automation's prompt", spawner.prompts)
	}
	if _, err := svc.RunNow(ctx, auto.ID); err != nil {
		t.Fatalf("Run now after the run left the queue: %v", err)
	}

	off := false
	if _, err := svc.Update(ctx, auto.ID, UpdateInput{Enabled: &off}); err != nil {
		t.Fatalf("disable: %v", err)
	}
	if _, err := svc.RunNow(ctx, auto.ID); !isAPIError(err, apierr.KindConflict) {
		t.Fatalf("paused automation = %v, want conflict", err)
	}
}
