package automation

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// configSpawner records each launch request and stops the launch there with
// err (a plain, retryable error by default), so a claimed scheduled run is
// released back to pending and a manual run fails.
type configSpawner struct {
	calls         []ports.SpawnConfig
	kills         []domain.SessionID
	err           error
	resumePending map[domain.SessionID]bool
}

func (s *configSpawner) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	s.calls = append(s.calls, cfg)
	if s.err != nil {
		return domain.Session{}, 0, 0, s.err
	}
	return domain.Session{}, 0, 0, errors.New("stop after recording the launch")
}

func (s *configSpawner) RequestAutomationKill(_ context.Context, id domain.SessionID, _ string) (sessionmanager.KillResult, error) {
	s.kills = append(s.kills, id)
	return sessionmanager.KillResult{}, nil
}

func (s *configSpawner) ResumeAutomationAgent(context.Context, domain.SessionID, string) error {
	return nil
}

func (s *configSpawner) ResumeAfterQuitPending(id domain.SessionID) bool {
	return s.resumePending[id]
}

func (s *configSpawner) SendAutomationPrompt(context.Context, domain.SessionID, string, string, string, string) error {
	return nil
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

func TestRunNowStartsTheRunAPausedAutomationLeftWaiting(t *testing.T) {
	f := newRunNowFixture(t)
	auto := f.createHourly(t, true)
	*f.now = auto.NextRunAt.Add(time.Second)
	_ = f.svc.Tick(f.ctx, *f.now)
	page, err := f.store.ListAutomationRuns(f.ctx, domain.AutomationRunFilter{AutomationID: auto.ID, Limit: 10})
	if err != nil || page.Total != 1 || page.Items[0].Status != domain.AutomationRunPending {
		t.Fatalf("runs = %+v err=%v, want the 09:30 occurrence waiting", page, err)
	}
	waiting := page.Items[0]
	if _, err := f.svc.RunNow(f.ctx, auto.ID); apiErrorCode(err) != "AUTOMATION_RUN_IN_PROGRESS" {
		t.Fatalf("RunNow while enabled = %v, want AUTOMATION_RUN_IN_PROGRESS", err)
	}
	disabled := false
	if _, err := f.svc.Update(f.ctx, auto.ID, UpdateInput{Enabled: &disabled}); err != nil {
		t.Fatalf("pause: %v", err)
	}

	run, err := f.svc.RunNow(f.ctx, auto.ID)
	if err != nil {
		t.Fatalf("RunNow after pausing: %v", err)
	}
	if run.ID != waiting.ID || !run.Manual || run.Status != domain.AutomationRunPending {
		t.Fatalf("run = %+v, want the waiting occurrence %s as a manual run", run, waiting.ID)
	}
	if page, err := f.store.ListAutomationRuns(f.ctx, domain.AutomationRunFilter{AutomationID: auto.ID, Limit: 10}); err != nil || page.Total != 1 || !page.Items[0].Manual {
		t.Fatalf("runs = %+v err=%v, want only the occurrence, now manual", page, err)
	}
	_ = f.svc.Tick(f.ctx, f.now.Add(15*time.Second))
	if len(f.spawner.calls) != 2 || !f.spawner.calls[1].ManualStart || f.spawner.calls[1].AutomationRunID == nil || *f.spawner.calls[1].AutomationRunID != waiting.ID {
		t.Fatalf("launches = %+v, want the occurrence launched again as a manual start", f.spawner.calls)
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
// superseded; it launches first. When that launch fails, the manual run ends
// on its own error and the occurrence launches on the next pass instead of
// being superseded or held back.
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
	if manual.Status != domain.AutomationRunFailed || manual.ErrorMessage != "stop after recording the launch" {
		t.Fatalf("manual run = %s %q, want it failed on its own launch error, not superseded", manual.Status, manual.ErrorMessage)
	}
	if len(f.spawner.calls) != 1 || f.spawner.calls[0].AutomationRunID == nil || *f.spawner.calls[0].AutomationRunID != run.ID {
		t.Fatalf("launches = %+v, want the manual run launched first", f.spawner.calls)
	}
	page, err := f.store.ListAutomationRuns(f.ctx, domain.AutomationRunFilter{AutomationID: auto.ID, Limit: 10})
	if err != nil || page.Total != 2 {
		t.Fatalf("runs = %+v err=%v, want the manual run and the 09:30 occurrence", page, err)
	}
	var occurrence domain.AutomationRun
	for _, r := range page.Items {
		if r.ID != run.ID {
			occurrence = r
		}
	}
	if occurrence.Status != domain.AutomationRunPending || occurrence.Manual {
		t.Fatalf("occurrence = %+v, want the 09:30 occurrence pending", occurrence)
	}

	_ = f.svc.Tick(f.ctx, f.now.Add(15*time.Second))
	if len(f.spawner.calls) != 2 || f.spawner.calls[1].AutomationRunID == nil || *f.spawner.calls[1].AutomationRunID != occurrence.ID || f.spawner.calls[1].ManualStart {
		t.Fatalf("launches = %+v, want the 09:30 occurrence launched next as a scheduled start", f.spawner.calls)
	}
	after, ok, err := f.store.GetAutomationRun(f.ctx, occurrence.ID)
	if err != nil || !ok {
		t.Fatalf("occurrence ok=%v err=%v", ok, err)
	}
	// A scheduled occurrence keeps retrying a retryable launch error.
	if after.Status != domain.AutomationRunPending || after.AttemptCount != 1 {
		t.Fatalf("occurrence after its launch = %s attempts=%d, want it released for a retry", after.Status, after.AttemptCount)
	}
}

// A Run now ends on its first launch error, even one a schedule would retry,
// so it neither retries every pass nor blocks the next Run now.
func TestRunNowFailsOnFirstRetryableLaunchError(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want string
	}{
		{"conflict", apierr.Conflict("AGENT_AUTH_REQUIRED", "The agent is installed but the project credential was rejected", nil), "The agent is installed but the project credential was rejected"},
		{"internal", apierr.Internal("RUNTIME_CREATE_FAILED", "runtime create failed"), "runtime create failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRunNowFixture(t)
			f.spawner.err = tc.err
			auto := f.createHourly(t, false)
			run, err := f.svc.RunNow(f.ctx, auto.ID)
			if err != nil {
				t.Fatalf("RunNow: %v", err)
			}
			if err := f.svc.Tick(f.ctx, *f.now); err == nil {
				t.Fatal("Tick: want the launch error")
			}
			_ = f.svc.Tick(f.ctx, f.now.Add(15*time.Second))
			if len(f.spawner.calls) != 1 {
				t.Fatalf("launches = %d, want one attempt", len(f.spawner.calls))
			}
			got, ok, err := f.store.GetAutomationRun(f.ctx, run.ID)
			if err != nil || !ok {
				t.Fatalf("run ok=%v err=%v", ok, err)
			}
			if got.Status != domain.AutomationRunFailed || got.AttemptCount != 1 || got.FinishedAt == nil || !strings.Contains(got.ErrorMessage, tc.want) {
				t.Fatalf("run = %s attempts=%d finished=%v %q, want failed after one attempt with %q", got.Status, got.AttemptCount, got.FinishedAt, got.ErrorMessage, tc.want)
			}
			if _, err := f.svc.RunNow(f.ctx, auto.ID); err != nil {
				t.Fatalf("RunNow after the failed run = %v, want a new run", err)
			}
		})
	}
}

// An earlier Run now whose agent exited, or whose session ended, no longer
// holds the one-run slot on a paused automation, where no scheduled occurrence
// comes due to release it. A run whose agent is still alive keeps it.
func TestAnEndedManualRunIsClosed(t *testing.T) {
	for _, tc := range []struct {
		name       string
		kind       domain.SessionKind
		continued  bool
		activity   domain.ActivityState
		terminated bool
		wantStatus domain.AutomationRunStatus
		wantError  string
		wantQueued bool
		wantKill   bool
	}{
		{"agent exited", domain.KindWorker, false, domain.ActivityExited, false, domain.AutomationRunFailed, exitedBeforeDoneMessage, true, false},
		{"orchestrator exited", domain.KindOrchestrator, false, domain.ActivityExited, false, domain.AutomationRunFailed, exitedBeforeDoneMessage, true, true},
		{"continued orchestrator exited", domain.KindOrchestrator, true, domain.ActivityExited, false, domain.AutomationRunFailed, exitedBeforeDoneMessage, true, false},
		{"session ended", domain.KindWorker, false, domain.ActivityExited, true, domain.AutomationRunCompleted, "", true, false},
		{"agent still idle", domain.KindWorker, false, domain.ActivityIdle, false, domain.AutomationRunRunning, "", false, false},
	} {
		for _, via := range []string{"run now", "scheduler"} {
			t.Run(tc.name+" via "+via, func(t *testing.T) {
				f := newRunNowFixture(t)
				auto := f.createHourly(t, false)
				if _, err := f.svc.Update(f.ctx, auto.ID, UpdateInput{Kind: &tc.kind, ContinueSession: &tc.continued}); err != nil {
					t.Fatalf("Update kind: %v", err)
				}
				first, err := f.svc.RunNow(f.ctx, auto.ID)
				if err != nil {
					t.Fatalf("RunNow: %v", err)
				}
				if _, ok, err := f.store.ClaimNextAutomationRun(f.ctx, *f.now, f.now.Add(time.Minute)); err != nil || !ok {
					t.Fatalf("claim ok=%v err=%v", ok, err)
				}
				rec := domain.SessionRecord{ProjectID: "p1", Kind: tc.kind, Mode: domain.SessionModeChat, IsTerminated: tc.terminated, CreatedAt: *f.now, UpdatedAt: *f.now}
				rec.Activity.State = tc.activity
				session, err := f.store.CreateSession(f.ctx, rec)
				if err != nil {
					t.Fatal(err)
				}
				if ok, err := f.store.MarkAutomationRunRunning(f.ctx, first.ID, session.ID, *f.now); err != nil || !ok {
					t.Fatalf("mark running ok=%v err=%v", ok, err)
				}

				if via == "scheduler" {
					if err := f.svc.Tick(f.ctx, *f.now); err != nil {
						t.Fatalf("Tick: %v", err)
					}
				} else if next, err := f.svc.RunNow(f.ctx, auto.ID); tc.wantQueued {
					if err != nil || next.ID == first.ID || next.Status != domain.AutomationRunPending {
						t.Fatalf("RunNow = %+v, %v, want a new pending run", next, err)
					}
				} else if apiErrorCode(err) != "AUTOMATION_RUN_IN_PROGRESS" {
					t.Fatalf("RunNow = %v, want AUTOMATION_RUN_IN_PROGRESS while the agent is alive", err)
				}
				got, ok, err := f.store.GetAutomationRun(f.ctx, first.ID)
				if err != nil || !ok {
					t.Fatalf("first run ok=%v err=%v", ok, err)
				}
				if got.Status != tc.wantStatus || got.ErrorMessage != tc.wantError {
					t.Fatalf("first run = %s %q, want %s %q", got.Status, got.ErrorMessage, tc.wantStatus, tc.wantError)
				}
				if killed := len(f.spawner.kills) == 1 && f.spawner.kills[0] == session.ID; killed != tc.wantKill || len(f.spawner.kills) > 1 {
					t.Fatalf("kills = %v, want kill of %s: %v", f.spawner.kills, session.ID, tc.wantKill)
				}
			})
		}
	}
}

func TestRunNowDoesNotStartAWaitingOccurrenceBehindAnotherRun(t *testing.T) {
	f := newRunNowFixture(t)
	auto := f.createHourly(t, true)
	*f.now = auto.NextRunAt.Add(5 * time.Second)
	if _, err := f.svc.RunNow(f.ctx, auto.ID); err != nil {
		t.Fatalf("RunNow: %v", err)
	}
	_ = f.svc.Tick(f.ctx, *f.now)
	disabled := false
	if _, err := f.svc.Update(f.ctx, auto.ID, UpdateInput{Enabled: &disabled}); err != nil {
		t.Fatalf("pause: %v", err)
	}
	if _, err := f.svc.RunNow(f.ctx, auto.ID); apiErrorCode(err) != "AUTOMATION_RUN_IN_PROGRESS" {
		t.Fatalf("RunNow = %v, want AUTOMATION_RUN_IN_PROGRESS while the first Run now waits", err)
	}
	page, err := f.svc.Runs(f.ctx, domain.AutomationRunFilter{AutomationID: auto.ID})
	if err != nil {
		t.Fatal(err)
	}
	manual := 0
	for _, run := range page.Items {
		if run.Manual {
			manual++
		}
	}
	if len(page.Items) != 2 || manual != 1 {
		t.Fatalf("runs = %+v, want the occurrence and one Run now", page.Items)
	}
}

func TestKeptManualOrchestratorRunCompletesWhenItsTurnDoes(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name      string
		continued bool
		want      domain.AutomationRunStatus
		checks    int
	}{
		{"kept chat completes and stays open", true, domain.AutomationRunCompleted, 1},
		{"fresh orchestrator may still wait on its workers", false, domain.AutomationRunRunning, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			session := domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle}}
			store := continuedRunStore(now, session)
			delete(store.runs, "run-2")
			a := store.automations["automation-1"]
			a.Kind, a.Enabled, a.ContinueSession = domain.KindOrchestrator, false, tc.continued
			store.automations["automation-1"] = a
			run := store.runs["run-1"]
			run.Status, run.Manual = domain.AutomationRunRunning, true
			store.runs["run-1"] = run
			store.ready = true
			spawner := &recordingSpawner{store: store}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			if got := store.runs["run-1"].Status; got != tc.want || len(spawner.kills) != 0 || len(store.turnOnly) != tc.checks {
				t.Fatalf("run=%s kills=%v turnOnly=%v, want %s", got, spawner.kills, store.turnOnly, tc.want)
			}
		})
	}
}

func TestRunNowFailsWhenClosingTheLastOrchestratorFails(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		manual bool
		want   domain.AutomationRunStatus
	}{
		{"run now fails", true, domain.AutomationRunFailed},
		{"scheduled run waits for the next pass", false, domain.AutomationRunPending},
	} {
		t.Run(tc.name, func(t *testing.T) {
			session := domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle}}
			store := continuedRunStore(now, session)
			a := store.automations["automation-1"]
			a.Kind, a.ContinueSession = domain.KindOrchestrator, false
			store.automations["automation-1"] = a
			run := store.runs["run-2"]
			run.Manual = tc.manual
			store.runs["run-2"] = run
			spawner := &recordingSpawner{store: store, killErr: errors.New("destroy runtime failed")}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err == nil {
				t.Fatal("Tick succeeded, want the close error")
			}
			if got := store.runs["run-2"]; got.Status != tc.want || !strings.Contains(got.ErrorMessage, "destroy runtime failed") || len(spawner.calls) != 0 {
				t.Fatalf("run=%+v spawns=%d, want %s with the close error", got, len(spawner.calls), tc.want)
			}
		})
	}
}

func TestARecordedFailureOutlastsAStaleCompletion(t *testing.T) {
	f := newRunNowFixture(t)
	auto := f.createHourly(t, false)
	first, err := f.svc.RunNow(f.ctx, auto.ID)
	if err != nil {
		t.Fatalf("RunNow: %v", err)
	}
	if _, ok, err := f.store.ClaimNextAutomationRun(f.ctx, *f.now, f.now.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("claim ok=%v err=%v", ok, err)
	}
	session, err := f.store.CreateSession(f.ctx, domain.SessionRecord{ProjectID: "p1", Kind: domain.KindOrchestrator, IsTerminated: true, CreatedAt: *f.now, UpdatedAt: *f.now})
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := f.store.MarkAutomationRunRunning(f.ctx, first.ID, session.ID, *f.now); err != nil || !ok {
		t.Fatalf("mark running ok=%v err=%v", ok, err)
	}
	stale, _, err := f.store.GetAutomationRun(f.ctx, first.ID)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := f.store.RecordAutomationRunOutcome(f.ctx, first.ID, exitedBeforeDoneMessage, *f.now); err != nil || !ok {
		t.Fatalf("record ok=%v err=%v", ok, err)
	}
	if err := f.svc.closeEndedRun(f.ctx, stale, *f.now); err != nil {
		t.Fatalf("close with a stale run: %v", err)
	}
	if err := f.svc.Tick(f.ctx, *f.now); err != nil {
		t.Fatalf("Tick: %v", err)
	}
	got, _, err := f.store.GetAutomationRun(f.ctx, first.ID)
	if err != nil || got.Status != domain.AutomationRunFailed || got.ErrorMessage != exitedBeforeDoneMessage {
		t.Fatalf("run = %s %q, %v; want failed with the recorded outcome", got.Status, got.ErrorMessage, err)
	}
}

func TestRunNowStartsTheOccurrenceWaitingBehindAnExitedRunNow(t *testing.T) {
	f := newRunNowFixture(t)
	auto := f.createHourly(t, true)
	first, err := f.svc.RunNow(f.ctx, auto.ID)
	if err != nil {
		t.Fatalf("RunNow: %v", err)
	}
	if _, ok, err := f.store.ClaimNextAutomationRun(f.ctx, *f.now, f.now.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("claim ok=%v err=%v", ok, err)
	}
	rec := domain.SessionRecord{ProjectID: "p1", Kind: domain.KindWorker, CreatedAt: *f.now, UpdatedAt: *f.now}
	rec.Activity.State = domain.ActivityIdle
	session, err := f.store.CreateSession(f.ctx, rec)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := f.store.MarkAutomationRunRunning(f.ctx, first.ID, session.ID, *f.now); err != nil || !ok {
		t.Fatalf("mark running ok=%v err=%v", ok, err)
	}
	*f.now = auto.NextRunAt.Add(time.Second)
	_ = f.svc.Tick(f.ctx, *f.now)
	disabled := false
	if _, err := f.svc.Update(f.ctx, auto.ID, UpdateInput{Enabled: &disabled}); err != nil {
		t.Fatalf("pause: %v", err)
	}
	session.Activity.State = domain.ActivityExited
	if err := f.store.UpdateSession(f.ctx, session); err != nil {
		t.Fatal(err)
	}

	next, err := f.svc.RunNow(f.ctx, auto.ID)
	if err != nil || next.ID == first.ID || !next.Manual || !next.ScheduledFor.Equal(auto.NextRunAt) {
		t.Fatalf("RunNow = %+v, %v, want the waiting occurrence started on the first call", next, err)
	}
}

func TestRunNowClearsFailedScheduledWorkerUnlessResumePending(t *testing.T) {
	const raw429 = `ACP session/prompt: {"code":-32603,"message":"Internal error","data":{"details":"API error: 429 Too Many Requests"}}`
	for _, tc := range []struct {
		name          string
		activity      domain.ActivityState
		turnError     string
		resumePending bool
		wantQueued    bool
		wantMsg       string
	}{
		{name: "idle failed turn queues retry", activity: domain.ActivityIdle, turnError: raw429, wantQueued: true, wantMsg: "API error: 429 Too Many Requests"},
		{name: "exited failed turn queues retry", activity: domain.ActivityExited, turnError: raw429, wantQueued: true, wantMsg: "API error: 429 Too Many Requests"},
		{name: "crash resume pending stays fenced", activity: domain.ActivityExited, turnError: "controller ended before the turn completed", resumePending: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRunNowFixture(t)
			auto := f.createHourly(t, true)
			*f.now = auto.NextRunAt.Add(time.Second)
			firstID := domain.AutomationRunID("run-scheduled")
			if _, _, err := f.store.CreateAutomationRun(f.ctx, domain.AutomationRun{
				ID: firstID, AutomationID: auto.ID, ScheduledFor: auto.NextRunAt,
				Status: domain.AutomationRunPending, CreatedAt: *f.now, UpdatedAt: *f.now,
			}); err != nil {
				t.Fatal(err)
			}
			if _, ok, err := f.store.ClaimNextAutomationRun(f.ctx, *f.now, f.now.Add(time.Minute)); err != nil || !ok {
				t.Fatalf("claim ok=%v err=%v", ok, err)
			}
			rec := domain.SessionRecord{ProjectID: "p1", Kind: domain.KindWorker, Mode: domain.SessionModeChat, CreatedAt: *f.now, UpdatedAt: *f.now}
			rec.Metadata.ControllerGeneration = "gen-1"
			rec.Activity.State = tc.activity
			session, err := f.store.CreateSession(f.ctx, rec)
			if err != nil {
				t.Fatal(err)
			}
			if ok, err := f.store.MarkAutomationRunRunning(f.ctx, firstID, session.ID, *f.now); err != nil || !ok {
				t.Fatalf("mark running ok=%v err=%v", ok, err)
			}
			conv, err := f.store.CreateConversation(f.ctx, "conv-1", domain.ConversationScopeSession, "p1", session.ID, *f.now)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.store.AppendUserMessage(f.ctx, conv.ID, session.ID, "gen-1",
				domain.ConversationMessage{ID: "msg-1", Origin: domain.MessageOriginHuman, Text: "Review"},
				"turn-1", *f.now); err != nil {
				t.Fatal(err)
			}
			if err := f.store.SettleTurnByID(f.ctx, "turn-1", domain.TurnStateFailed, tc.turnError, *f.now); err != nil {
				t.Fatal(err)
			}
			if tc.resumePending {
				f.spawner.resumePending = map[domain.SessionID]bool{session.ID: true}
			}

			next, err := f.svc.RunNow(f.ctx, auto.ID)
			if tc.wantQueued {
				if err != nil || next.ID == firstID || !next.Manual || next.Status != domain.AutomationRunPending {
					t.Fatalf("RunNow = %+v, %v, want new pending manual run", next, err)
				}
				got, _, err := f.store.GetAutomationRun(f.ctx, firstID)
				if err != nil || got.Status != domain.AutomationRunFailed || got.ErrorMessage != tc.wantMsg {
					t.Fatalf("first run = %+v err=%v, want failed with %q", got, err, tc.wantMsg)
				}
				after, err := f.svc.Get(f.ctx, auto.ID)
				if err != nil || !after.NextRunAt.Equal(auto.NextRunAt) || !after.Enabled {
					t.Fatalf("schedule changed: %+v err=%v", after, err)
				}
			} else if apiErrorCode(err) != "AUTOMATION_RUN_IN_PROGRESS" {
				t.Fatalf("RunNow = %v, want AUTOMATION_RUN_IN_PROGRESS", err)
			}
		})
	}
}

type stateConfigSpawner struct {
	*configSpawner
	sends  int
	sendFn func(ctx context.Context, id domain.SessionID, clientMessageID string) (string, ports.MessageDeliveryState, error)
}

func (s *stateConfigSpawner) SendAutomationPromptState(ctx context.Context, id domain.SessionID, _, clientMessageID, _, _ string) (string, ports.MessageDeliveryState, error) {
	s.sends++
	if s.sendFn != nil {
		return s.sendFn(ctx, id, clientMessageID)
	}
	return "", "", nil
}

type failingTurnLookupStore struct {
	*sqlite.Store
	err error
}

func (s *failingTurnLookupStore) TurnByID(context.Context, string) (domain.ConversationTurn, error) {
	return domain.ConversationTurn{}, s.err
}

func TestContinuedRunFailsInsteadOfQueuingBehindHeldSession(t *testing.T) {
	for _, tc := range []struct {
		name           string
		preHold        bool
		raceHold       bool
		replayedCancel bool
		lookupErr      error
		sendErr        error
		wantSends      int
		wantStatus     domain.AutomationRunStatus
		wantMsg        string
	}{
		{name: "pre-send hold fails without sending or spawning", preHold: true, wantSends: 0, wantStatus: domain.AutomationRunFailed, wantMsg: heldContinuedQueueMessage},
		{name: "post-send queued behind hold cancels turn and fails", raceHold: true, wantSends: 1, wantStatus: domain.AutomationRunFailed, wantMsg: heldContinuedQueueMessage},
		{name: "cancelled replay fails instead of marking running", replayedCancel: true, wantSends: 1, wantStatus: domain.AutomationRunFailed, wantMsg: heldContinuedQueueMessage},
		{name: "replay lookup error releases claim", lookupErr: errors.New("turn read failed"), wantSends: 1, wantStatus: domain.AutomationRunPending, wantMsg: "turn read failed"},
		{name: "ambiguous send error fails without spawning", sendErr: errors.New("connection reset"), wantSends: 1, wantStatus: domain.AutomationRunFailed, wantMsg: "connection reset"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRunNowFixture(t)
			enabled := true
			cont := true
			auto, err := f.svc.Create(f.ctx, CreateInput{
				ProjectID: "p1", DisplayName: "Triage", Prompt: "Review", Kind: domain.KindWorker,
				RRule: "FREQ=HOURLY;BYMINUTE=30;BYSECOND=0", Timezone: "UTC", Enabled: &enabled,
				ContinueSession: &cont,
			})
			if err != nil {
				t.Fatal(err)
			}
			firstID := domain.AutomationRunID("run-1")
			if _, _, err := f.store.CreateAutomationRun(f.ctx, domain.AutomationRun{
				ID: firstID, AutomationID: auto.ID, ScheduledFor: *f.now,
				Status: domain.AutomationRunPending, CreatedAt: *f.now, UpdatedAt: *f.now,
			}); err != nil {
				t.Fatal(err)
			}
			if _, ok, err := f.store.ClaimNextAutomationRun(f.ctx, *f.now, f.now.Add(time.Minute)); err != nil || !ok {
				t.Fatalf("claim ok=%v err=%v", ok, err)
			}
			rec := domain.SessionRecord{ProjectID: "p1", Kind: domain.KindWorker, Mode: domain.SessionModeChat, CreatedAt: *f.now, UpdatedAt: *f.now}
			rec.Metadata.ControllerGeneration = "gen-1"
			rec.Activity.State = domain.ActivityIdle
			session, err := f.store.CreateSession(f.ctx, rec)
			if err != nil {
				t.Fatal(err)
			}
			if ok, err := f.store.MarkAutomationRunRunning(f.ctx, firstID, session.ID, *f.now); err != nil || !ok {
				t.Fatalf("mark running ok=%v err=%v", ok, err)
			}
			if ok, err := f.store.FailAutomationRun(f.ctx, firstID, "You've hit your usage limit.", *f.now); err != nil || !ok {
				t.Fatalf("fail first ok=%v err=%v", ok, err)
			}
			conv, err := f.store.CreateConversation(f.ctx, "conv-1", domain.ConversationScopeSession, "p1", session.ID, *f.now)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.store.AppendUserMessage(f.ctx, conv.ID, session.ID, "gen-1",
				domain.ConversationMessage{ID: "msg-1", Origin: domain.MessageOriginHuman, Text: "Review"},
				"turn-1", *f.now); err != nil {
				t.Fatal(err)
			}
			if tc.preHold {
				if err := f.store.SettleTurnByID(f.ctx, "turn-1", domain.TurnStateFailed, "You've hit your usage limit.", *f.now); err != nil {
					t.Fatal(err)
				}
			} else if err := f.store.SettleTurnByID(f.ctx, "turn-1", domain.TurnStateCompleted, "", *f.now); err != nil {
				t.Fatal(err)
			}

			spawner := &stateConfigSpawner{configSpawner: f.spawner}
			if tc.raceHold {
				spawner.sendFn = func(ctx context.Context, _ domain.SessionID, clientMessageID string) (string, ports.MessageDeliveryState, error) {
					if _, err := f.store.AppendUserMessage(ctx, conv.ID, session.ID, "gen-1",
						domain.ConversationMessage{ID: "msg-fail", Origin: domain.MessageOriginHuman, Text: "Fail"},
						"turn-fail", f.now.Add(time.Second)); err != nil {
						return "", "", err
					}
					if err := f.store.SettleTurnByID(ctx, "turn-fail", domain.TurnStateFailed, "You've hit your usage limit.", f.now.Add(time.Second)); err != nil {
						return "", "", err
					}
					if _, err := f.store.AppendUserMessage(ctx, conv.ID, session.ID, "gen-1",
						domain.ConversationMessage{ID: "msg-2", Origin: domain.MessageOriginAutomation, Text: "Review", ClientMessageID: clientMessageID},
						"turn-2", f.now.Add(2*time.Second)); err != nil {
						return "", "", err
					}
					return "turn-2", ports.MessageDeliveryQueued, nil
				}
			} else if tc.replayedCancel {
				spawner.sendFn = func(ctx context.Context, _ domain.SessionID, clientMessageID string) (string, ports.MessageDeliveryState, error) {
					if _, err := f.store.AppendUserMessage(ctx, conv.ID, session.ID, "gen-1",
						domain.ConversationMessage{ID: "msg-2", Origin: domain.MessageOriginAutomation, Text: "Review", ClientMessageID: clientMessageID},
						"turn-2", f.now.Add(time.Second)); err != nil {
						return "", "", err
					}
					if err := f.store.CancelQueuedTurnByID(ctx, conv.ID, "turn-2", f.now.Add(2*time.Second)); err != nil {
						return "", "", err
					}
					return "turn-2", ports.MessageDeliveryAccepted, nil
				}
			} else if tc.lookupErr != nil {
				spawner.sendFn = func(context.Context, domain.SessionID, string) (string, ports.MessageDeliveryState, error) {
					return "turn-missing", ports.MessageDeliveryAccepted, nil
				}
			} else if tc.sendErr != nil {
				spawner.sendFn = func(context.Context, domain.SessionID, string) (string, ports.MessageDeliveryState, error) {
					return "", "", tc.sendErr
				}
			}
			var runStore Store = f.store
			if tc.lookupErr != nil {
				runStore = &failingTurnLookupStore{Store: f.store, err: tc.lookupErr}
			}
			f.svc = New(Deps{Store: runStore, Spawner: spawner, Clock: func() time.Time { return *f.now }, NewID: func() string { return "next" }})
			second, err := f.svc.RunNow(f.ctx, auto.ID)
			if err != nil {
				t.Fatalf("RunNow: %v", err)
			}
			_ = f.svc.Tick(f.ctx, *f.now)
			if spawner.sends != tc.wantSends {
				t.Fatalf("sends = %d, want %d", spawner.sends, tc.wantSends)
			}
			if len(f.spawner.calls) != 0 {
				t.Fatalf("unexpected fresh spawn: %+v", f.spawner.calls)
			}
			got, _, err := f.store.GetAutomationRun(f.ctx, second.ID)
			if err != nil || got.Status != tc.wantStatus || got.ErrorMessage != tc.wantMsg {
				t.Fatalf("second run = %+v err=%v, want %s %q", got, err, tc.wantStatus, tc.wantMsg)
			}
			if tc.raceHold {
				turn, err := f.store.TurnByID(f.ctx, "turn-2")
				if err != nil || turn.State != domain.TurnStateCancelled {
					t.Fatalf("turn-2 = %+v err=%v, want cancelled", turn, err)
				}
			}
		})
	}
}
