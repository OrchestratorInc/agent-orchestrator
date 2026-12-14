package orchestratorevent

import (
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func (f *flow) editConfig(edit func(*domain.ProjectConfig)) {
	f.t.Helper()
	project, ok, err := f.store.GetProject(f.ctx, "proj")
	if err != nil || !ok {
		f.t.Fatalf("get project: %v %v", ok, err)
	}
	edit(&project.Config)
	if err := f.store.UpsertProject(f.ctx, project); err != nil {
		f.t.Fatal(err)
	}
}

func (f *flow) setPaused(paused bool) {
	f.editConfig(func(c *domain.ProjectConfig) { c.Paused = paused })
}

func (f *flow) settle(h *HealthLoop) {
	f.t.Helper()
	f.runDue()
	f.tick(h)
	f.runDue()
	f.tick(h)
}

func (f *flow) followUp(id string) domain.OrchestratorFollowUp {
	f.t.Helper()
	got, ok, err := f.store.GetOrchestratorFollowUp(f.ctx, id)
	if err != nil || !ok {
		f.t.Fatalf("get follow-up %s: %v %v", id, ok, err)
	}
	return got
}

func TestPausedHoldsEveryWakeAndUnpauseSendsOne(t *testing.T) {
	f := newFlow(t)
	asker := f.session(domain.KindWorker)
	stucker := f.session(domain.KindWorker)
	finisher := f.session(domain.KindWorker)
	watched := f.session(domain.KindWorker)
	quiet := f.session(domain.KindWorker)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: watched, State: "done", Instruction: "review and merge"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_t", ProjectID: "proj", Kind: domain.FollowUpTimer, DueAt: f.now.Add(10 * time.Minute), Instruction: "check CI", CreatedAt: f.now,
	}); err != nil {
		t.Fatal(err)
	}
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.editConfig(func(c *domain.ProjectConfig) { c.SilentWorkers = domain.SilentWorkersWake })
	f.turn(quiet, f.now, f.now.Add(time.Minute))
	f.setPaused(true)

	ask := f.report(asker, domain.ReportNeedsInput, "which API version?")
	stuck := f.report(stucker, domain.ReportStuck, "blocked on credentials")
	f.report(stucker, domain.ReportStuck, "blocked on credentials")
	f.report(stucker, domain.ReportStuck, "blocked on credentials")
	f.report(finisher, domain.ReportDone, "docs updated")
	f.report(watched, domain.ReportDone, "schema merged")
	f.settle(h)
	f.now = f.now.Add(40 * time.Minute)
	f.settle(h)

	if len(f.delivery.sent) != 0 {
		t.Fatalf("paused orchestrator was woken: %+v", f.delivery.sent)
	}
	for _, id := range []string{ask.ID, stuck.ID} {
		if got := f.get(id); got.FilterReason != domain.ReportHeldPaused || got.DeliveryState != domain.ReportPending {
			t.Fatalf("report %s = %s %q, want pending and held", id, got.DeliveryState, got.FilterReason)
		}
	}
	if got := f.get(stuck.ID); got.RepeatCount != 3 {
		t.Fatalf("stuck repeats = %d, want 3", got.RepeatCount)
	}
	if f.followUp("fu_t").Status != domain.FollowUpOpen || f.followUp(watch.ID).Status != domain.FollowUpOpen {
		t.Fatalf("follow-ups fired while paused: %+v %+v", f.followUp("fu_t"), f.followUp(watch.ID))
	}

	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("unpause wakes = %d, want 1: %+v", len(f.delivery.sent), f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	_, rest, _ := strings.Cut(msg, "While paused:")
	summary, _, _ := strings.Cut("While paused:"+rest, "\n")
	for _, want := range []string{
		"While paused:", "/" + string(asker) + ") needs input", "/" + string(stucker) + ") stuck (3 times)",
		"/" + string(finisher) + ") done", "watch " + watch.ID + " fired", "follow-up fu_t came due",
		"/" + string(quiet) + ") stopped without reporting",
	} {
		if !strings.Contains(summary, want) {
			t.Fatalf("summary %q lacks %q", summary, want)
		}
	}
	for _, want := range []string{"which API version?", "blocked on credentials", "docs updated", "schema merged", "review and merge", "fu_t is due: check CI", "Stopped mid-task without reporting", "Reports since your previous turn:"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("wake lacks %q:\n%s", want, msg)
		}
	}
	if strings.Count(msg, "blocked on credentials") != 1 {
		t.Fatalf("repeats were not collapsed:\n%s", msg)
	}
	if got := f.followUp("fu_t"); got.Status != domain.FollowUpFired {
		t.Fatalf("timer = %+v, want fired", got)
	}
	if got := f.followUp(watch.ID); got.Status != domain.FollowUpFired || got.FiredReportID == "" {
		t.Fatalf("watch = %+v, want fired by the held done", got)
	}
	if got := f.get(ask.ID); got.DeliveryState != domain.ReportAcknowledged {
		t.Fatalf("held report = %s, want delivered", got.DeliveryState)
	}
	f.now = f.now.Add(time.Minute)
	f.settle(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("woke again after the unpause wake: %+v", f.delivery.sent[1:])
	}
}

func TestPausedProjectKeepsOldReportsFromExpiryAndSweep(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	asker := f.session(domain.KindWorker)
	ask := f.report(asker, domain.ReportNeedsInput, "before the pause")
	f.setPaused(true)
	checkpoint := f.report(worker, domain.ReportCheckpoint, "halfway")
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.settle(h)
	f.now = f.now.Add(25 * time.Hour)
	f.settle(h)

	if len(f.delivery.sent) != 0 {
		t.Fatalf("paused orchestrator was woken: %+v", f.delivery.sent)
	}
	for _, id := range []string{ask.ID, checkpoint.ID} {
		if got := f.get(id); got.DeliveryState != domain.ReportPending || got.FilterDecision == domain.ReportFilterHold {
			t.Fatalf("report %s = %s/%s %q, want pending, not failed or swept", id, got.DeliveryState, got.FilterDecision, got.FilterReason)
		}
	}
	if got := f.get(ask.ID); got.FilterReason != domain.ReportHeldPaused {
		t.Fatalf("report waiting before the pause = %q, want held", got.FilterReason)
	}

	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("unpause wakes = %+v, want 1", f.delivery.sent)
	}
	for _, want := range []string{"before the pause", "halfway"} {
		if !strings.Contains(f.delivery.sent[0].message, want) {
			t.Fatalf("unpause wake lacks %q:\n%s", want, f.delivery.sent[0].message)
		}
	}
	for _, id := range []string{ask.ID, checkpoint.ID} {
		if got := f.get(id); got.DeliveryState != domain.ReportAcknowledged {
			t.Fatalf("report %s = %s, want delivered", id, got.DeliveryState)
		}
	}
}

func TestChatWhilePausedTakesWaitingReportsAlong(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.setPaused(true)
	ask := f.report(worker, domain.ReportNeedsInput, "which region?")
	f.settle(h)

	batch, err := f.coordinator.PreparePiggyback(f.ctx, f.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	if len(batch.Reports) != 1 || batch.Reports[0].ID != ask.ID {
		t.Fatalf("chat batch = %+v, want the held report", batch.Reports)
	}
	if !strings.Contains(batch.AppendToUserMessage("hi"), "which region?") {
		t.Fatalf("chat message lacks the held report")
	}
	if err := f.coordinator.AcceptPiggyback(f.ctx, batch, "turn-chat"); err != nil {
		t.Fatal(err)
	}

	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("unpause woke after chat took everything: %+v", f.delivery.sent)
	}
}

func TestUnpauseWithNothingHeldSendsNothing(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.setPaused(true)
	f.settle(h)
	f.report(worker, domain.ReportCheckpoint, "only a checkpoint")
	f.settle(h)
	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("unpause woke with nothing held: %+v", f.delivery.sent)
	}
}

func TestPausedDoesNothingInV1(t *testing.T) {
	f := newFlow(t)
	f.mode = domain.OrchestratorModeV1
	worker := f.session(domain.KindWorker)
	f.setPaused(true)
	ask := f.report(worker, domain.ReportNeedsInput, "which region?")
	f.settle(f.healthLoop(domain.OrchestratorModeV1))
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "which region?") {
		t.Fatalf("V1 submissions = %+v, want the report delivered", f.delivery.sent)
	}
	if got := f.get(ask.ID); got.FilterReason != "" {
		t.Fatalf("V1 report filter reason = %q, want none", got.FilterReason)
	}
}
