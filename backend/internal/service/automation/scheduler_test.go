package automation

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"testing"
	"testing/synctest"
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
	turnOnly []bool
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

func (f *schedulerMemoryStore) AutomationSessionReadyToComplete(_ context.Context, _ domain.SessionID, _ domain.AutomationRunID, turnOnly bool, _ time.Time) (bool, error) {
	f.turnOnly = append(f.turnOnly, turnOnly)
	return f.ready, f.readyErr
}

func (f *schedulerMemoryStore) LatestAutomationRunSessionID(_ context.Context, id domain.AutomationID) (domain.SessionID, bool, error) {
	var latest domain.AutomationRun
	for _, run := range f.runs {
		if run.AutomationID == id && run.SessionID != nil && !run.ScheduledFor.Before(latest.ScheduledFor) {
			latest = run
		}
	}
	if latest.SessionID == nil {
		return "", false, nil
	}
	return *latest.SessionID, true, nil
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
	resumed        []domain.SessionID
	sent           map[domain.SessionID][]string
	clientIDs      []string
	sentOwner      string
	sentName       string
	models         []string
	modelErr       error
	resumeErr      error
	sendErr        error
	killErr        error
	killFreed      bool
	spawnErr       error
	leaveSeedOnErr bool
	onWait         func()
}

func (s *recordingSpawner) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	if s.onWait != nil {
		s.onWait()
		if err := cfg.Admit(ctx); err != nil {
			return domain.Session{}, 0, 0, err
		}
	}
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

// RequestAutomationKill records a close that leaves cleanup commands in the background.
func (s *recordingSpawner) RequestAutomationKill(_ context.Context, id domain.SessionID, _ string) (sessionmanager.KillResult, error) {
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

func (s *recordingSpawner) ResumeAutomationAgent(_ context.Context, id domain.SessionID, _ string) error {
	s.resumed = append(s.resumed, id)
	if s.onWait != nil {
		s.onWait()
	}
	return s.resumeErr
}

func (s *recordingSpawner) SetAutomationModel(_ context.Context, _ domain.SessionID, model, effort, clientMessageID, _ string) error {
	if len(s.clientIDs) > 0 {
		return errors.New("model set after the prompt")
	}
	s.models = append(s.models, model+"/"+effort+"/"+clientMessageID)
	return s.modelErr
}

func (s *recordingSpawner) SendAutomationPrompt(_ context.Context, id domain.SessionID, message, clientMessageID, automationName, ownerID string) error {
	s.sentName = automationName
	s.sentOwner = ownerID
	s.clientIDs = append(s.clientIDs, clientMessageID)
	if s.sendErr != nil {
		return s.sendErr
	}
	if s.sent == nil {
		s.sent = map[domain.SessionID][]string{}
	}
	s.sent[id] = append(s.sent[id], message)
	return nil
}

// Tick runs one pass and waits for the launches it started.
func (s *Service) Tick(ctx context.Context, at time.Time) error {
	wait, err := s.StartTick(ctx, at)
	return errors.Join(err, wait())
}

type hangingSpawner struct {
	*recordingSpawner
	launches int
	checked  chan struct{}
}

func (s *hangingSpawner) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	if cfg.ProjectID != "stuck" {
		return s.recordingSpawner.Spawn(ctx, cfg)
	}
	s.launches++
	<-ctx.Done()
	<-s.checked
	return domain.Session{}, 0, 0, ctx.Err()
}

// A hung launch must not hold back another automation, must never be launched a
// second time while it is still going, and must end when its budget runs out.
func TestHungLaunchLeavesOtherAutomationsRunning(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now().UTC()
		store := newSchedulerStore()
		for _, id := range []domain.AutomationID{"stuck", "healthy"} {
			store.automations[id] = domain.Automation{ID: id, ProjectID: domain.ProjectID(id), Enabled: true, NextRunAt: start.Add(24 * time.Hour)}
		}
		store.runs["stuck-run"] = domain.AutomationRun{ID: "stuck-run", AutomationID: "stuck", ScheduledFor: start, Status: domain.AutomationRunPending}
		spawner := &hangingSpawner{recordingSpawner: &recordingSpawner{store: store}, checked: make(chan struct{})}
		svc := New(Deps{Store: store, Spawner: spawner})

		waitStuck, err := svc.StartTick(t.Context(), start)
		if err != nil {
			t.Fatal(err)
		}
		synctest.Wait()

		store.runs["healthy-run"] = domain.AutomationRun{ID: "healthy-run", AutomationID: "healthy", ScheduledFor: start, Status: domain.AutomationRunPending}
		if err := svc.Tick(t.Context(), start.Add(spawnLease+time.Second)); err != nil {
			t.Fatal(err)
		}
		if got := store.runs["healthy-run"].Status; got != domain.AutomationRunRunning {
			t.Fatalf("healthy run = %s, want running beside the hung launch", got)
		}
		if got := store.runs["stuck-run"].Status; got != domain.AutomationRunSpawning || spawner.launches != 1 {
			t.Fatalf("stuck run = %s after %d launches, want one launch still spawning past its lease", got, spawner.launches)
		}

		close(spawner.checked)
		if err := waitStuck(); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("hung launch error = %v, want its budget to run out", err)
		}
		if got := time.Since(start); got != launchBudget {
			t.Fatalf("hung launch ended after %s, want %s", got, launchBudget)
		}
		if got := store.runs["stuck-run"].Status; got != domain.AutomationRunFailed {
			t.Fatalf("stuck run = %s, want failed", got)
		}
	})
}

type pauseAfterClaimStore struct{ *schedulerMemoryStore }

func (f pauseAfterClaimStore) ClaimNextAutomationRun(ctx context.Context, now, lease time.Time) (domain.AutomationRun, bool, error) {
	run, ok, err := f.schedulerMemoryStore.ClaimNextAutomationRun(ctx, now, lease)
	if ok {
		definition := f.automations[run.AutomationID]
		definition.Enabled = false
		f.automations[run.AutomationID] = definition
	}
	return run, ok, err
}

// A pause that lands after the claim still stops a scheduled run, on both the
// new-session and the continue path, but not a Run now.
func TestPauseAfterClaimStopsScheduledLaunch(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name            string
		manual, resumes bool
		want            domain.AutomationRunStatus
	}{
		{name: "new session", want: domain.AutomationRunPending},
		{name: "continued session", resumes: true, want: domain.AutomationRunPending},
		{name: "run now", manual: true, want: domain.AutomationRunRunning},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := continuedRunStore(now, domain.SessionRecord{ID: "session-1", Kind: domain.KindWorker, Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Activity: domain.Activity{State: domain.ActivityIdle}})
			definition := store.automations["automation-1"]
			definition.ContinueSession = tc.resumes
			store.automations["automation-1"] = definition
			run := store.runs["run-2"]
			run.Manual = tc.manual
			store.runs["run-2"] = run
			spawner := &recordingSpawner{store: store}
			svc := New(Deps{Store: pauseAfterClaimStore{store}, Spawner: spawner})

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			if got := store.runs["run-2"].Status; got != tc.want {
				t.Fatalf("run = %s, want %s", got, tc.want)
			}
			if launched := len(spawner.calls)+len(spawner.sent) > 0; launched != tc.manual {
				t.Fatalf("launched = %v, want %v", launched, tc.manual)
			}
		})
	}
}

// A pause that lands while a launch resumes its chat or waits for the project
// still stops a scheduled run, but not a Run now.
func TestPauseDuringLaunchWaitStopsScheduledRun(t *testing.T) {
	now := time.Date(2026, time.August, 25, 12, 0, 0, 0, time.UTC)
	for _, resumes := range []bool{false, true} {
		for _, manual := range []bool{false, true} {
			t.Run(fmt.Sprintf("resumes=%v/manual=%v", resumes, manual), func(t *testing.T) {
				store := continuedRunStore(now, domain.SessionRecord{ID: "session-1", Kind: domain.KindWorker, Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Activity: domain.Activity{State: domain.ActivityExited}})
				definition := store.automations["automation-1"]
				definition.ContinueSession = resumes
				store.automations["automation-1"] = definition
				run := store.runs["run-2"]
				run.Manual = manual
				store.runs["run-2"] = run
				spawner := &recordingSpawner{store: store, onWait: func() {
					definition.Enabled = false
					store.automations["automation-1"] = definition
				}}
				svc := New(Deps{Store: store, Spawner: spawner})

				if err := svc.Tick(context.Background(), now); err != nil {
					t.Fatal(err)
				}
				want := domain.AutomationRunPending
				if manual {
					want = domain.AutomationRunRunning
				}
				if got := store.runs["run-2"].Status; got != want {
					t.Fatalf("run = %s, want %s", got, want)
				}
				if launched := len(spawner.calls)+len(spawner.sent) > 0; launched != manual {
					t.Fatalf("launched = %v, want %v", launched, manual)
				}
			})
		}
	}
}

// With every slot taken, a paused run must return to pending on its own, or
// Run now keeps reporting a run in progress.
func TestPausedRunLeavesTheWaitForALaunchSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		now := time.Now().UTC()
		store := newSchedulerStore()
		store.automations["a"] = domain.Automation{ID: "a", ProjectID: "p", Enabled: true, NextRunAt: now.Add(24 * time.Hour)}
		store.runs["r"] = domain.AutomationRun{ID: "r", AutomationID: "a", ScheduledFor: now, Status: domain.AutomationRunPending}
		spawner := &recordingSpawner{store: store}
		svc := New(Deps{Store: pauseAfterClaimStore{store}, Spawner: spawner})
		for range maxConcurrentLaunches {
			svc.launchSlots <- struct{}{}
		}
		if err := svc.Tick(t.Context(), now); err != nil {
			t.Fatal(err)
		}
		if got := store.runs["r"].Status; got != domain.AutomationRunPending || len(spawner.calls) != 0 {
			t.Fatalf("run = %s after %d launches, want pending and none", got, len(spawner.calls))
		}
	})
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

func TestExpiredBotLaunchPreservesReleasedSession(t *testing.T) {
	now := time.Now().UTC()
	store := newSchedulerStore()
	runID := domain.AutomationRunID("run")
	lease := now.Add(-time.Second)
	store.automations["task"] = domain.Automation{ID: "task", OwnerID: "bot"}
	store.runs[runID] = domain.AutomationRun{ID: runID, AutomationID: "task", Status: domain.AutomationRunSpawning, LeaseExpiresAt: &lease}
	store.sessions["session"] = domain.SessionRecord{ID: "session", AutomationRunID: &runID}
	spawner := &recordingSpawner{store: store}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})
	if err := svc.Reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(spawner.kills) != 0 || store.runs[runID].Status != domain.AutomationRunFailed {
		t.Fatalf("kills=%v run=%+v", spawner.kills, store.runs[runID])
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

	if err := svc.Reconcile(t.Context()); err != nil || len(spawner.kills) != 0 {
		t.Fatalf("cleanup without schedule: kills=%v err=%v", spawner.kills, err)
	}
	store.automations["automation-1"] = domain.Automation{ID: "automation-1"}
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

func continuedRunStore(now time.Time, session domain.SessionRecord) *schedulerMemoryStore {
	store := newSchedulerStore()
	store.automations["automation-1"] = domain.Automation{ID: "automation-1", ProjectID: "scheduled", DisplayName: "Nightly triage", Prompt: "What changed since last time?", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Enabled: true, NextRunAt: now.Add(time.Hour), ContinueSession: true}
	store.runs["run-1"] = domain.AutomationRun{ID: "run-1", AutomationID: "automation-1", ScheduledFor: now.Add(-time.Hour), SessionID: &session.ID, Status: domain.AutomationRunCompleted}
	store.runs["run-2"] = domain.AutomationRun{ID: "run-2", AutomationID: "automation-1", ScheduledFor: now, Status: domain.AutomationRunPending}
	store.sessions[session.ID] = session
	return store
}

func TestAutomationSessionOwnership(t *testing.T) {
	now := time.Now().UTC()
	for _, tc := range []struct {
		name, schedule, session string
		continueSession         bool
	}{
		{"regular schedule with claimed session", "", "a", true},
		{"same bot", "a", "a", true},
		{"different bot", "b", "a", false},
		{"released session", "b", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			previous := domain.SessionRecord{ID: "s", Mode: domain.SessionModeChat, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, OwnerID: tc.session, Activity: domain.Activity{State: domain.ActivityIdle}}
			store := continuedRunStore(now, previous)
			task := store.automations["automation-1"]
			task.OwnerID, task.OwnerName = tc.schedule, strings.ToUpper(tc.schedule)
			store.automations[task.ID] = task
			spawner := &recordingSpawner{store: store}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})
			if err := svc.Tick(t.Context(), now); err != nil {
				t.Fatal(err)
			}
			if tc.continueSession {
				if spawner.sentOwner != tc.schedule || spawner.sentName != "Nightly triage" || len(spawner.calls) != 0 || len(spawner.sent[previous.ID]) != 1 {
					t.Fatal("did not continue the previous session")
				}
			} else if len(spawner.calls) != 1 || spawner.calls[0].AutomationOwnerID != task.OwnerID || spawner.calls[0].AutomationOwnerName != task.OwnerName || len(spawner.sent) != 0 {
				t.Fatal("did not start a new session owned by the schedule bot")
			}
		})
	}
}

func TestContinueSessionSendsPromptToPreviousRunSession(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		state  domain.ActivityState
		resume bool
	}{
		{name: "idle", state: domain.ActivityIdle},
		{name: "stopped agent is resumed first", state: domain.ActivityExited, resume: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			session := domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, Activity: domain.Activity{State: tc.state}}
			store := continuedRunStore(now, session)
			spawner := &recordingSpawner{store: store}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			run := store.runs["run-2"]
			if len(spawner.calls) != 0 || run.Status != domain.AutomationRunRunning || run.SessionID == nil || *run.SessionID != session.ID {
				t.Fatalf("spawns=%d run=%#v", len(spawner.calls), run)
			}
			if got := spawner.sent[session.ID]; len(got) != 1 || got[0] != "What changed since last time?" || spawner.clientIDs[0] != "run-2" {
				t.Fatalf("sent = %v clientIDs = %v", got, spawner.clientIDs)
			}
			if resumed := len(spawner.resumed) == 1; resumed != tc.resume {
				t.Fatalf("resumed = %v, want %v", spawner.resumed, tc.resume)
			}
		})
	}
}

// An edited model reaches the next continued run before its prompt, and a chat
// that cannot take it leaves the run to a fresh session on that model.
func TestContinueSessionAppliesTheSavedModel(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name         string
		modelErr     error
		sent, spawns int
	}{
		{name: "chat takes the model", sent: 1},
		{name: "chat refuses the model", modelErr: errors.New("model unavailable"), spawns: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := continuedRunStore(now, domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityIdle}})
			a := store.automations["automation-1"]
			a.Model, a.Effort = "opus", "high"
			store.automations["automation-1"] = a
			spawner := &recordingSpawner{store: store, modelErr: tc.modelErr}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			if len(spawner.models) != 1 || spawner.models[0] != "opus/high/run-2" {
				t.Fatalf("models = %v, want opus/high/run-2 once", spawner.models)
			}
			if len(spawner.sent["session-1"]) != tc.sent || len(spawner.calls) != tc.spawns {
				t.Fatalf("sent=%v spawns=%d", spawner.sent, len(spawner.calls))
			}
			if tc.spawns == 1 && spawner.calls[0].AgentConfig.Model != "opus" {
				t.Fatalf("fresh session model = %q, want opus", spawner.calls[0].AgentConfig.Model)
			}
		})
	}
}

func TestContinueSessionStartsNewSessionWhenPreviousCannotTakeIt(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	chat := domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityIdle}}
	for _, tc := range []struct {
		name string
		edit func(*schedulerMemoryStore)
	}{
		{name: "ended", edit: func(s *schedulerMemoryStore) {
			rec := s.sessions["session-1"]
			rec.IsTerminated = true
			s.sessions["session-1"] = rec
		}},
		{name: "deleted", edit: func(s *schedulerMemoryStore) { delete(s.sessions, "session-1") }},
		{name: "terminal session", edit: func(s *schedulerMemoryStore) {
			rec := s.sessions["session-1"]
			rec.Mode = domain.SessionModeTUI
			s.sessions["session-1"] = rec
		}},
		{name: "automation agent changed", edit: func(s *schedulerMemoryStore) {
			a := s.automations["automation-1"]
			a.Harness = domain.HarnessCodex
			s.automations["automation-1"] = a
		}},
		{name: "project default agent changed", edit: func(s *schedulerMemoryStore) {
			a := s.automations["automation-1"]
			a.Harness = ""
			s.automations["automation-1"] = a
			p := s.projects["scheduled"]
			p.Config.Worker.Harness = domain.HarnessCodex
			s.projects["scheduled"] = p
		}},
		{name: "starts fresh", edit: func(s *schedulerMemoryStore) {
			a := s.automations["automation-1"]
			a.ContinueSession = false
			s.automations["automation-1"] = a
		}},
		{name: "project default agent unreadable", edit: func(s *schedulerMemoryStore) {
			a := s.automations["automation-1"]
			a.Harness = ""
			s.automations["automation-1"] = a
			delete(s.projects, "scheduled")
		}},
		{name: "automation kind changed", edit: func(s *schedulerMemoryStore) {
			a := s.automations["automation-1"]
			a.Kind = domain.KindOrchestrator
			s.automations["automation-1"] = a
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := continuedRunStore(now, chat)
			tc.edit(store)
			spawner := &recordingSpawner{store: store}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			run := store.runs["run-2"]
			if len(spawner.calls) != 1 || run.Status != domain.AutomationRunRunning || run.SessionID == nil || *run.SessionID == chat.ID || len(spawner.sent) != 0 {
				t.Fatalf("spawns=%d sent=%v run=%#v", len(spawner.calls), spawner.sent, run)
			}
		})
	}
}

func TestReconcileKeepsSessionClaimedByAnotherBot(t *testing.T) {
	now := time.Now().UTC()
	previous := domain.SessionRecord{ID: "s", Kind: domain.KindWorker, Mode: domain.SessionModeChat, OwnerID: "b", Activity: domain.Activity{State: domain.ActivityIdle}}
	store := continuedRunStore(now, previous)
	store.ready = true
	task := store.automations["automation-1"]
	task.OwnerID, task.ContinueSession = "a", false
	store.automations[task.ID] = task
	run := store.runs["run-1"]
	run.Status = domain.AutomationRunRunning
	store.runs[run.ID] = run
	spawner := &recordingSpawner{store: store}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})
	if err := svc.Reconcile(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(store.turnOnly) != 1 || store.turnOnly[0] || len(spawner.kills) != 0 || store.runs[run.ID].Status != domain.AutomationRunCompleted {
		t.Fatalf("kills=%v run=%+v", spawner.kills, store.runs[run.ID])
	}
}

func TestFreshOrchestratorRunClosesTheIdleOrchestratorTheLastRunKept(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name    string
		state   domain.ActivityState
		kills   int
		claimed bool
	}{
		{name: "reclaimed", state: domain.ActivityIdle, claimed: true},
		{name: "idle", state: domain.ActivityIdle, kills: 1},
		{name: "stopped", state: domain.ActivityExited, kills: 1},
		{name: "busy", state: domain.ActivityActive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			kept := domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindOrchestrator, Activity: domain.Activity{State: tc.state}}
			store := continuedRunStore(now, kept)
			a := store.automations["automation-1"]
			a.Kind, a.ContinueSession = domain.KindOrchestrator, false
			if tc.claimed {
				a.OwnerID, a.ContinueSession = "a", true
				kept.OwnerID = "b"
				store.sessions[kept.ID] = kept
			}
			store.automations["automation-1"] = a
			spawner := &recordingSpawner{store: store}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			if len(spawner.kills) != tc.kills || len(spawner.calls) != 1 {
				t.Fatalf("kills=%v spawns=%d", spawner.kills, len(spawner.calls))
			}
		})
	}
}

func TestContinueSessionSendFailureFailsTheRunWithoutASecondSession(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	session := domain.SessionRecord{ID: "session-1", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityIdle}}
	store := continuedRunStore(now, session)
	spawner := &recordingSpawner{store: store, sendErr: errors.New("send turn: provider connection lost")}
	svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

	if err := svc.Tick(context.Background(), now); err == nil {
		t.Fatal("Tick succeeded, want the send error")
	}
	run := store.runs["run-2"]
	if len(spawner.calls) != 0 || run.Status != domain.AutomationRunFailed || run.ErrorMessage != "send turn: provider connection lost" {
		t.Fatalf("spawns=%d run=%#v", len(spawner.calls), run)
	}
}

func TestKeptSessionRunCompletesWhenItsTurnDoesWithoutClosing(t *testing.T) {
	now := time.Date(2026, time.December, 4, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name  string
		mode  domain.SessionMode
		keep  bool
		kills int
	}{
		{name: "chat session stays for the next run", mode: domain.SessionModeChat, keep: true},
		{name: "terminal session closes as a fresh run's does", mode: domain.SessionModeTUI, kills: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			session := domain.SessionRecord{ID: "session-1", Mode: tc.mode, Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityIdle}}
			store := continuedRunStore(now, session)
			delete(store.runs, "run-2")
			run := store.runs["run-1"]
			run.Status = domain.AutomationRunRunning
			store.runs["run-1"] = run
			store.ready = true
			spawner := &recordingSpawner{store: store}
			svc := New(Deps{Store: store, Spawner: spawner, Clock: func() time.Time { return now }})

			if err := svc.Tick(context.Background(), now); err != nil {
				t.Fatal(err)
			}
			if got := store.runs["run-1"].Status; got != domain.AutomationRunCompleted {
				t.Fatalf("run status = %s", got)
			}
			if len(spawner.kills) != tc.kills || len(store.turnOnly) != 1 || store.turnOnly[0] != tc.keep {
				t.Fatalf("kills=%v turnOnly=%v", spawner.kills, store.turnOnly)
			}
		})
	}
}

func (f *schedulerMemoryStore) WaitForAutomationLogin(ctx context.Context, id domain.AutomationRunID, accountID string, now time.Time) error {
	_, err := f.ReleaseAutomationRun(ctx, id, domain.NeedsSignIn, now)
	run := f.runs[id]
	run.LoginAccountID = accountID
	f.runs[id] = run
	return err
}

func TestRunWaitsBeforeResumingOrSending(t *testing.T) {
	now := time.Now().UTC()
	session := domain.SessionRecord{ID: "first", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityExited}}
	store := continuedRunStore(now, session)
	spawner := &recordingSpawner{store: store}
	waiting := true
	svc := New(Deps{Store: store, Spawner: spawner, Login: func(_ context.Context, id domain.SessionID, _ domain.AgentHarness, _ string) (string, bool) {
		if id != session.ID {
			t.Fatalf("checked wrong session %s", id)
		}
		return "saved", waiting
	}})
	if err := svc.Tick(t.Context(), now); err != nil {
		t.Fatal(err)
	}
	if run := store.runs["run-2"]; run.Status != domain.AutomationRunPending || run.LoginAccountID != "saved" || len(spawner.resumed)+len(spawner.calls)+len(spawner.sent) != 0 {
		t.Fatalf("unexpected launch: %+v", run)
	}
	waiting = false
	if err := svc.Tick(t.Context(), now); err != nil {
		t.Fatal(err)
	}
	if len(spawner.sent[session.ID]) != 1 {
		t.Fatalf("sent %v", spawner.sent)
	}
}

func TestManualRunKeepsItsOccurrenceWhenLoginExpiresDuringLaunch(t *testing.T) {
	now := time.Now().UTC()
	store := continuedRunStore(now, domain.SessionRecord{ID: "ended", IsTerminated: true})
	run := store.runs["run-2"]
	run.Manual = true
	store.runs[run.ID] = run
	spawner := &recordingSpawner{store: store, spawnErr: ports.ErrAgentAuthRequired, leaveSeedOnErr: true}
	svc := New(Deps{Store: store, Spawner: spawner, Login: func(context.Context, domain.SessionID, domain.AgentHarness, string) (string, bool) {
		return "saved", false
	}})
	if err := svc.Tick(t.Context(), now); err != nil {
		t.Fatal(err)
	}
	if got := store.runs[run.ID]; got.Status != domain.AutomationRunPending || got.LoginAccountID != "saved" || len(spawner.calls) != 1 || spawner.calls[0].AgentAccountID != "saved" || len(spawner.kills) != 1 {
		t.Fatalf("run %+v cleanup %v", got, spawner.kills)
	}
}

func TestRunWaitsOnFreshLaunchAfterResumeFailure(t *testing.T) {
	now := time.Now().UTC()
	store := continuedRunStore(now, domain.SessionRecord{ID: "previous", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityExited}})
	spawner := &recordingSpawner{store: store, resumeErr: errors.New("unavailable"), spawnErr: ports.ErrAgentAuthRequired}
	svc := New(Deps{Store: store, Spawner: spawner, Login: func(_ context.Context, id domain.SessionID, _ domain.AgentHarness, _ string) (string, bool) {
		if id != "" {
			return "previous", false
		}
		return "fresh", false
	}})
	if err := svc.Tick(t.Context(), now); err != nil {
		t.Fatal(err)
	}
	if run := store.runs["run-2"]; len(spawner.resumed) != 1 || len(spawner.calls) != 1 || spawner.calls[0].AgentAccountID != "fresh" || run.LoginAccountID != "fresh" || run.Status != domain.AutomationRunPending {
		t.Fatalf("launches %v, run %+v", len(spawner.calls), run)
	}
}

func TestRunWaitsForOriginalAccountAfterSessionMoves(t *testing.T) {
	now := time.Now().UTC()
	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		t.Run(string(kind), func(t *testing.T) {
			session := domain.SessionRecord{ID: "previous", Mode: domain.SessionModeChat, Harness: domain.HarnessClaudeCode, Kind: kind, Activity: domain.Activity{State: domain.ActivityIdle}}
			store := continuedRunStore(now, session)
			def := store.automations["automation-1"]
			def.Kind = kind
			store.automations[def.ID] = def
			run := store.runs["run-2"]
			run.LoginAccountID = "original"
			run.Manual = true
			store.runs[run.ID] = run
			spawner := &recordingSpawner{store: store}
			waiting := true
			svc := New(Deps{Store: store, Spawner: spawner, Login: func(_ context.Context, id domain.SessionID, _ domain.AgentHarness, pinned string) (string, bool) {
				if pinned != "original" {
					t.Fatal("missing original account")
				}
				if id != "" {
					return "other", false
				}
				return pinned, waiting
			}})
			if err := svc.Tick(t.Context(), now); err != nil || len(spawner.calls) != 0 || store.runs[run.ID].Status != domain.AutomationRunPending {
				t.Fatal("did not wait", err)
			}
			waiting = false
			if err := svc.Tick(t.Context(), now); err != nil {
				t.Fatal(err)
			}
			if kind == domain.KindOrchestrator {
				held := store.runs[run.ID]
				if held.Status != domain.AutomationRunPending || held.ErrorMessage != errOrchestratorMoved.Error() || held.LoginAccountID != "original" || len(spawner.calls)+len(spawner.kills) != 0 {
					t.Fatalf("moved orchestrator: %+v", held)
				}
				session.IsTerminated = true
				store.sessions[session.ID] = session
				if err := svc.Tick(t.Context(), now.Add(time.Minute)); err != nil {
					t.Fatal(err)
				}
			}
			if len(spawner.calls) != 1 || spawner.calls[0].AgentAccountID != "original" || len(spawner.kills)+len(spawner.resumed)+len(spawner.sent) != 0 {
				t.Fatalf("launches %d, kills %v, resumes %v, sends %v", len(spawner.calls), spawner.kills, spawner.resumed, spawner.sent)
			}
		})
	}
}
