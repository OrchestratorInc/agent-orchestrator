package automation

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// configSpawner records each launch request and stops the launch there, so a
// claimed run is released back to pending.
type configSpawner struct{ calls []ports.SpawnConfig }

func (s *configSpawner) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	s.calls = append(s.calls, cfg)
	return domain.Session{}, 0, 0, errors.New("stop after recording the launch")
}

func (s *configSpawner) RequestKill(context.Context, domain.SessionID) (sessionmanager.KillResult, error) {
	return sessionmanager.KillResult{}, nil
}

type runNowFixture struct {
	ctx     context.Context
	store   *sqlite.Store
	svc     *Service
	spawner *configSpawner
	now     *time.Time
}

func newRunNowFixture(t *testing.T) runNowFixture {
	t.Helper()
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "p1", Path: "/tmp/p1", RegisteredAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, time.December, 2, 9, 0, 0, 0, time.UTC)
	ids := 0
	spawner := &configSpawner{}
	svc := New(Deps{Store: st, Spawner: spawner, Clock: func() time.Time { return now }, NewID: func() string { ids++; return "id-" + string(rune('a'+ids)) }})
	return runNowFixture{ctx: ctx, store: st, svc: svc, spawner: spawner, now: &now}
}

func (f runNowFixture) createHourly(t *testing.T, enabled bool) domain.Automation {
	t.Helper()
	auto, err := f.svc.Create(f.ctx, CreateInput{
		ProjectID: "p1", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker,
		RRule: "FREQ=HOURLY;BYMINUTE=30;BYSECOND=0", Timezone: "UTC", Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	return auto
}

func apiErrorCode(err error) string {
	var apiError *apierr.Error
	if errors.As(err, &apiError) {
		return apiError.Code
	}
	return ""
}

// Run now queues a manual run for now that the scheduler launches as a manual
// start, even while the automation is turned off, and leaves the definition's
// enabled state and schedule alone.
func TestRunNowQueuesManualRunForPausedAutomation(t *testing.T) {
	f := newRunNowFixture(t)
	auto := f.createHourly(t, false)

	run, err := f.svc.RunNow(f.ctx, auto.ID)
	if err != nil {
		t.Fatalf("RunNow: %v", err)
	}
	if run.ID == "" || !run.Manual || run.Status != domain.AutomationRunPending || !run.ScheduledFor.Equal(*f.now) {
		t.Fatalf("run = %+v, want a pending manual run for now", run)
	}
	select {
	case <-f.svc.Kicks():
	default:
		t.Fatal("RunNow did not wake the scheduler")
	}
	after, err := f.svc.Get(f.ctx, auto.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Enabled || !after.NextRunAt.Equal(auto.NextRunAt) || after.LastRunAt != nil || after.RRuleText != auto.RRuleText {
		t.Fatalf("definition after RunNow = enabled:%v next:%s last:%v rule:%q, want it unchanged", after.Enabled, after.NextRunAt, after.LastRunAt, after.RRuleText)
	}

	if err := f.svc.Tick(f.ctx, *f.now); err == nil {
		t.Fatal("Tick: want the recorded launch error")
	}
	if len(f.spawner.calls) != 1 {
		t.Fatalf("launches = %d, want the paused automation's manual run launched once", len(f.spawner.calls))
	}
	cfg := f.spawner.calls[0]
	if !cfg.ManualStart || cfg.AutomationRunID == nil || *cfg.AutomationRunID != run.ID || cfg.AutomationID != auto.ID {
		t.Fatalf("launch = manual:%v run:%v automation:%s, want a manual start of %s", cfg.ManualStart, cfg.AutomationRunID, cfg.AutomationID, run.ID)
	}
}

// Only one run at a time: a run waiting, starting or running refuses Run now
// with a conflict that names it.
func TestRunNowRefusesWhileRunInProgress(t *testing.T) {
	f := newRunNowFixture(t)
	auto := f.createHourly(t, true)
	first, err := f.svc.RunNow(f.ctx, auto.ID)
	if err != nil {
		t.Fatalf("RunNow: %v", err)
	}
	assertInProgress := func(state string) {
		t.Helper()
		_, err := f.svc.RunNow(f.ctx, auto.ID)
		var apiError *apierr.Error
		if !errors.As(err, &apiError) || apiError.Kind != apierr.KindConflict || apiError.Code != "AUTOMATION_RUN_IN_PROGRESS" || apiError.Details["runId"] != string(first.ID) {
			t.Fatalf("RunNow beside a %s run = %#v, want AUTOMATION_RUN_IN_PROGRESS naming %s", state, err, first.ID)
		}
	}
	assertInProgress("pending")

	if _, ok, err := f.store.ClaimNextAutomationRun(f.ctx, *f.now, f.now.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("claim ok=%v err=%v", ok, err)
	}
	assertInProgress("spawning")

	session, err := f.store.CreateSession(f.ctx, domain.SessionRecord{ProjectID: "p1", Kind: domain.KindWorker, CreatedAt: *f.now, UpdatedAt: *f.now})
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := f.store.MarkAutomationRunRunning(f.ctx, first.ID, session.ID, *f.now); err != nil || !ok {
		t.Fatalf("mark running ok=%v err=%v", ok, err)
	}
	assertInProgress("running")

	if ok, err := f.store.CompleteAutomationRun(f.ctx, first.ID, *f.now); err != nil || !ok {
		t.Fatalf("complete ok=%v err=%v", ok, err)
	}
	if _, err := f.svc.RunNow(f.ctx, auto.ID); err != nil {
		t.Fatalf("RunNow after the run finished = %v, want a new run", err)
	}
}

func TestRunNowRefusesCalledUnknownAndArchived(t *testing.T) {
	f := newRunNowFixture(t)
	called, err := f.svc.Create(f.ctx, CreateInput{ProjectID: "p1", DisplayName: "Hook", Prompt: "Triage {{body.title}}", Kind: domain.KindWorker, Trigger: domain.AutomationTriggerCall})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, err := f.svc.RunNow(f.ctx, called.ID); !isAPIError(err, apierr.KindInvalid) || apiErrorCode(err) != "AUTOMATION_RUN_NOW_UNSUPPORTED" {
		t.Fatalf("RunNow on a called automation = %v, want AUTOMATION_RUN_NOW_UNSUPPORTED", err)
	}
	if _, err := f.svc.RunNow(f.ctx, "automation-missing"); !isAPIError(err, apierr.KindNotFound) || apiErrorCode(err) != "AUTOMATION_NOT_FOUND" {
		t.Fatalf("RunNow on an unknown id = %v, want AUTOMATION_NOT_FOUND", err)
	}

	auto := f.createHourly(t, true)
	if err := f.store.UpsertProject(f.ctx, domain.ProjectRecord{ID: "p1", Path: "/tmp/p1", RegisteredAt: *f.now, ArchivedAt: *f.now}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.RunNow(f.ctx, auto.ID); !isAPIError(err, apierr.KindNotFound) || apiErrorCode(err) != "PROJECT_NOT_FOUND" {
		t.Fatalf("RunNow in an archived project = %v, want PROJECT_NOT_FOUND", err)
	}
	if page, err := f.store.ListAutomationRuns(f.ctx, domain.AutomationRunFilter{AutomationID: auto.ID, Limit: 10}); err != nil || page.Total != 0 {
		t.Fatalf("runs after refusals = %+v err=%v, want none", page, err)
	}
}

// A manual run waiting when a scheduled occurrence comes due is not failed as
// superseded; it launches first, and the occurrence waits its turn.
func TestRunNowIsNotSupersededByScheduledOccurrence(t *testing.T) {
	f := newRunNowFixture(t)
	auto := f.createHourly(t, true) // next run 09:30
	run, err := f.svc.RunNow(f.ctx, auto.ID)
	if err != nil {
		t.Fatalf("RunNow: %v", err)
	}
	*f.now = auto.NextRunAt.Add(time.Second)
	_ = f.svc.Tick(f.ctx, *f.now)

	manual, ok, err := f.store.GetAutomationRun(f.ctx, run.ID)
	if err != nil || !ok {
		t.Fatalf("manual run ok=%v err=%v", ok, err)
	}
	if manual.Status != domain.AutomationRunPending || manual.ErrorMessage == "Superseded by a newer scheduled occurrence" {
		t.Fatalf("manual run = %s %q, want it pending again after its released launch, not superseded", manual.Status, manual.ErrorMessage)
	}
	if len(f.spawner.calls) != 1 || f.spawner.calls[0].AutomationRunID == nil || *f.spawner.calls[0].AutomationRunID != run.ID {
		t.Fatalf("launches = %+v, want the manual run launched first", f.spawner.calls)
	}
	page, err := f.store.ListAutomationRuns(f.ctx, domain.AutomationRunFilter{AutomationID: auto.ID, Limit: 10})
	if err != nil || page.Total != 2 {
		t.Fatalf("runs = %+v err=%v, want the manual run and the 09:30 occurrence", page, err)
	}
	for _, r := range page.Items {
		if r.Status != domain.AutomationRunPending {
			t.Fatalf("run %s = %s %q, want both pending", r.ID, r.Status, r.ErrorMessage)
		}
	}
}
