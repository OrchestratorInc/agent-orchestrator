package report

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func doneAt(id string, worker domain.SessionID, created time.Time, note string) domain.ReportRecord {
	rec := reportAt(id, worker, created, created.Add(domain.ReportSettlementWindow), note)
	rec.State, rec.SettlementDeadline = domain.ReportDone, rec.AvailableAt
	return rec
}

func earlyOrchestrator() domain.SessionRecord {
	return domain.SessionRecord{ID: "orch", ProjectID: "p", Kind: domain.KindOrchestrator, Mode: domain.SessionModeChat}
}

func earlyWorker(id domain.SessionID, state domain.ActivityState, at time.Time) domain.SessionRecord {
	return domain.SessionRecord{ID: id, ProjectID: "p", Kind: domain.KindWorker, Activity: domain.Activity{State: state, LastActivityAt: at}}
}

type earlyFlushHarness struct {
	now      time.Time
	store    *coordinatorStore
	delivery *coordinatorDelivery
	c        *Coordinator
}

func newEarlyFlushHarness(now time.Time) *earlyFlushHarness {
	h := &earlyFlushHarness{now: now, store: newCoordinatorStore(now), delivery: &coordinatorDelivery{}}
	h.restart()
	return h
}

// restart replaces the coordinator, dropping its in-memory early-flush holds.
func (h *earlyFlushHarness) restart() {
	h.c = NewCoordinator(CoordinatorDeps{Store: h.store, Delivery: h.delivery, Now: func() time.Time { return h.now }, RetryDelay: time.Second})
}

func (h *earlyFlushHarness) run(t *testing.T) time.Duration {
	t.Helper()
	delay, err := h.c.RunDue(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return delay
}

func TestCoordinatorEarlyFlushSingleWorkerAfterDebounce(t *testing.T) {
	start := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Minute)))
	h.store.add(doneAt("done-a", "a", start, "finished"))

	if delay := h.run(t); delay != domain.ReportEarlyFlushDebounce || len(h.delivery.submitted()) != 0 {
		t.Fatalf("debounce delay = %v, submissions = %d", delay, len(h.delivery.submitted()))
	}
	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	if delay := h.run(t); delay != -1 {
		t.Fatalf("delay after flush = %v, want idle", delay)
	}
	got := h.delivery.submitted()
	if len(got) != 1 || got[0].target != "orch" || !strings.Contains(got[0].message, "finished") {
		t.Fatalf("submissions = %#v", got)
	}
}

func TestCoordinatorEarlyFlushWaitsForWorkingWorker(t *testing.T) {
	start := time.Date(2026, 10, 12, 10, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		finish func(h *earlyFlushHarness, at time.Time)
	}{
		{"other reports done", func(h *earlyFlushHarness, at time.Time) {
			h.store.add(doneAt("done-b", "b", at, "b finished"))
		}},
		{"other goes idle", func(h *earlyFlushHarness, at time.Time) {
			h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start), earlyWorker("b", domain.ActivityIdle, at))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newEarlyFlushHarness(start)
			h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start), earlyWorker("b", domain.ActivityActive, start.Add(-time.Hour)))
			h.store.add(doneAt("done-a", "a", start, "a finished"))

			h.now = start.Add(time.Minute)
			if delay := h.run(t); delay != domain.ReportSettlementWindow-time.Minute || len(h.delivery.submitted()) != 0 {
				t.Fatalf("busy worker delay = %v, submissions = %d", delay, len(h.delivery.submitted()))
			}
			finished := start.Add(2 * time.Minute)
			tc.finish(h, finished)
			h.now = finished
			if delay := h.run(t); delay != domain.ReportEarlyFlushDebounce || len(h.delivery.submitted()) != 0 {
				t.Fatalf("debounce delay = %v, submissions = %d", delay, len(h.delivery.submitted()))
			}
			h.now = finished.Add(domain.ReportEarlyFlushDebounce)
			h.run(t)
			got := h.delivery.submitted()
			if len(got) != 1 || !strings.Contains(got[0].message, "a finished") {
				t.Fatalf("submissions = %#v, want one early batch", got)
			}
			if strings.Contains(tc.name, "done") && !strings.Contains(got[0].message, "b finished") {
				t.Fatalf("batch = %q, want both done reports", got[0].message)
			}
			h.run(t)
			if len(h.delivery.submitted()) != 1 {
				t.Fatalf("batch delivered more than once: %#v", h.delivery.submitted())
			}
		})
	}
}

func TestCoordinatorEarlyFlushDoesNotWaitForAWorkerOfAnOrchestratorElsewhere(t *testing.T) {
	start := time.Date(2026, 10, 12, 10, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	sessions := func(own domain.ActivityState) {
		h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start), earlyWorker("b", domain.ActivityActive, start.Add(-time.Hour)), earlyWorker("c", own, start.Add(-time.Hour)))
	}
	sessions(domain.ActivityActive)
	h.store.add(doneAt("done-a", "a", start, "a finished"))
	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	failing := errors.New("no answer")
	h.c.SetReportsElsewhere(func(context.Context, domain.SessionRecord) (*domain.RemoteSession, error) { return nil, failing })
	if _, err := h.c.RunDue(context.Background()); !errors.Is(err, failing) || len(h.delivery.submitted()) != 0 {
		t.Fatalf("RunDue = %v with %d submissions, want the failed lookup", err, len(h.delivery.submitted()))
	}
	h.c.SetReportsElsewhere(func(_ context.Context, worker domain.SessionRecord) (*domain.RemoteSession, error) {
		return map[domain.SessionID]*domain.RemoteSession{"b": {}}[worker.ID], nil
	})
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 0 {
		t.Fatalf("submissions = %#v while its own worker c is at work", got)
	}
	sessions(domain.ActivityIdle)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 {
		t.Fatalf("submissions = %#v, want one without waiting for b", got)
	}
}

func TestCoordinatorEarlyFlushWaitsForProvisioningWorker(t *testing.T) {
	start := time.Date(2026, 10, 12, 10, 30, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	finished := earlyWorker("a", domain.ActivityIdle, start)
	provisioning := earlyWorker("b", domain.ActivityIdle, start)
	provisioning.ProvisionState = domain.SessionProvisionProvisioning
	h.store.setSessions(earlyOrchestrator(), finished, provisioning)
	h.store.add(doneAt("done-a", "a", start, "a finished"))

	h.now = start.Add(time.Minute)
	if delay := h.run(t); delay != domain.ReportSettlementWindow-time.Minute || len(h.delivery.submitted()) != 0 {
		t.Fatalf("provisioning worker delay = %v, submissions = %d", delay, len(h.delivery.submitted()))
	}

	provisioning.ProvisionState = domain.SessionProvisionReady
	h.store.setSessions(earlyOrchestrator(), finished, provisioning)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 || !strings.Contains(got[0].message, "a finished") {
		t.Fatalf("submissions = %#v, want one batch after provisioning ends", got)
	}
}

func TestCoordinatorEarlyFlushKeepsSettlementUpperBound(t *testing.T) {
	start := time.Date(2026, 10, 12, 11, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start), earlyWorker("b", domain.ActivityActive, start))
	h.store.add(doneAt("done-a", "a", start, "a finished"))

	h.now = start.Add(domain.ReportSettlementWindow - time.Second)
	if delay := h.run(t); delay != time.Second || len(h.delivery.submitted()) != 0 {
		t.Fatalf("delay = %v, submissions = %d", delay, len(h.delivery.submitted()))
	}
	h.now = start.Add(domain.ReportSettlementWindow)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 || !strings.Contains(got[0].message, "a finished") {
		t.Fatalf("submissions at deadline = %#v", got)
	}
}

func TestCoordinatorEarlyFlushCarriesPendingCheckpoints(t *testing.T) {
	start := time.Date(2026, 10, 12, 12, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start), earlyWorker("c", domain.ActivityIdle, start))
	h.store.add(reportAt("checkpoint-c", "c", start.Add(-10*time.Minute), start.Add(50*time.Minute), "c progress"))
	h.store.add(doneAt("done-a", "a", start, "a finished"))

	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	h.run(t)
	got := h.delivery.submitted()
	if len(got) != 1 || !strings.Contains(got[0].message, "a finished") || !strings.Contains(got[0].message, "c progress") {
		t.Fatalf("submissions = %#v, want done and checkpoint in one batch", got)
	}
	if h.store.acked != 2 {
		t.Fatalf("acknowledged = %d, want 2", h.store.acked)
	}
}

func TestCoordinatorEarlyFlushIgnoresStoppedAndNonWorkerSessions(t *testing.T) {
	start := time.Date(2026, 10, 12, 13, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name  string
		other domain.SessionRecord
	}{
		{"terminated worker", func() domain.SessionRecord {
			rec := earlyWorker("b", domain.ActivityActive, start.Add(-time.Hour))
			rec.IsTerminated = true
			return rec
		}()},
		{"exited worker", earlyWorker("b", domain.ActivityExited, start.Add(-time.Hour))},
		{"waiting worker", earlyWorker("b", domain.ActivityWaitingInput, start.Add(-time.Hour))},
		{"blocked worker", earlyWorker("b", domain.ActivityBlocked, start.Add(-time.Hour))},
		{"task preparation", func() domain.SessionRecord {
			rec := earlyWorker("b", domain.ActivityActive, start.Add(-time.Hour))
			rec.IsTaskPreparation = true
			return rec
		}()},
		{"working orchestrator", domain.SessionRecord{ID: "old-orch", ProjectID: "p", Kind: domain.KindOrchestrator, Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: start.Add(-time.Hour)}, CreatedAt: start.Add(-time.Hour)}},
		{"active done reporter", earlyWorker("a", domain.ActivityActive, start.Add(-time.Hour))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newEarlyFlushHarness(start)
			orch := earlyOrchestrator()
			orch.Activity.State, orch.CreatedAt = domain.ActivityActive, start
			sessions := []domain.SessionRecord{orch, tc.other}
			if tc.other.ID != "a" {
				sessions = append(sessions, earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)))
			}
			h.store.setSessions(sessions...)
			h.store.add(doneAt("done-a", "a", start, "a finished"))
			h.now = start.Add(domain.ReportEarlyFlushDebounce)
			h.run(t)
			if got := h.delivery.submitted(); len(got) != 1 || got[0].target != "orch" {
				t.Fatalf("submissions = %#v, want early flush to orch", got)
			}
		})
	}
}

func TestCoordinatorEarlyFlushWithoutOrchestratorKeepsDeadline(t *testing.T) {
	start := time.Date(2026, 10, 12, 14, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyWorker("a", domain.ActivityIdle, start))
	h.store.add(doneAt("done-a", "a", start, "a finished"))

	h.now = start.Add(time.Minute)
	if delay := h.run(t); delay != domain.ReportSettlementWindow-time.Minute {
		t.Fatalf("delay = %v, want remaining settlement window without a retry loop", delay)
	}
	if h.store.reports[0].DeliveryState != domain.ReportPending {
		t.Fatalf("state = %s, want pending", h.store.reports[0].DeliveryState)
	}
	h.now = start.Add(domain.ReportSettlementWindow)
	if delay, err := h.c.RunDue(context.Background()); err != nil || delay != time.Second {
		t.Fatalf("due without orchestrator delay = %v, err = %v; want today's retry", delay, err)
	}
}

func TestCoordinatorSessionActivityChangeWakes(t *testing.T) {
	c := NewCoordinator(CoordinatorDeps{})
	c.SessionActivityChanged(domain.ActivityActive, false)
	select {
	case <-c.wake:
		t.Fatal("active session woke the coordinator")
	default:
	}
	for _, change := range []struct {
		state      domain.ActivityState
		terminated bool
	}{
		{domain.ActivityIdle, false},
		{domain.ActivityWaitingInput, false},
		{domain.ActivityExited, false},
		{domain.ActivityActive, true},
	} {
		c.SessionActivityChanged(change.state, change.terminated)
		select {
		case <-c.wake:
		default:
			t.Fatalf("%s (terminated=%v) did not wake the coordinator", change.state, change.terminated)
		}
	}
}

func TestCoordinatorActivityWakeFlushesBeforeDeadline(t *testing.T) {
	start := time.Now().UTC()
	store := newCoordinatorStore(start)
	store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)), earlyWorker("b", domain.ActivityActive, start.Add(-time.Hour)))
	store.add(doneAt("done-a", "a", start.Add(-time.Minute), "a finished"))
	delivery := &coordinatorDelivery{}
	c := NewCoordinator(CoordinatorDeps{Store: store, Delivery: delivery})
	ctx, cancel := context.WithCancel(context.Background())
	done := c.Start(ctx)
	defer func() { cancel(); <-done }()

	time.Sleep(50 * time.Millisecond)
	if len(delivery.submitted()) != 0 {
		t.Fatal("flushed while another worker was working")
	}
	store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)), earlyWorker("b", domain.ActivityIdle, start.Add(-time.Hour)))
	c.SessionActivityChanged(domain.ActivityIdle, false)
	deadline := time.Now().Add(5 * time.Second)
	for len(delivery.submitted()) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("activity change did not flush the pending done batch")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestCoordinatorEarlyFlushBacksOffBusyOrchestrator(t *testing.T) {
	start := time.Date(2026, 10, 12, 15, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.delivery.submitErrFor = map[domain.SessionID]error{"orch": ErrOrchestratorBusy}
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)))
	h.store.add(doneAt("done-a", "a", start, "a finished"))

	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	if delay := h.run(t); delay != OrchestratorBusyRetry || h.delivery.attempts != 1 {
		t.Fatalf("busy delay = %v, attempts = %d; want one attempt and the busy backoff", delay, h.delivery.attempts)
	}
	h.c.SessionActivityChanged(domain.ActivityIdle, false)
	h.now = h.now.Add(time.Second)
	if delay := h.run(t); delay != OrchestratorBusyRetry-time.Second || h.delivery.attempts != 1 {
		t.Fatalf("wake inside backoff delay = %v, attempts = %d; want no retry", delay, h.delivery.attempts)
	}
	h.delivery.submitErrFor = nil
	h.now = start.Add(domain.ReportEarlyFlushDebounce + OrchestratorBusyRetry)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 || h.delivery.attempts != 2 {
		t.Fatalf("after backoff submissions = %#v, attempts = %d", got, h.delivery.attempts)
	}

	// A later done report flushes after the plain debounce; the hold is gone.
	h.store.add(doneAt("done-a2", "a", h.now, "a again"))
	if delay := h.run(t); delay != domain.ReportEarlyFlushDebounce {
		t.Fatalf("next batch delay = %v, want plain debounce", delay)
	}
}

func TestCoordinatorExpiredDoneBusyOrchestratorAttemptsOnce(t *testing.T) {
	start := time.Date(2026, 10, 12, 16, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.delivery.submitErrFor = map[domain.SessionID]error{"orch": ErrOrchestratorBusy}
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)))
	h.store.add(doneAt("done-a", "a", start, "a finished"))

	h.now = start.Add(domain.ReportSettlementWindow + time.Second)
	if delay := h.run(t); delay != OrchestratorBusyRetry || h.delivery.attempts != 1 {
		t.Fatalf("expired delay = %v, attempts = %d; want one attempt and the busy backoff", delay, h.delivery.attempts)
	}
	h.c.SessionActivityChanged(domain.ActivityIdle, false)
	h.now = h.now.Add(time.Second)
	if delay := h.run(t); delay != OrchestratorBusyRetry-time.Second || h.delivery.attempts != 1 {
		t.Fatalf("wake inside backoff delay = %v, attempts = %d; want no retry", delay, h.delivery.attempts)
	}
	h.delivery.submitErrFor = nil
	h.now = h.now.Add(OrchestratorBusyRetry - time.Second)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 || h.delivery.attempts != 2 {
		t.Fatalf("after backoff submissions = %#v, attempts = %d", got, h.delivery.attempts)
	}
}

func TestCoordinatorDueDeliveryDoesNotHoldSeparateDoneBatch(t *testing.T) {
	start := time.Date(2026, 10, 12, 17, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)))
	checkpoint := reportAt("checkpoint-a", "a", start, start, "a progress")
	checkpoint.DeliveryBatchID = "batch-checkpoint"
	h.store.add(checkpoint, doneAt("done-a", "a", start, "a finished"))

	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	if delay := h.run(t); delay != -1 {
		t.Fatalf("delay = %v, want idle after both batches", delay)
	}
	got := h.delivery.submitted()
	if len(got) != 2 || !strings.Contains(got[0].message, "a progress") || !strings.Contains(got[1].message, "a finished") {
		t.Fatalf("submissions = %#v, want the due batch, then the done batch", got)
	}
}

func TestCoordinatorEarlyFlushKeepsDeferredBatchScheduleAfterRestart(t *testing.T) {
	start := time.Date(2026, 10, 12, 18, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.delivery.submitErrFor = map[domain.SessionID]error{"orch": ErrOrchestratorBusy}
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)), earlyWorker("b", domain.ActivityIdle, start.Add(-time.Hour)))
	h.store.add(reportAt("checkpoint-b", "b", start, start, "b progress"))
	if delay := h.run(t); delay != OrchestratorBusyRetry || h.delivery.attempts != 1 {
		t.Fatalf("busy delay = %v, attempts = %d; want the checkpoint batch deferred", delay, h.delivery.attempts)
	}

	// A separate done batch becomes eligible while the checkpoint batch waits
	// for its retry time, and the restart drops the in-memory hold.
	h.delivery.submitErrFor = nil
	h.store.add(doneAt("done-a", "a", start, "a finished"))
	h.restart()
	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	if delay := h.run(t); delay != OrchestratorBusyRetry-domain.ReportEarlyFlushDebounce || h.delivery.attempts != 1 {
		t.Fatalf("delay = %v, attempts = %d; want no attempt before the checkpoint's retry time", delay, h.delivery.attempts)
	}
	h.now = start.Add(OrchestratorBusyRetry)
	if delay := h.run(t); delay != -1 {
		t.Fatalf("delay = %v, want idle after both batches", delay)
	}
	got := h.delivery.submitted()
	if len(got) != 2 || !strings.Contains(got[0].message, "b progress") || !strings.Contains(got[1].message, "a finished") {
		t.Fatalf("submissions = %#v, want the checkpoint batch at its retry time, then the done batch", got)
	}
}

func TestCoordinatorEarlyFlushKeepsExponentialRetryDeadline(t *testing.T) {
	start := time.Date(2026, 11, 17, 8, 0, 0, 0, time.UTC)
	for _, cause := range []error{errors.New("temporary delivery failure"), ErrUnacknowledgedDelivery} {
		t.Run(cause.Error(), func(t *testing.T) {
			h := newEarlyFlushHarness(start)
			h.c = NewCoordinator(CoordinatorDeps{Store: h.store, Delivery: h.delivery, Now: func() time.Time { return h.now }})
			h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start))
			h.store.add(doneAt("done-a", "a", start, "a finished"))
			h.delivery.submitErr = cause
			for attempt := range 4 {
				h.now = start.Add(domain.ReportEarlyFlushDebounce + time.Duration(attempt)*OrchestratorBusyRetry)
				if _, err := h.c.RunDue(t.Context()); !errors.Is(err, cause) {
					t.Fatalf("attempt %d: want %v, got %v", attempt+1, cause, err)
				}
			}

			h.delivery.submitErr = nil
			h.now = start.Add(135 * time.Second)
			if delay := h.run(t); delay != 10*time.Second || h.delivery.attempts != 4 {
				t.Fatalf("at 135s: delay = %v, attempts = %d, want 10s and 4", delay, h.delivery.attempts)
			}
			h.now = start.Add(145 * time.Second)
			if delay := h.run(t); delay != -1 || len(h.delivery.submitted()) != 1 {
				t.Fatalf("at 145s: delay = %v, submissions = %d, want one delivery", delay, len(h.delivery.submitted()))
			}
		})
	}
}

func TestCoordinatorEarlyFlushKeepsSharedBatchRetryAfterRestart(t *testing.T) {
	start := time.Date(2026, 10, 12, 19, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.delivery.submitErrFor = map[domain.SessionID]error{"orch": ErrOrchestratorBusy}
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)))
	h.store.add(reportAt("checkpoint-a", "a", start, start, "a progress"), doneAt("done-a", "a", start, "a finished"))
	if delay := h.run(t); delay != OrchestratorBusyRetry || h.delivery.attempts != 1 {
		t.Fatalf("busy delay = %v, attempts = %d; want the shared batch deferred", delay, h.delivery.attempts)
	}

	// The restart drops the in-memory hold while the batch waits for its retry.
	h.delivery.submitErrFor = nil
	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	h.restart()
	if delay := h.run(t); delay != OrchestratorBusyRetry-domain.ReportEarlyFlushDebounce || h.delivery.attempts != 1 {
		t.Fatalf("delay = %v, attempts = %d; want no attempt before the batch's retry time", delay, h.delivery.attempts)
	}
	h.now = start.Add(OrchestratorBusyRetry)
	if delay := h.run(t); delay != -1 {
		t.Fatalf("delay = %v, want idle after the batch", delay)
	}
	got := h.delivery.submitted()
	if len(got) != 1 || !strings.Contains(got[0].message, "a progress") || !strings.Contains(got[0].message, "a finished") {
		t.Fatalf("submissions = %#v, want the shared batch once at its retry time", got)
	}
}

func TestCoordinatorEarlyFlushKeepsStuckBatchRetryAfterRestart(t *testing.T) {
	start := time.Date(2026, 11, 17, 8, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Hour)))
	h.store.interrupts["a"] = start
	stuck := reportAt("stuck-a", "a", start, start, "still waiting")
	stuck.State = domain.ReportStuck
	h.store.add(stuck, doneAt("done-a", "a", start, "a finished"))
	claims := 0
	countClaim := func() string {
		claims++
		return "claim"
	}
	h.c.newToken = countClaim
	if delay := h.run(t); delay != ReportInterruptWindow || claims != 1 {
		t.Fatalf("coalesced delay = %v, claims = %d", delay, claims)
	}

	h.now = start.Add(15 * time.Second)
	h.restart()
	h.c.newToken = countClaim
	// The process-start hold has expired, but the durable interrupt window has not.
	h.now = start.Add(45 * time.Second)
	if delay := h.run(t); delay != ReportInterruptWindow-45*time.Second || claims != 1 {
		t.Fatalf("restart delay = %v, claims = %d; want no claim before the stored retry time", delay, claims)
	}
	if len(h.delivery.submitted()) != 0 || len(h.delivery.interrupts) != 0 {
		t.Fatal("coalesced batch was delivered before its retry time")
	}

	h.now = start.Add(ReportInterruptWindow)
	if delay := h.run(t); delay != -1 || claims != 2 {
		t.Fatalf("retry delay = %v, claims = %d; want one delivery at the stored retry time", delay, claims)
	}
	got := h.delivery.submitted()
	if len(got) != 1 || !strings.Contains(got[0].message, "still waiting") || !strings.Contains(got[0].message, "a finished") || len(h.delivery.interrupts) != 1 {
		t.Fatalf("submissions = %#v, interrupts = %v; want the shared batch once", got, h.delivery.interrupts)
	}
}

func subagentOf(parent, id domain.SessionID, state domain.ActivityState, at time.Time) domain.SessionRecord {
	rec := earlyWorker(id, state, at)
	rec.Kind, rec.ParentSessionID = domain.KindSubagent, parent
	return rec
}

func TestCoordinatorDeliversSubagentResults(t *testing.T) {
	start := time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)
	parent := earlyWorker("parent", domain.ActivityIdle, start)
	parent.Mode = domain.SessionModeChat
	worker := earlyWorker("worker", domain.ActivityActive, start)
	worker.ParentSessionID = "parent"
	first := doneAt("done-a", "a", start, "first result")
	first.TargetSessionID = "parent"

	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), parent, worker,
		subagentOf("parent", "a", domain.ActivityIdle, start), subagentOf("parent", "b", domain.ActivityActive, start))
	h.store.add(first)
	if h.run(t); len(h.delivery.submitted()) != 0 {
		t.Fatal("delivered while a sibling subagent works")
	}
	h.store.setSessions(earlyOrchestrator(), parent, worker,
		subagentOf("parent", "a", domain.ActivityIdle, start), subagentOf("parent", "b", domain.ActivityIdle, start))
	h.now = start.Add(2 * domain.SubagentFlushDebounce)
	if h.run(t); len(h.delivery.submitted()) != 0 {
		t.Fatal("delivered without the sibling that has just stopped")
	}
	h.now = start.Add(3 * domain.SubagentFlushDebounce)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 || got[0].target != "parent" || !strings.Contains(got[0].message, "first result") {
		t.Fatalf("submissions = %#v, want the result in the parent without waiting for its worker", got)
	}
}

func TestCoordinatorHoldsASubagentsResultForItsParent(t *testing.T) {
	start := time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)
	parent := earlyWorker("parent", domain.ActivityExited, start)
	parent.Mode = domain.SessionModeChat
	failed := reportAt("stuck-a", "a", start, start, "It ended without a result.")
	failed.State, failed.TargetSessionID = domain.ReportStuck, "parent"

	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), parent, subagentOf("parent", "a", domain.ActivityIdle, start))
	h.store.add(failed)
	if h.run(t); len(h.delivery.submitted()) != 0 {
		t.Fatalf("submissions = %#v, want none: the orchestrator did not start this subagent", h.delivery.submitted())
	}
	parent.Activity.State = domain.ActivityActive
	h.store.setSessions(earlyOrchestrator(), parent, subagentOf("parent", "a", domain.ActivityIdle, start))
	h.now = start.Add(time.Hour)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 || got[0].target != "parent" {
		t.Fatalf("submissions = %#v", got)
	}
	if got := h.delivery.interrupts; len(got) != 0 {
		t.Fatalf("interrupted %v: a failed subagent does not stop its parent's turn", got)
	}
}

func TestCoordinatorHoldsASubagentsResultForAParentThatCannotTakeIt(t *testing.T) {
	start := time.Date(2026, 12, 11, 9, 0, 0, 0, time.UTC)
	result := doneAt("done-a", "a", start, "first result")
	result.TargetSessionID = "parent"

	h := newEarlyFlushHarness(start)
	h.delivery.submitErrFor = map[domain.SessionID]error{"parent": ErrReportDeliveryModeUnsupported}
	h.store.setSessions(earlyOrchestrator(), earlyWorker("parent", domain.ActivityIdle, start), subagentOf("parent", "a", domain.ActivityIdle, start))
	h.store.add(result)
	h.now = start.Add(3 * domain.SubagentFlushDebounce)
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 0 || h.store.reports[0].DeliveryState != domain.ReportPending {
		t.Fatalf("submissions = %#v report = %+v, want it held for the parent", got, h.store.reports[0])
	}
}

// A V2 done report waits out its gather window: the early-flush debounce is
// shorter, but the orchestrator was promised the window.
func TestCoordinatorEarlyFlushKeepsTheGatherWindow(t *testing.T) {
	start := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	h := newEarlyFlushHarness(start)
	h.store.setSessions(earlyOrchestrator(), earlyWorker("a", domain.ActivityIdle, start.Add(-time.Minute)))
	done := doneAt("done-a", "a", start, "finished")
	gather := start.Add(domain.ReportEarlyFlushDebounce + 5*time.Second)
	done.FilterDecision, done.FilterReason, done.AvailableAt = domain.ReportFilterWake, domain.ReportReasonGather, gather
	h.store.add(done)

	h.now = start.Add(domain.ReportEarlyFlushDebounce)
	if h.run(t); len(h.delivery.submitted()) != 0 {
		t.Fatal("delivered before the gather window closed")
	}
	h.now = gather
	h.run(t)
	if got := h.delivery.submitted(); len(got) != 1 || !strings.Contains(got[0].message, "finished") {
		t.Fatalf("submissions after the gather window = %#v", got)
	}
}
