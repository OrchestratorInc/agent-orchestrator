package automation

import (
	"context"
	"errors"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

type schedulerMemoryStore struct {
	*fakeStore
	runs     map[domain.AutomationRunID]domain.AutomationRun
	sessions map[domain.SessionID]domain.SessionRecord
	ready    bool
	readyErr error
}

func newSchedulerStore() *schedulerMemoryStore {
	return &schedulerMemoryStore{fakeStore: newFakeStore(), runs: map[domain.AutomationRunID]domain.AutomationRun{}, sessions: map[domain.SessionID]domain.SessionRecord{}}
}

func (f *schedulerMemoryStore) ListDueAutomations(_ context.Context, now time.Time, _ int64) ([]domain.Automation, error) {
	var out []domain.Automation
	for _, rec := range f.automations {
		if rec.Enabled && !rec.NextRunAt.After(now) {
			out = append(out, rec)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].NextRunAt.Before(out[j].NextRunAt) })
	return out, nil
}

func (f *schedulerMemoryStore) MaterializeAutomationRuns(_ context.Context, id domain.AutomationID, expected time.Time, runs []domain.AutomationRun, last, next, updated time.Time) (bool, error) {
	rec := f.automations[id]
	if !rec.Enabled || !rec.NextRunAt.Equal(expected) {
		return false, nil
	}
	for _, run := range runs {
		f.runs[run.ID] = run
	}
	rec.LastRunAt, rec.NextRunAt, rec.UpdatedAt = &last, next, updated
	f.automations[id] = rec
	return true, nil
}

func (f *schedulerMemoryStore) AutomationSessionReadyToComplete(context.Context, domain.SessionID, time.Time) (bool, error) {
	return f.ready, f.readyErr
}

func (f *schedulerMemoryStore) ClaimNextAutomationRun(_ context.Context, now, lease time.Time) (domain.AutomationRun, bool, error) {
	for id, run := range f.runs {
		if run.Status != domain.AutomationRunPending || run.ScheduledFor.After(now) {
			continue
		}
		for _, newer := range f.runs {
			if newer.AutomationID == run.AutomationID && newer.ScheduledFor.After(run.ScheduledFor) && !newer.ScheduledFor.After(now) {
				run.Status, run.ErrorMessage, run.FinishedAt = domain.AutomationRunFailed, "Superseded by a newer scheduled occurrence", &now
				f.runs[id] = run
				break
			}
		}
	}
	active := map[domain.AutomationID]bool{}
	for _, run := range f.runs {
		if run.Status == domain.AutomationRunSpawning || (run.Status == domain.AutomationRunRunning && f.automations[run.AutomationID].Trigger != domain.AutomationTriggerCall) {
			active[run.AutomationID] = true
		}
	}
	var candidates []domain.AutomationRun
	for _, run := range f.runs {
		if run.Status == domain.AutomationRunPending && f.automations[run.AutomationID].Enabled && !active[run.AutomationID] {
			candidates = append(candidates, run)
		}
	}
	if len(candidates) == 0 {
		return domain.AutomationRun{}, false, nil
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].ScheduledFor.Before(candidates[j].ScheduledFor) })
	run := candidates[0]
	run.Status, run.AttemptCount, run.ClaimedAt, run.LeaseExpiresAt, run.UpdatedAt = domain.AutomationRunSpawning, run.AttemptCount+1, &now, &lease, now
	f.runs[run.ID] = run
	return run, true, nil
}

func (f *schedulerMemoryStore) ListActiveAutomationRuns(context.Context) ([]domain.AutomationRun, error) {
	var out []domain.AutomationRun
	for _, run := range f.runs {
		if run.Status == domain.AutomationRunSpawning || run.Status == domain.AutomationRunRunning {
			out = append(out, run)
		}
	}
	return out, nil
}

func (f *schedulerMemoryStore) GetSessionByAutomationRunID(_ context.Context, id domain.AutomationRunID) (domain.SessionRecord, bool, error) {
	for _, session := range f.sessions {
		if session.AutomationRunID != nil && *session.AutomationRunID == id {
			return session, true, nil
		}
	}
	return domain.SessionRecord{}, false, nil
}

func (f *schedulerMemoryStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok := f.sessions[id]
	return rec, ok, nil
}

func (f *schedulerMemoryStore) MarkAutomationRunRunning(_ context.Context, id domain.AutomationRunID, sessionID domain.SessionID, now time.Time) (bool, error) {
	run := f.runs[id]
	if run.Status != domain.AutomationRunSpawning {
		return false, nil
	}
	run.Status, run.SessionID, run.StartedAt, run.LeaseExpiresAt, run.UpdatedAt = domain.AutomationRunRunning, &sessionID, &now, nil, now
	f.runs[id] = run
	return true, nil
}

func (f *schedulerMemoryStore) RecordAutomationRunOutcome(_ context.Context, id domain.AutomationRunID, failure string, now time.Time) (bool, error) {
	run := f.runs[id]
	if run.Status != domain.AutomationRunRunning {
		return false, nil
	}
	run.ErrorMessage, run.UpdatedAt = failure, now
	f.runs[id] = run
	return true, nil
}

func (f *schedulerMemoryStore) CompleteAutomationRun(_ context.Context, id domain.AutomationRunID, now time.Time) (bool, error) {
	run := f.runs[id]
	if run.Status != domain.AutomationRunRunning {
		return false, nil
	}
	run.Status, run.FinishedAt, run.UpdatedAt = domain.AutomationRunCompleted, &now, now
	f.runs[id] = run
	return true, nil
}

func (f *schedulerMemoryStore) FailAutomationRun(_ context.Context, id domain.AutomationRunID, message string, now time.Time) (bool, error) {
	run := f.runs[id]
	run.Status, run.ErrorMessage, run.FinishedAt, run.UpdatedAt = domain.AutomationRunFailed, message, &now, now
	f.runs[id] = run
	return true, nil
}

func (f *schedulerMemoryStore) ReleaseAutomationRun(_ context.Context, id domain.AutomationRunID, message string, now time.Time) (bool, error) {
	run := f.runs[id]
	run.Status, run.ErrorMessage, run.ClaimedAt, run.LeaseExpiresAt, run.UpdatedAt = domain.AutomationRunPending, message, nil, nil, now
	f.runs[id] = run
	return true, nil
}

type recordingSpawner struct {
	store          *schedulerMemoryStore
	calls          []ports.SpawnConfig
	kills          []domain.SessionID
	killErr        error
	killFreed      bool
	spawnErr       error
	leaveSeedOnErr bool
}

func (s *recordingSpawner) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	s.calls = append(s.calls, cfg)
	id := domain.SessionID("scheduled-session-" + string(rune('1'+len(s.calls)-1)))
	if s.spawnErr != nil {
		if s.leaveSeedOnErr {
			s.store.sessions[id] = domain.SessionRecord{ID: id, ProjectID: cfg.ProjectID, AutomationRunID: cfg.AutomationRunID}
		}
		return domain.Session{}, 0, 0, s.spawnErr
	}
	rec := domain.SessionRecord{ID: id, ProjectID: cfg.ProjectID, AutomationRunID: cfg.AutomationRunID}
	s.store.sessions[id] = rec
	return domain.Session{SessionRecord: rec}, 0, 0, nil
}

// RequestKill records a close that leaves cleanup commands in the background.
func (s *recordingSpawner) RequestKill(_ context.Context, id domain.SessionID) (sessionmanager.KillResult, error) {
	s.kills = append(s.kills, id)
	if s.killErr != nil {
		return sessionmanager.KillResult{}, s.killErr
	}
	rec, ok := s.store.sessions[id]
	if ok {
		rec.IsTerminated = true
		s.store.sessions[id] = rec
	}
	return sessionmanager.KillResult{Freed: s.killFreed}, nil
}

// Catch-up dispatches the newest due occurrence without replaying stale work.
func TestTickMaterializesNewestDueOccurrence(t *testing.T) {
	base := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	now := base.Add(5 * time.Hour)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", DisplayName: "Hourly", Prompt: "Review", Model: "gpt-5", Effort: "high", Mode: "agent", Kind: domain.KindWorker, RRuleText: "DTSTART:20260825T090000Z\nRRULE:FREQ=HOURLY", Timezone: "UTC", Enabled: true, NextRunAt: base}
	spawner := &recordingSpawner{store: store}
	sequence := 0
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }, NewID: func() string { sequence++; return string(rune('a' + sequence - 1)) }})

	if err := svc.Tick(context.Background(), now); err != nil {
		t.Fatalf("Tick: %v", err)
	}
	if len(store.runs) != 1 || len(spawner.calls) != 1 {
		t.Fatalf("runs=%d spawns=%d, want 1 and 1", len(store.runs), len(spawner.calls))
	}
	select {
	case <-svc.Kicks():
	default:
		t.Fatal("a launch did not kick the next pass")
	}
	if got := store.automations["automation-1"].NextRunAt; !got.Equal(base.Add(6 * time.Hour)) {
		t.Fatalf("next run = %s, want %s", got, base.Add(6*time.Hour))
	}
	if got := spawner.calls[0].AgentConfig; got.Model != "gpt-5" || got.Effort != "high" || got.Mode != "agent" {
		t.Fatalf("agent config = %#v", got)
	}
	if spawner.calls[0].AutomationRunID == nil || store.runs[*spawner.calls[0].AutomationRunID].ScheduledFor != now {
		t.Fatalf("spawn config = %#v, want newest due occurrence", spawner.calls[0])
	}
}

// Durable session termination, not a runtime probe, releases the non-overlap
// gate and allows the next queued occurrence to start.
func TestTickCompletesTerminatedSessionBeforeNextDispatch(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", Enabled: true, NextRunAt: now.Add(time.Hour)}
	runID, sessionID := domain.AutomationRunID("run-1"), domain.SessionID("session-1")
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now.Add(-time.Hour), SessionID: &sessionID, Status: domain.AutomationRunRunning}
	store.runs["run-2"] = domain.AutomationRun{ID: "run-2", AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending}
	store.sessions[sessionID] = domain.SessionRecord{ID: sessionID, AutomationRunID: &runID, IsTerminated: true}
	spawner := &recordingSpawner{store: store}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Tick(context.Background(), now); err != nil {
		t.Fatal(err)
	}
	if store.runs[runID].Status != domain.AutomationRunCompleted || store.runs["run-2"].Status != domain.AutomationRunRunning || len(spawner.calls) != 1 {
		t.Fatalf("runs=%#v calls=%d", store.runs, len(spawner.calls))
	}
}

// Boot reconciliation adopts a crash-surviving idempotent session instead of
// releasing the occurrence and spawning a duplicate.
func TestReconcileAdoptsSessionForExpiredClaim(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", Enabled: true, NextRunAt: now.Add(time.Hour)}
	runID, sessionID := domain.AutomationRunID("run-1"), domain.SessionID("session-1")
	lease := now.Add(-time.Minute)
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", Status: domain.AutomationRunSpawning, LeaseExpiresAt: &lease}
	store.sessions[sessionID] = domain.SessionRecord{ID: sessionID, AutomationRunID: &runID, AutomationLaunchCompleted: true}
	spawner := &recordingSpawner{store: store}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	if store.runs[runID].Status != domain.AutomationRunRunning || store.runs[runID].SessionID == nil || *store.runs[runID].SessionID != sessionID || len(spawner.calls) != 0 {
		t.Fatalf("run=%#v calls=%d", store.runs[runID], len(spawner.calls))
	}
}

func TestReconcileCompletesTerminatedSessionForExpiredClaim(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	runID, sessionID := domain.AutomationRunID("run-1"), domain.SessionID("session-1")
	lease := now.Add(-time.Minute)
	store.runs[runID] = domain.AutomationRun{ID: runID, Status: domain.AutomationRunSpawning, LeaseExpiresAt: &lease}
	store.sessions[sessionID] = domain.SessionRecord{ID: sessionID, AutomationRunID: &runID, AutomationLaunchCompleted: true, IsTerminated: true}
	svc := New(Deps{Store: store, Clock: func() time.Time { return now }})

	if err := svc.Reconcile(context.Background()); err != nil {
		t.Fatal(err)
	}
	run := store.runs[runID]
	if run.Status != domain.AutomationRunCompleted || run.FinishedAt == nil || !run.FinishedAt.Equal(now) {
		t.Fatalf("run = %#v, want completed at %s", run, now)
	}
}

// A seed row is not a completed launch. Reconciliation must tear it down and
// fail the occurrence instead of adopting it or starting a duplicate runtime.
func TestReconcileRollsBackIncompleteAutomationSession(t *testing.T) {
	now := time.Date(2026, time.August, 25, 9, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	runID, sessionID := domain.AutomationRunID("run-1"), domain.SessionID("session-1")
	lease := now.Add(-time.Second)
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", Status: domain.AutomationRunSpawning, LeaseExpiresAt: &lease}
	store.sessions[sessionID] = domain.SessionRecord{ID: sessionID, AutomationRunID: &runID}
	spawner := &recordingSpawner{store: store}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Reconcile(context.Background()); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	if len(spawner.kills) != 1 || spawner.kills[0] != sessionID {
		t.Fatalf("killed sessions = %v, want [%s]", spawner.kills, sessionID)
	}
	if got := store.runs[runID].Status; got != domain.AutomationRunFailed {
		t.Fatalf("run status = %s, want failed", got)
	}
}

// A restart before the lease expires skips startup reconciliation, so regular
// ticks must release an expired claim that never produced a session instead of
// leaving the run stuck in spawning and blocking every later occurrence.
func TestTickReleasesExpiredSpawningClaimWithoutSession(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	runID := domain.AutomationRunID("run-1")
	lease := now.Add(-time.Minute)
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", Status: domain.AutomationRunSpawning, LeaseExpiresAt: &lease}
	spawner := &recordingSpawner{store: store}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Tick(context.Background(), now); err != nil {
		t.Fatalf("Tick: %v", err)
	}
	run := store.runs[runID]
	if run.Status != domain.AutomationRunPending || run.LeaseExpiresAt != nil || run.ClaimedAt != nil {
		t.Fatalf("run = %#v, want released to pending", run)
	}
	if len(spawner.calls) != 0 {
		t.Fatalf("spawns = %d, want 0", len(spawner.calls))
	}
}

// If workspace provisioning dirties the worktree and rollback preserves the
// automation seed row, requeueing only creates an infinite
// "incomplete prior launch" loop. The scheduler must make that retained-row
// failure terminal for the occurrence.
func TestTickFailsRunWhenSpawnErrorLeavesIncompleteAutomationSession(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", Enabled: true, NextRunAt: now.Add(time.Hour)}
	runID := domain.AutomationRunID("run-1")
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending}
	spawner := &recordingSpawner{
		store:          store,
		spawnErr:       apierr.Conflict("WORKSPACE_PROVISION_FAILED", "postCreate failed", nil),
		leaveSeedOnErr: true,
	}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Tick(context.Background(), now); err == nil {
		t.Fatal("Tick succeeded, want spawn diagnostic")
	}
	run := store.runs[runID]
	if run.Status != domain.AutomationRunFailed || run.ErrorMessage == "" {
		t.Fatalf("run = %#v, want terminal failure with message", run)
	}
	if len(spawner.calls) != 1 {
		t.Fatalf("spawns = %d, want 1", len(spawner.calls))
	}
	if len(spawner.kills) != 1 || spawner.kills[0] != "scheduled-session-1" {
		t.Fatalf("kills = %v, want retained session teardown", spawner.kills)
	}
}

func TestTickFailsRunWhenRetainedSessionKillPreservesWorkspace(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", Enabled: true, NextRunAt: now.Add(time.Hour)}
	runID := domain.AutomationRunID("run-1")
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending}
	spawner := &recordingSpawner{
		store:          store,
		spawnErr:       errors.New("completion marker failed"),
		killFreed:      false,
		leaveSeedOnErr: true,
	}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Tick(context.Background(), now); err == nil {
		t.Fatal("Tick succeeded, want spawn diagnostic")
	}
	run := store.runs[runID]
	if run.Status != domain.AutomationRunFailed || run.FinishedAt == nil {
		t.Fatalf("run = %#v, want failed after successful teardown with preserved workspace", run)
	}
	if len(spawner.kills) != 1 || spawner.kills[0] != "scheduled-session-1" {
		t.Fatalf("kills = %v, want retained session teardown", spawner.kills)
	}
}

func TestTickLeavesRunRecoverableWhenRetainedSessionKillFails(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", Enabled: true, NextRunAt: now.Add(time.Hour)}
	runID := domain.AutomationRunID("run-1")
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending}
	spawner := &recordingSpawner{
		store:          store,
		spawnErr:       errors.New("completion marker failed"),
		killErr:        errors.New("kill unavailable"),
		leaveSeedOnErr: true,
	}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Tick(context.Background(), now); err == nil {
		t.Fatal("Tick succeeded, want joined spawn/kill diagnostic")
	}
	run := store.runs[runID]
	if run.Status != domain.AutomationRunSpawning || run.FinishedAt != nil {
		t.Fatalf("run = %#v, want still spawning for lease recovery", run)
	}
	if len(spawner.kills) != 1 || spawner.kills[0] != "scheduled-session-1" {
		t.Fatalf("kills = %v, want attempted teardown", spawner.kills)
	}
}

func TestTickFailsTerminatedRetainedSeedWithoutKilling(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", Enabled: true, NextRunAt: now.Add(time.Hour)}
	runID := domain.AutomationRunID("run-1")
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending}
	sessionID := domain.SessionID("scheduled-session-1")
	store.sessions[sessionID] = domain.SessionRecord{ID: sessionID, ProjectID: "scheduled", AutomationRunID: &runID, IsTerminated: true}
	spawner := &recordingSpawner{store: store, spawnErr: errors.New("incomplete prior launch")}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Tick(context.Background(), now); err == nil {
		t.Fatal("Tick succeeded, want spawn diagnostic")
	}
	run := store.runs[runID]
	if run.Status != domain.AutomationRunFailed {
		t.Fatalf("run status = %s, want failed", run.Status)
	}
	if len(spawner.kills) != 0 {
		t.Fatalf("kills = %v, want no teardown for terminated seed", spawner.kills)
	}
}

// A finished but live worker must release its slot, including during startup.
// Closing the controller must succeed before another occurrence is dispatched.
func TestFinishedScheduledWorkerReleasesNextRun(t *testing.T) {
	for _, tc := range []struct {
		name              string
		ready             bool
		activity          domain.ActivityState
		kind              domain.SessionKind
		closeErr, readErr error
		reconcile         bool
		wantComplete      bool
	}{
		{name: "finished worker", ready: true, activity: domain.ActivityIdle, kind: domain.KindWorker, wantComplete: true},
		{name: "restart", ready: true, activity: domain.ActivityIdle, kind: domain.KindWorker, reconcile: true, wantComplete: true},
		{name: "idle without completion", activity: domain.ActivityIdle, kind: domain.KindWorker},
		{name: "working", ready: true, activity: domain.ActivityActive, kind: domain.KindWorker},
		{name: "approval", ready: true, activity: domain.ActivityBlocked, kind: domain.KindWorker},
		{name: "input", ready: true, activity: domain.ActivityWaitingInput, kind: domain.KindWorker},
		{name: "orchestrator", ready: true, activity: domain.ActivityIdle, kind: domain.KindOrchestrator},
		{name: "close failed", ready: true, activity: domain.ActivityIdle, kind: domain.KindWorker, closeErr: errors.New("close failed")},
		{name: "read failed", activity: domain.ActivityIdle, kind: domain.KindWorker, readErr: errors.New("unavailable")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Date(2026, 10, 27, 3, 30, 0, 0, time.UTC)
			store := newSchedulerStore()
			store.ready, store.readyErr = tc.ready, tc.readErr
			store.automations["a"] = domain.Automation{ID: "a", Enabled: true, NextRunAt: now.Add(24 * time.Hour)}
			runID, sid := domain.AutomationRunID("first"), domain.SessionID("worker")
			store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "a", Status: domain.AutomationRunRunning, SessionID: &sid, ScheduledFor: now.Add(-5 * 24 * time.Hour)}
			store.sessions[sid] = domain.SessionRecord{ID: sid, Kind: tc.kind, Activity: domain.Activity{State: tc.activity}, AutomationRunID: &runID}
			for i := 1; i <= 5; i++ {
				id := domain.AutomationRunID(string(rune('a' + i)))
				store.runs[id] = domain.AutomationRun{ID: id, AutomationID: "a", Status: domain.AutomationRunPending, ScheduledFor: now.Add(time.Duration(i-5) * 24 * time.Hour)}
			}
			spawner := &recordingSpawner{store: store, killErr: tc.closeErr}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})
			var err error
			if tc.reconcile {
				err = svc.Reconcile(context.Background())
			} else {
				err = svc.Tick(context.Background(), now)
			}
			if (err != nil) != (tc.closeErr != nil || tc.readErr != nil) {
				t.Fatalf("error=%v", err)
			}
			if (store.runs[runID].Status == domain.AutomationRunCompleted) != tc.wantComplete {
				t.Fatalf("first run=%+v", store.runs[runID])
			}
			if tc.reconcile {
				if err := svc.Tick(context.Background(), now); err != nil {
					t.Fatal(err)
				}
			}
			wantSpawns := 0
			if tc.wantComplete {
				wantSpawns = 1
			}
			if len(spawner.calls) != wantSpawns {
				t.Fatalf("spawns=%d want=%d", len(spawner.calls), wantSpawns)
			}
			if tc.wantComplete {
				if !store.sessions[sid].IsTerminated || len(spawner.kills) != 1 {
					t.Fatal("session not closed before releasing run")
				}
				if got := store.runs[*spawner.calls[0].AutomationRunID].ScheduledFor; !got.Equal(now) {
					t.Fatalf("dispatched stale occurrence: %s", got)
				}
			}
			for _, run := range store.runs {
				if run.ID != runID && run.ScheduledFor.Before(now) && (run.Status != domain.AutomationRunFailed || run.ErrorMessage == "" || run.AttemptCount != 0) {
					t.Fatalf("stale run=%+v", run)
				}
			}
		})
	}
}

// A run without completion evidence stops blocking once a newer occurrence is
// due, unless its agent is still working or waiting on the user. A worker's
// session is left open. An orchestrator is closed only then, even after a
// successful turn, because an idle one may still be waiting on its workers.
func TestUnfinishedRunReleasesAtNextOccurrence(t *testing.T) {
	for _, tc := range []struct {
		name        string
		kind        domain.SessionKind
		activity    domain.ActivityState
		ready       bool
		newerDue    bool
		closeErr    error
		wantRelease domain.AutomationRunStatus
	}{
		{name: "idle", kind: domain.KindWorker, activity: domain.ActivityIdle, newerDue: true, wantRelease: domain.AutomationRunFailed},
		{name: "agent exited", kind: domain.KindWorker, activity: domain.ActivityExited, newerDue: true, wantRelease: domain.AutomationRunFailed},
		{name: "orchestrator finished", kind: domain.KindOrchestrator, activity: domain.ActivityIdle, ready: true, newerDue: true, wantRelease: domain.AutomationRunCompleted},
		{name: "orchestrator unfinished", kind: domain.KindOrchestrator, activity: domain.ActivityIdle, newerDue: true, wantRelease: domain.AutomationRunFailed},
		{name: "orchestrator before next occurrence", kind: domain.KindOrchestrator, activity: domain.ActivityIdle, ready: true},
		{name: "orchestrator close failed", kind: domain.KindOrchestrator, activity: domain.ActivityIdle, ready: true, newerDue: true, closeErr: errors.New("close failed")},
		{name: "no newer occurrence", kind: domain.KindWorker, activity: domain.ActivityIdle},
		{name: "working", kind: domain.KindWorker, activity: domain.ActivityActive, newerDue: true},
		{name: "waiting input", kind: domain.KindWorker, activity: domain.ActivityWaitingInput, newerDue: true},
		{name: "approval", kind: domain.KindWorker, activity: domain.ActivityBlocked, newerDue: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Date(2026, 11, 8, 3, 30, 0, 0, time.UTC)
			yesterday := now.Add(-24 * time.Hour)
			last := yesterday
			store := newSchedulerStore()
			store.ready = tc.ready
			runID, sid := domain.AutomationRunID("yesterday"), domain.SessionID("worker")
			store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "a", Status: domain.AutomationRunRunning, SessionID: &sid, ScheduledFor: yesterday}
			if tc.newerDue {
				last = now
				store.runs["today"] = domain.AutomationRun{ID: "today", AutomationID: "a", Status: domain.AutomationRunPending, ScheduledFor: now}
			}
			store.automations["a"] = domain.Automation{ID: "a", Enabled: true, LastRunAt: &last, NextRunAt: now.Add(24 * time.Hour)}
			store.sessions[sid] = domain.SessionRecord{ID: sid, Kind: tc.kind, Activity: domain.Activity{State: tc.activity}, AutomationRunID: &runID}
			spawner := &recordingSpawner{store: store, killErr: tc.closeErr}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})
			if err := svc.Tick(context.Background(), now); (err != nil) != (tc.closeErr != nil) {
				t.Fatalf("error=%v", err)
			}
			got := store.runs[runID]
			if tc.wantRelease == "" {
				if got.Status != domain.AutomationRunRunning || len(spawner.calls) != 0 || store.sessions[sid].IsTerminated {
					t.Fatalf("run=%+v spawns=%d kills=%v, want held with the session open", got, len(spawner.calls), spawner.kills)
				}
				return
			}
			if got.Status != tc.wantRelease || (got.Status == domain.AutomationRunFailed) != (got.ErrorMessage == "Did not finish before the next scheduled run") {
				t.Fatalf("run=%+v, want %s", got, tc.wantRelease)
			}
			if closed := store.sessions[sid].IsTerminated; closed != (tc.kind == domain.KindOrchestrator) {
				t.Fatalf("session closed=%v kills=%v", closed, spawner.kills)
			}
			if len(spawner.calls) != 1 || *spawner.calls[0].AutomationRunID != "today" {
				t.Fatalf("spawns=%+v, want today's run", spawner.calls)
			}
		})
	}
}

// A closed orchestrator is no longer idle, so its readiness is recorded before
// the close. If the session ends but the close reports an error, the next pass
// still fails an unfinished run instead of completing it.
func TestInterruptedOrchestratorCloseKeepsRecordedOutcome(t *testing.T) {
	for _, tc := range []struct {
		name  string
		ready bool
		want  domain.AutomationRunStatus
	}{
		{name: "unfinished", want: domain.AutomationRunFailed},
		{name: "finished", ready: true, want: domain.AutomationRunCompleted},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Date(2026, 11, 8, 3, 30, 0, 0, time.UTC)
			yesterday := now.Add(-24 * time.Hour)
			store := newSchedulerStore()
			store.ready = tc.ready
			runID, sid := domain.AutomationRunID("yesterday"), domain.SessionID("orchestrator")
			store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "a", Status: domain.AutomationRunRunning, SessionID: &sid, ScheduledFor: yesterday}
			store.runs["today"] = domain.AutomationRun{ID: "today", AutomationID: "a", Status: domain.AutomationRunPending, ScheduledFor: now}
			store.automations["a"] = domain.Automation{ID: "a", Enabled: true, LastRunAt: &now, NextRunAt: now.Add(24 * time.Hour)}
			store.sessions[sid] = domain.SessionRecord{ID: sid, Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityIdle}, AutomationRunID: &runID}
			spawner := &recordingSpawner{store: store, killErr: errors.New("cleanup marker write failed")}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err == nil {
				t.Fatal("Tick succeeded, want the close error")
			}
			if got := store.runs[runID]; got.Status != domain.AutomationRunRunning || len(spawner.calls) != 0 {
				t.Fatalf("run=%+v spawns=%d, want held until the session ends", got, len(spawner.calls))
			}
			// The kill ended the session even though it reported an error.
			session := store.sessions[sid]
			session.IsTerminated, session.Activity.State = true, domain.ActivityExited
			store.sessions[sid] = session
			spawner.killErr = nil

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			got := store.runs[runID]
			if got.Status != tc.want || (got.Status == domain.AutomationRunFailed) != (got.ErrorMessage == unfinishedRunMessage) {
				t.Fatalf("run=%+v, want %s", got, tc.want)
			}
			if len(spawner.calls) != 1 || *spawner.calls[0].AutomationRunID != "today" {
				t.Fatalf("spawns=%+v, want today's run", spawner.calls)
			}
		})
	}
}

// pausingSpawner fails like an agent that exits at once until the session
// breaker pauses automatic starts, then refuses like the breaker does.
type pausingSpawner struct {
	recordingSpawner
	limit int
}

func (s *pausingSpawner) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	if len(s.calls) >= s.limit {
		s.spawnErr = apierr.Conflict("AUTO_SPAWN_PAUSED", "Automatic starts for this launch configuration are paused after 3 failed starts: The agent could not be started (RUNTIME_CREATE_FAILED). A probe is allowed after a 30-minute cooldown.", nil)
	}
	return s.recordingSpawner.Spawn(ctx, cfg)
}

// RUNTIME_CREATE_FAILED is internal, so it is released and retried each tick.
// Once the breaker pauses, the run must end failed with the pause reason and
// never be claimed again: before, one occurrence retried every 15s all day.
func TestTickFailsRunOnceAutomaticStartsPause(t *testing.T) {
	now := time.Date(2026, time.November, 27, 4, 0, 0, 0, time.UTC)
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", Enabled: true, NextRunAt: now.Add(24 * time.Hour)}
	runID := domain.AutomationRunID("run-1")
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending}
	spawner := &pausingSpawner{recordingSpawner: recordingSpawner{store: store, spawnErr: apierr.Internal("RUNTIME_CREATE_FAILED", "runtime: agent exited")}, limit: 3}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	for i := 0; i < 3; i++ {
		_ = svc.Tick(context.Background(), now)
		if got := store.runs[runID].Status; got != domain.AutomationRunPending {
			t.Fatalf("after failure %d run = %s, want pending for a retry", i+1, got)
		}
		now = now.Add(15 * time.Second)
	}
	for i := 0; i < 10; i++ {
		_ = svc.Tick(context.Background(), now)
		now = now.Add(15 * time.Second)
	}
	run := store.runs[runID]
	if run.Status != domain.AutomationRunFailed || run.FinishedAt == nil {
		t.Fatalf("run = %#v, want failed", run)
	}
	if run.ErrorMessage == "" || !strings.Contains(run.ErrorMessage, "RUNTIME_CREATE_FAILED") {
		t.Fatalf("run reason = %q, want the pause and its cause", run.ErrorMessage)
	}
	if len(spawner.calls) != 4 {
		t.Fatalf("spawns = %d, want 3 failures and 1 refused start", len(spawner.calls))
	}
}
