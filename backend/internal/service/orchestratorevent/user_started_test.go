package orchestratorevent

import (
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func (f *flow) userWorker() domain.SessionID {
	f.t.Helper()
	rec, err := f.store.CreateSession(f.ctx, domain.SessionRecord{
		ProjectID: "proj", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat, StartedByUser: true,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now}, CreatedAt: f.now, UpdatedAt: f.now,
	})
	if err != nil {
		f.t.Fatal(err)
	}
	return rec.ID
}

func (f *flow) wantSavedOnly(rec domain.ReportRecord) {
	f.t.Helper()
	got := f.get(rec.ID)
	if got.DeliveryState != domain.ReportAcknowledged || got.FilterReason != domain.ReportReasonUserStarted || got.DeliveredTurnID != "" {
		f.t.Fatalf("report = %s %q, want saved without delivery", got.DeliveryState, got.FilterReason)
	}
}

func TestUserStartedTaskReportsAreSavedNotDelivered(t *testing.T) {
	f := newFlow(t)
	mine, own := f.userWorker(), f.session(domain.KindWorker)
	for _, state := range []domain.ReportState{domain.ReportDone, domain.ReportBlocked, domain.ReportWaiting} {
		f.wantSavedOnly(f.report(mine, state, "my task: "+string(state)))
	}
	f.afterGather()
	f.settle(f.healthLoop(domain.OrchestratorModeV2))
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a task the user started woke the orchestrator: %+v", f.delivery.sent)
	}
	f.report(own, domain.ReportDone, "orchestrator's task")
	f.afterGather()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "orchestrator's task") || strings.Contains(f.delivery.sent[0].message, "my task") {
		t.Fatalf("submissions = %+v, want only the orchestrator's own worker", f.delivery.sent)
	}
}

func TestWatchedUserStartedTaskWakesTheOrchestrator(t *testing.T) {
	for _, paused := range []bool{false, true} {
		f := newFlow(t)
		mine := f.userWorker()
		if _, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: mine, State: "done", Instruction: "tell the user"}); err != nil {
			t.Fatal(err)
		}
		h := f.healthLoop(domain.OrchestratorModeV2)
		f.setPaused(paused)
		f.tick(h)
		f.wantSavedOnly(f.report(mine, domain.ReportBlocked, "which color?"))
		f.report(mine, domain.ReportDone, "picker ready")
		f.settle(h)
		if paused {
			if len(f.delivery.sent) != 0 {
				t.Fatalf("woke while paused: %+v", f.delivery.sent)
			}
			f.setPaused(false)
			f.settle(h)
		}
		if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "picker ready") || strings.Contains(f.delivery.sent[0].message, "which color?") {
			t.Fatalf("paused=%v: submissions = %+v, want the watched report only", paused, f.delivery.sent)
		}
	}
}

func TestUnpauseLeavesOutUserStartedTasks(t *testing.T) {
	f := newFlow(t)
	mine := f.userWorker()
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.setPaused(true)
	f.tick(h)
	f.wantSavedOnly(f.report(mine, domain.ReportDone, "finished"))
	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("unpause delivered a task the user started: %+v", f.delivery.sent)
	}
}

func TestUserStartedTaskStoppingQuietlyIsNotedOnlyWhenWatched(t *testing.T) {
	for _, watched := range []bool{false, true} {
		f := newFlow(t)
		mine := f.userWorker()
		if watched {
			if _, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: mine, State: "silent", Instruction: "check on it"}); err != nil {
				t.Fatal(err)
			}
		}
		f.turn(mine, f.now, f.now.Add(5*time.Minute))
		f.now = f.now.Add(16 * time.Minute)
		f.settle(f.healthLoop(domain.OrchestratorModeV2))
		want := 0
		if watched {
			want = 1
		}
		if got := f.silentReports(mine); len(got) != want || len(f.delivery.sent) != want {
			t.Fatalf("watched=%v: notes=%d wakes=%d, want %d", watched, len(got), len(f.delivery.sent), want)
		}
	}
}

func TestUserStartedTaskReportsStillReachAV1Orchestrator(t *testing.T) {
	f := newFlow(t)
	f.mode = domain.OrchestratorModeV1
	f.report(f.userWorker(), domain.ReportDone, "finished")
	f.now = f.now.Add(10 * time.Minute)
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "finished") {
		t.Fatalf("submissions = %+v, want V1 delivery unchanged", f.delivery.sent)
	}
}
