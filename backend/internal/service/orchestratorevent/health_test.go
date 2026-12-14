package orchestratorevent

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func (f *flow) healthLoop(mode domain.OrchestratorMode) *HealthLoop {
	return NewHealthLoop(f.store, f.filter.Handle, func(context.Context) domain.OrchestratorMode { return mode }, func() time.Time { return f.now }, nil)
}

func (f *flow) tick(h *HealthLoop) {
	f.t.Helper()
	if err := h.Tick(f.ctx); err != nil {
		f.t.Fatal(err)
	}
}

func TestHealthLoopWakesOnceForASilentWorker(t *testing.T) {
	f := newFlow(t)
	f.setDoneReports(domain.DoneReportsWake)
	quiet := f.session(domain.KindWorker)
	finished := f.session(domain.KindWorker)
	f.report(finished, domain.ReportDone, "merged")
	h := f.healthLoop(domain.OrchestratorModeV2)

	f.now = f.now.Add(20 * time.Minute)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke before 30 minutes: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(15 * time.Minute)
	f.tick(h)
	f.tick(h)
	var silent []submission
	for _, s := range f.delivery.sent {
		if strings.Contains(s.message, "no activity") {
			silent = append(silent, s)
		}
	}
	if len(silent) != 1 {
		t.Fatalf("silent wakes = %+v, want one", silent)
	}
	if event, _, _ := strings.Cut(silent[0].message, "\n"); !strings.Contains(event, "/"+string(quiet)+")") || strings.Contains(event, "/"+string(finished)+")") {
		t.Fatalf("silent wakes = %+v, want one for %s only", silent, quiet)
	}
}

func TestHealthLoopFiresDueTimersInV2Only(t *testing.T) {
	f := newFlow(t)
	timer, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_t", ProjectID: "proj", Kind: domain.FollowUpTimer, DueAt: f.now.Add(10 * time.Minute),
		Instruction: "check CI", CreatedAt: f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(11 * time.Minute)
	f.tick(f.healthLoop(domain.OrchestratorModeV1))
	if len(f.delivery.sent) != 0 {
		t.Fatalf("V1 fired a follow-up: %+v", f.delivery.sent)
	}
	f.tick(f.healthLoop(domain.OrchestratorModeV2))
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "fu_t is due: check CI") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
	got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, timer.ID)
	if err != nil || got.Status != domain.FollowUpFired {
		t.Fatalf("timer = %+v, %v", got, err)
	}
}

func TestHealthLoopRetiresUnclaimedCheckpointsBeforeExpiry(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	checkpoint := f.report(worker, domain.ReportCheckpoint, "halfway")
	f.now = f.now.Add(RideAlongLimit + time.Minute)
	f.tick(f.healthLoop(domain.OrchestratorModeV1))
	got := f.get(checkpoint.ID)
	if got.DeliveryState != domain.ReportAcknowledged || got.FilterDecision != domain.ReportFilterHold {
		t.Fatalf("checkpoint after a day = %+v", got)
	}
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a retired checkpoint was delivered: %+v", f.delivery.sent)
	}
}

func (f *flow) setActivity(id domain.SessionID, state domain.ActivityState) {
	f.t.Helper()
	rec, ok, err := f.store.GetSession(f.ctx, id)
	if err != nil || !ok {
		f.t.Fatalf("get session %s: %v %v", id, ok, err)
	}
	rec.Activity = domain.Activity{State: state, LastActivityAt: f.now}
	if err := f.store.UpdateSession(f.ctx, rec); err != nil {
		f.t.Fatal(err)
	}
}

func TestHealthLoopWakesOnceWhenNoWorkerIsRunning(t *testing.T) {
	f := newFlow(t)
	first := f.session(domain.KindWorker)
	second := f.session(domain.KindWorker)
	f.setActivity(second, domain.ActivityActive)
	f.report(first, domain.ReportDone, "PR merged")
	h := f.healthLoop(domain.OrchestratorModeV2)

	f.now = f.now.Add(time.Minute)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke while a worker is running: %+v", f.delivery.sent)
	}

	f.setActivity(second, domain.ActivityIdle)
	f.report(second, domain.ReportDone, "docs updated")
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke before the last done settled: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(time.Minute)
	f.tick(h)
	f.tick(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one idle wake", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	for _, want := range []string{"No worker is running", "2 done reports", "PR merged", "docs updated"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("idle wake is missing %q:\n%s", want, msg)
		}
	}
}

func TestHealthLoopLeavesWaitingDoneToAnOpenTimer(t *testing.T) {
	f := newFlow(t)
	f.report(f.session(domain.KindWorker), domain.ReportDone, "merged")
	if _, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_t", ProjectID: "proj", Kind: domain.FollowUpTimer, DueAt: f.now.Add(time.Hour),
		Instruction: "review the batch", CreatedAt: f.now,
	}); err != nil {
		t.Fatal(err)
	}
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = f.now.Add(5 * time.Minute)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke although a timer is set: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(time.Hour)
	f.tick(h)
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "review the batch") || !strings.Contains(f.delivery.sent[0].message, "merged") {
		t.Fatalf("submissions = %+v, want the timer wake carrying the done", f.delivery.sent)
	}
}

func TestHealthLoopTimesOutWatches(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.setActivity(worker, domain.ActivityActive)
	svc := f.followUps()
	conditional, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "checkpoint", Timeout: 90 * time.Minute, Instruction: "CI passes on your PR"})
	if err != nil {
		t.Fatal(err)
	}
	done, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Timeout: 90 * time.Minute, Instruction: "merge it"})
	if err != nil {
		t.Fatal(err)
	}
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = f.now.Add(89 * time.Minute)
	f.setActivity(worker, domain.ActivityActive)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("timed out early: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(2 * time.Minute)
	f.setActivity(worker, domain.ActivityActive)
	f.tick(h)
	f.tick(h)
	if len(f.delivery.sent) != 2 {
		t.Fatalf("submissions = %+v, want one per watch", f.delivery.sent)
	}
	all := f.delivery.sent[0].message + "\n" + f.delivery.sent[1].message
	for _, want := range []string{`has not confirmed "CI passes on your PR" within 1h30m`, "has not reported done within 1h30m", "Your follow-up for it: merge it"} {
		if !strings.Contains(all, want) {
			t.Fatalf("timeout wakes are missing %q:\n%s", want, all)
		}
	}
	for _, id := range []string{conditional.ID, done.ID} {
		if got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, id); err != nil || got.Status != domain.FollowUpTimedOut {
			t.Fatalf("watch %s = %+v, %v", id, got, err)
		}
	}
}
