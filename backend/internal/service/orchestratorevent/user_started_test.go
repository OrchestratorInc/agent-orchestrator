package orchestratorevent

import (
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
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

// wantContextOnly checks news reads before the user's-tasks lead and context after it.
func wantContextOnly(t *testing.T, msg string, news, context []string) {
	t.Helper()
	lead := strings.Index(msg, "Context only: tasks the user started themselves or asked a worker for directly.")
	if lead < 0 {
		t.Fatalf("message lacks the context-only lead:\n%s", msg)
	}
	for _, s := range news {
		if i := strings.Index(msg, s); i < 0 || i > lead {
			t.Errorf("%q is not before the context-only lead:\n%s", s, msg)
		}
	}
	for _, s := range context {
		if i := strings.Index(msg, s); i < lead {
			t.Errorf("%q is not under the context-only lead:\n%s", s, msg)
		}
	}
}

func (f *flow) wantRidesAlong(rec domain.ReportRecord) {
	f.t.Helper()
	got := f.get(rec.ID)
	if got.DeliveryState != domain.ReportPending || got.FilterDecision != domain.ReportFilterRideAlong || got.FilterReason != domain.ReportReasonUserStarted {
		f.t.Fatalf("report = %s %s %q, want riding along on the next turn", got.DeliveryState, got.FilterDecision, got.FilterReason)
	}
}

func TestUserStartedTaskReportsRideAlongOnTheNextWake(t *testing.T) {
	f := newFlow(t)
	f.editConfig(func(c *domain.ProjectConfig) { c.Digest.Enabled = true })
	mine, own := f.userWorker(), f.session(domain.KindWorker)
	for _, state := range []domain.ReportState{domain.ReportDone, domain.ReportBlocked, domain.ReportWaiting} {
		f.wantRidesAlong(f.report(mine, state, "my task: "+string(state)))
	}
	f.afterGather()
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.settle(h)
	f.now = f.now.Add(domain.DigestDoneMaxAge + time.Minute)
	f.settle(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a task the user started woke the orchestrator: %+v", f.delivery.sent)
	}
	items, err := f.store.ListPendingOrchestratorDigestItems(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 0 {
		t.Fatalf("a task the user started reached the user's digest: %+v", items)
	}
	f.report(own, domain.ReportDone, "orchestrator's task")
	f.afterGather()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "orchestrator's task") ||
		!strings.Contains(f.delivery.sent[0].message, "my task: done") ||
		!strings.Contains(f.delivery.sent[0].message, "my task: blocked") ||
		!strings.Contains(f.delivery.sent[0].message, "my task: waiting") {
		t.Fatalf("submissions = %+v, want the orchestrator's own worker with the user's task riding along", f.delivery.sent)
	}
	wantContextOnly(t, f.delivery.sent[0].message, []string{"orchestrator's task"}, []string{"my task: done", "my task: blocked", "my task: waiting"})
}

func TestUserStartedTaskReportsNeverFallDueOnTheirOwn(t *testing.T) {
	f := newFlow(t)
	mine := f.userWorker()
	done, blocked := f.report(mine, domain.ReportDone, "finished"), f.report(mine, domain.ReportBlocked, "which color?")
	h := f.healthLoop(domain.OrchestratorModeV2)
	for range 3 {
		f.now = f.now.Add(RideAlongLimit + 2*time.Hour)
		f.runDue()
		f.settle(h)
	}
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a task the user started woke the orchestrator once its report aged: %+v", f.delivery.sent)
	}
	f.wantRidesAlong(done)
	f.wantRidesAlong(blocked)
}

func TestUserStartedTaskReportsRideAlongOnTheUsersNextMessage(t *testing.T) {
	f := newFlow(t)
	mine := f.userWorker()
	done := f.report(mine, domain.ReportDone, "picker ready")
	f.settle(f.healthLoop(domain.OrchestratorModeV2))
	batch, err := f.coordinator.PreparePiggyback(f.ctx, f.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	if len(batch.Reports) != 1 || batch.Reports[0].ID != done.ID {
		t.Fatalf("chat batch = %+v, want the user's task report", batch.Reports)
	}
	msg := batch.AppendToUserMessage("hi")
	wantContextOnly(t, msg, nil, []string{"picker ready"})
	if strings.Contains(msg, "Reports since your previous turn") {
		t.Errorf("a batch of only the user's tasks has the news heading:\n%s", msg)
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
		f.wantRidesAlong(f.report(mine, domain.ReportBlocked, "which color?"))
		f.report(mine, domain.ReportDone, "picker ready")
		f.settle(h)
		if paused {
			if len(f.delivery.sent) != 0 {
				t.Fatalf("woke while paused: %+v", f.delivery.sent)
			}
			f.setPaused(false)
			f.settle(h)
		}
		if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "picker ready") {
			t.Fatalf("paused=%v: submissions = %+v, want one wake with the watched report", paused, f.delivery.sent)
		}
		wantContextOnly(t, f.delivery.sent[0].message, []string{"picker ready"}, []string{"which color?"})
	}
}

func TestUnpauseLeavesOutUserStartedTasks(t *testing.T) {
	f := newFlow(t)
	mine := f.userWorker()
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.setPaused(true)
	f.tick(h)
	f.wantRidesAlong(f.report(mine, domain.ReportDone, "finished"))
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

func TestV2WakeKeepsUserStartedTaskReportsAsContextOnly(t *testing.T) {
	r := newOutcomeRig(t)
	mine, own := r.userWorker(), r.session(domain.KindWorker)
	r.wantRidesAlong(r.report(mine, domain.ReportBlocked, "my task: which color?"))
	r.report(own, domain.ReportDone, "orchestrator's task")
	r.afterGather()
	if len(r.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one wake", r.delivery.sent)
	}
	msg := r.delivery.sent[0].message
	wantContextOnly(t, msg, []string{"What's new:", "orchestrator's task"}, []string{"my task: which color?", "Status:"})
	why, _, _ := strings.Cut(msg, "\nWake key:")
	if !strings.HasPrefix(why, "Why you woke:") || strings.Contains(why, string(mine)) || !strings.Contains(why, string(own)) {
		t.Errorf("why = %q, want only the orchestrator's own worker", why)
	}
}
