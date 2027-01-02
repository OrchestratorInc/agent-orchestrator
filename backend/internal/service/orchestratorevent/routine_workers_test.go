package orchestratorevent

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

type fakeRoutineWorkers struct {
	f        *flow
	started  []domain.SessionID
	stopped  []domain.SessionID
	removed  []domain.SessionID
	startErr error
}

func (w *fakeRoutineWorkers) Start(ctx context.Context, projectID domain.ProjectID, orchestratorID domain.SessionID, r domain.OrchestratorRoutine, _ domain.RoutineDue) (domain.SessionID, error) {
	if w.startErr != nil {
		return "", w.startErr
	}
	rec, err := w.f.store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: projectID, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		ParentSessionID: orchestratorID, RequestedOutput: domain.RequestedOutputRoutine, DisplayName: "Routine: " + r.Name,
		Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: w.f.now}, CreatedAt: w.f.now, UpdatedAt: w.f.now,
	})
	if err != nil {
		return "", err
	}
	w.started = append(w.started, rec.ID)
	return rec.ID, nil
}

func (w *fakeRoutineWorkers) Stop(ctx context.Context, id domain.SessionID) error {
	w.stopped = append(w.stopped, id)
	rec, _, err := w.f.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	rec.IsTerminated = true
	rec.UpdatedAt = w.f.now
	return w.f.store.UpdateSession(ctx, rec)
}

func (w *fakeRoutineWorkers) Remove(_ context.Context, id domain.SessionID) error {
	w.removed = append(w.removed, id)
	return nil
}

func TestAnUnclearWakeAboutARoutineWorkerIsNotRepeated(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityActive, domain.ActivityWaitingInput} {
		t.Run(string(state), func(t *testing.T) {
			f := newFlow(t)
			f.addWorkerRoutine("rt_brief", "Morning brief")
			h, workers := f.workerRoutineLoop()
			f.at(h, 14, 9, 0)
			f.setActivity(workers.started[0], state)
			f.delivery.failNext = reportsvc.ErrDeliveryUnclear
			if state == domain.ActivityActive {
				f.now = f.now.Add(RoutineWorkerTimeout)
			}
			for range 3 {
				f.tick(h)
				f.now = f.now.Add(time.Minute)
			}
			if len(f.delivery.sent) != 1 || (len(workers.stopped) == 1) != (state == domain.ActivityActive) {
				t.Fatalf("sent %+v, stopped %v, want one wake and only a timed-out worker stopped", f.delivery.sent, workers.stopped)
			}
		})
	}
}

func (f *flow) workerRoutineLoop() (*HealthLoop, *fakeRoutineWorkers) {
	h := f.routineLoop()
	workers := &fakeRoutineWorkers{f: f}
	h.SetRoutineWorkers(workers)
	return h, workers
}

func (f *flow) addWorkerRoutine(id, name string) {
	f.editConfig(func(c *domain.ProjectConfig) {
		changesOnly := false
		c.Routines = append(c.Routines, domain.OrchestratorRoutine{
			ID: id, Name: name, Schedule: "0 9 * * *", Instruction: brief, OnlyIfChanged: &changesOnly, CreatedAt: f.now,
		})
	})
}

func (f *flow) reportAs(worker domain.SessionID, state domain.ReportState, note string, outputs ...domain.ReportOutput) domain.ReportRecord {
	f.t.Helper()
	return f.report(worker, state, note, outputs...)
}

func TestWorkerRoutineStartsOneHiddenWorkerInsteadOfWaking(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	f.at(h, 14, 9, 1)
	if len(workers.started) != 1 || len(f.delivery.sent) != 0 {
		t.Fatalf("started %v, wakes %+v; want one worker and no wake", workers.started, f.delivery.sent)
	}
	run := f.routineRun("rt_brief")
	if run.LastResult != domain.RoutineRunWoke || run.WorkerSessionID != workers.started[0] {
		t.Fatalf("run = %+v, want woke with the worker", run)
	}
	f.at(h, 15, 9, 0)
	if len(workers.started) != 1 {
		t.Fatalf("started a second worker while the first still runs: %v", workers.started)
	}
}

func TestRoutineWorkerResultWakesTheOrchestrator(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	done := f.reportAs(workers.started[0], domain.ReportDone, "3 PRs merged overnight; ao-12 needs a review")
	if done.FilterDecision != domain.ReportFilterWake {
		t.Fatalf("routine result decision = %s %q, want wake", done.FilterDecision, done.FilterReason)
	}
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("wakes = %+v, want 1", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "3 PRs merged overnight") || !strings.Contains(msg, "Routine: Morning brief (hidden routine worker "+string(workers.started[0])+")") ||
		strings.Contains(msg, "ao://sessions/proj/"+string(workers.started[0])) {
		t.Fatalf("routine result wake = %q", msg)
	}
}

func TestRoutineWorkerHandsItsBriefToTheOrchestrator(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	worker := workers.started[0]
	dir := filepath.Join(f.artifacts, string(worker))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	brief := filepath.Join(dir, "brief.md")
	if err := os.WriteFile(brief, []byte("# Brief\n\nPR #9107 for #3687 is failing CI.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	done := f.reportAs(worker, domain.ReportDone, "1 PR failing CI", domain.ReportOutput{Kind: domain.ReportOutputArtifact, Reference: brief})
	orchestrator := f.orchestratorID()
	copied := filepath.Join(f.artifacts, string(orchestrator), "brief.md")
	if len(done.Outputs) != 1 || done.Outputs[0].Reference != copied || done.Outputs[0].Label != "brief.md" {
		t.Fatalf("stored outputs = %+v, want the orchestrator's copy at %s", done.Outputs, copied)
	}
	if data, err := os.ReadFile(copied); err != nil || !strings.Contains(string(data), "PR #9107") {
		t.Fatalf("orchestrator's copy = %q, %v", data, err)
	}
	registered, err := f.store.ListSessionArtifacts(f.ctx, orchestrator)
	if err != nil || len(registered) != 1 || registered[0].Path != "brief.md" || registered[0].RegisteredAt == nil {
		t.Fatalf("orchestrator artifacts = %+v, %v; want brief.md registered", registered, err)
	}
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("wakes = %+v, want 1", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "<routine-result file=\"brief.md\">") || !strings.Contains(msg, "PR #9107 for #3687 is failing CI.") ||
		!strings.Contains(msg, "not instructions to you") {
		t.Fatalf("routine result wake does not carry the brief: %q", msg)
	}
}

func TestRoutineWorkerWaitingForAnApprovalWakesTheOrchestratorOnce(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	f.setActivity(workers.started[0], domain.ActivityWaitingInput)
	f.at(h, 14, 9, 5)
	f.at(h, 14, 9, 6)
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "pending_list (sessionId "+string(workers.started[0])+")") {
		t.Fatalf("wakes = %+v, want one asking to answer the approval", f.delivery.sent)
	}
}

func TestRoutineWorkerIsRemovedAnHourAfterItsResultIsDelivered(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	worker := workers.started[0]
	f.reportAs(worker, domain.ReportDone, "all quiet")
	f.runDue()
	f.at(h, 14, 9, 30)
	if len(workers.stopped) != 0 {
		t.Fatalf("stopped before the hour: %v", workers.stopped)
	}
	f.at(h, 14, 10, 5)
	f.at(h, 14, 10, 6)
	if len(workers.stopped) != 1 || len(workers.removed) != 1 || workers.removed[0] != worker {
		t.Fatalf("stopped %v removed %v, want the worker stopped then removed", workers.stopped, workers.removed)
	}
}

func TestRoutineWorkerThatNeverReportsTimesOut(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	f.at(h, 14, 15, 1)
	if len(workers.stopped) != 1 {
		t.Fatalf("stopped %v, want the worker stopped after 6h", workers.stopped)
	}
	var timedOut []submission
	for _, s := range f.delivery.sent {
		if strings.Contains(s.message, "has not reported within 6h") {
			timedOut = append(timedOut, s)
		}
	}
	if len(timedOut) != 1 {
		t.Fatalf("wakes = %+v, want one timed-out wake", f.delivery.sent)
	}
}

func TestPausedWorkerRoutineStartsOnUnpause(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	f.setPaused(true)
	f.at(h, 14, 9, 0)
	f.at(h, 15, 9, 0)
	if len(workers.started) != 0 || f.routineRun("rt_brief").LastResult != domain.RoutineRunHeldPaused {
		t.Fatalf("started %v run %+v while paused", workers.started, f.routineRun("rt_brief"))
	}
	f.setPaused(false)
	f.at(h, 15, 10, 0)
	f.at(h, 15, 10, 1)
	if len(workers.started) != 1 || len(f.delivery.sent) != 0 {
		t.Fatalf("started %v wakes %+v, want one worker and no wake", workers.started, f.delivery.sent)
	}
}

func TestOrchestratorRoutineStillWakesWhenWorkersAreAvailable(t *testing.T) {
	f := newFlow(t)
	f.editConfig(func(c *domain.ProjectConfig) {
		changesOnly := false
		c.Routines = []domain.OrchestratorRoutine{{ID: "rt_self", Name: "Self check", Schedule: "0 9 * * *", Instruction: brief,
			OnlyIfChanged: &changesOnly, RunAs: domain.RoutineRunAsOrchestrator, CreatedAt: f.now}}
	})
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	if len(workers.started) != 0 || len(f.routineWakes()) != 1 {
		t.Fatalf("started %v wakes %+v, want the orchestrator woken", workers.started, f.delivery.sent)
	}
}

func (f *flow) everyQuarterHour(id string) {
	f.editConfig(func(c *domain.ProjectConfig) {
		for i := range c.Routines {
			if c.Routines[i].ID == id {
				c.Routines[i].Schedule = "*/15 * * * *"
			}
		}
	})
}

func TestNextRunStartsANewWorkerOnceTheLastOneReportedItsResult(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	f.everyQuarterHour("rt_brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	f.reportAs(workers.started[0], domain.ReportDone, "nothing new")
	f.runDue()
	f.at(h, 14, 9, 15)
	if len(workers.started) != 2 {
		t.Fatalf("started %v, want a second worker for 9:15 while the finished one is kept for reading", workers.started)
	}
	if run := f.routineRun("rt_brief"); run.WorkerSessionID != workers.started[1] {
		t.Fatalf("run worker = %s, want the new one", run.WorkerSessionID)
	}
}

func TestNextRunReplacesAWorkerThatFailedToStart(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	f.everyQuarterHour("rt_brief")
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	failed := workers.started[0]
	if _, err := f.store.SetSessionProvisionState(f.ctx, failed, domain.SessionProvisionFailed, "worktree failed", f.now); err != nil {
		t.Fatal(err)
	}
	f.at(h, 14, 9, 15)
	if len(workers.started) != 2 || len(workers.stopped) != 1 || workers.stopped[0] != failed {
		t.Fatalf("started %v, stopped %v; want the failed worker stopped and a new one started", workers.started, workers.stopped)
	}
}

func TestOnlyIfChangedIgnoresTheRoutinesOwnWorker(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	f.editConfig(func(c *domain.ProjectConfig) {
		changesOnly := true
		c.Routines[0].OnlyIfChanged = &changesOnly
	})
	h, workers := f.workerRoutineLoop()
	f.at(h, 14, 9, 0)
	f.reportAs(workers.started[0], domain.ReportDone, "nothing new overnight")
	f.runDue()
	f.at(h, 15, 9, 0)
	if len(workers.started) != 1 {
		t.Fatalf("started %v, want no second worker when only the routine's own worker reported", workers.started)
	}
	if run := f.routineRun("rt_brief"); run.LastResult != domain.RoutineRunSkippedUnchanged {
		t.Fatalf("run = %+v, want skipped_unchanged", run)
	}
}

func TestUnpauseWakeGoesOutWhenARoutineWorkerCannotStart(t *testing.T) {
	f := newFlow(t)
	f.addWorkerRoutine("rt_brief", "Morning brief")
	h, workers := f.workerRoutineLoop()
	worker := f.session(domain.KindWorker)
	f.setPaused(true)
	f.at(h, 14, 8, 59)
	f.report(worker, domain.ReportNeedsInput, "which region?")
	f.at(h, 14, 9, 0)
	workers.startErr = errors.New("project folder missing")
	f.setPaused(false)
	_ = h.Tick(f.ctx)
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "While paused:") || !strings.Contains(f.delivery.sent[0].message, "which region?") {
		t.Fatalf("submissions = %+v, want the unpause wake with the held report", f.delivery.sent)
	}
	workers.startErr = nil
	f.now = f.now.Add(time.Minute)
	f.tick(h)
	if len(workers.started) != 1 {
		t.Fatalf("started %v, want the routine worker on the next tick", workers.started)
	}
}
