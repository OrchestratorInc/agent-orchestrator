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
