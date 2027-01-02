package orchestratorevent

import (
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	reportsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/report"
)

// These tests cover the coordinator/worker proposal for Orchestrator V2: reports are done,
// blocked or waiting; one silent note per idle stretch; and the connector filter's rules.

func (f *flow) v2report(in reportsvc.CreateInput) domain.ReportRecord {
	f.t.Helper()
	rec, err := f.tryV2Report(in)
	if err != nil {
		f.t.Fatal(err)
	}
	return rec
}

func (f *flow) tryV2Report(in reportsvc.CreateInput) (domain.ReportRecord, error) {
	f.t.Helper()
	f.now = f.now.Add(time.Second)
	rec, err := f.v2reports.Create(f.ctx, in)
	if err != nil {
		return rec, err
	}
	return f.get(rec.ID), nil
}

func TestV2ReportsAreDoneBlockedOrWaiting(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	for name, in := range map[string]reportsvc.CreateInput{
		"free-form text": {SessionID: worker, Message: "made progress"},
		"outputs only":   {SessionID: worker, Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputArtifact, Reference: "/tmp/a.html"}}},
	} {
		if _, err := f.tryV2Report(in); !hasCode(err, "REPORT_STATE_REQUIRED") {
			t.Errorf("%s: err = %v, want REPORT_STATE_REQUIRED", name, err)
		}
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportCheckpoint, Note: "tests pass"}); !hasCode(err, "REPORT_CHECKPOINT_REMOVED") {
		t.Errorf("checkpoint: err = %v, want REPORT_CHECKPOINT_REMOVED", err)
	}
	for _, state := range []domain.ReportState{domain.ReportNeedsInput, domain.ReportStuck, domain.ReportBlocked} {
		got := f.v2report(reportsvc.CreateInput{SessionID: f.session(domain.KindWorker), State: state, Note: "which region? " + string(state)})
		if got.State != domain.ReportBlocked || got.FilterDecision != domain.ReportFilterWake {
			t.Errorf("%s stored as %s (%s), want blocked waking", state, got.State, got.FilterDecision)
		}
	}
	reports, err := f.store.ListReportsBySession(f.ctx, worker)
	if err != nil || len(reports) != 0 {
		t.Fatalf("refused reports were stored: %+v %v", reports, err)
	}
}

func TestV1KeepsItsReportsAndReadsBlockedAsNeedsInput(t *testing.T) {
	f := newFlow(t)
	f.mode = domain.OrchestratorModeV1
	worker := f.session(domain.KindWorker)
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportCheckpoint, Note: "tests pass"}); err != nil {
		t.Fatalf("V1 checkpoint: %v", err)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: worker, Message: "free-form"}); err != nil {
		t.Fatalf("V1 free-form: %v", err)
	}
	got := f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportBlocked, Note: "which region?"})
	if got.State != domain.ReportNeedsInput {
		t.Fatalf("V1 blocked stored as %s, want needs_input", got.State)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportWaiting, Note: "CI", WaitingFor: 30 * time.Minute}); !hasCode(err, "REPORT_WAITING_FOR_INVALID") {
		t.Fatalf("V1 --for: err = %v, want REPORT_WAITING_FOR_INVALID", err)
	}
}

// V2 report rules cover only an orchestrator's workers, as the worker prompt and guard do: a standalone
// worker in a V2 install, or a worker started by another worker, keeps every report it is taught.
func TestV2ReportRulesCoverOnlyAnOrchestratorsWorkers(t *testing.T) {
	f := newFlow(t)
	f.noOrchestrator = true
	standalone := f.session(domain.KindWorker)
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: standalone, State: domain.ReportCheckpoint, Note: "tests pass"}); err != nil {
		t.Fatalf("standalone checkpoint: %v", err)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: standalone, Message: "free-form"}); err != nil {
		t.Fatalf("standalone free-form: %v", err)
	}
	if got := f.v2report(reportsvc.CreateInput{SessionID: standalone, State: domain.ReportNeedsInput, Note: "which region?"}); got.State != domain.ReportNeedsInput {
		t.Fatalf("standalone needs_input stored as %s", got.State)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: standalone, State: domain.ReportWaiting, Note: "CI", WaitingFor: time.Hour}); !hasCode(err, "REPORT_WAITING_FOR_INVALID") {
		t.Fatalf("standalone --for: err = %v, want REPORT_WAITING_FOR_INVALID", err)
	}
	mine := f.userWorker()
	if got := f.v2report(reportsvc.CreateInput{SessionID: mine, State: domain.ReportWaiting, Note: "CI", WaitingFor: time.Hour}); got.State != domain.ReportWaiting {
		t.Fatalf("user-started --for with no orchestrator stored as %s", got.State)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: mine, State: domain.ReportCheckpoint, Note: "tests pass"}); !hasCode(err, "REPORT_CHECKPOINT_REMOVED") {
		t.Fatalf("user-started checkpoint with no orchestrator: err = %v, want REPORT_CHECKPOINT_REMOVED", err)
	}
	f.noOrchestrator = false
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: standalone, State: domain.ReportCheckpoint, Note: "tests pass"}); !hasCode(err, "REPORT_CHECKPOINT_REMOVED") {
		t.Fatalf("orchestrated checkpoint: err = %v, want REPORT_CHECKPOINT_REMOVED", err)
	}
}

func TestWaitingForIsStoredAndBounded(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	got := f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportWaiting, Note: "CI running", WaitingFor: 30 * time.Minute})
	if want := got.CreatedAt.Add(30 * time.Minute); !got.WaitingUntil().Equal(want) || got.FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("waiting = until %v (%s), want until %v riding along", got.WaitingUntil(), got.FilterDecision, want)
	}
	for name, in := range map[string]reportsvc.CreateInput{
		"with done":   {SessionID: worker, State: domain.ReportDone, Note: "x", WaitingFor: time.Hour},
		"too short":   {SessionID: worker, State: domain.ReportWaiting, Note: "x", WaitingFor: 10 * time.Second},
		"too long":    {SessionID: worker, State: domain.ReportWaiting, Note: "x", WaitingFor: 25 * time.Hour},
		"is negative": {SessionID: worker, State: domain.ReportWaiting, Note: "x", WaitingFor: -time.Minute},
	} {
		if _, err := f.tryV2Report(in); !hasCode(err, "REPORT_WAITING_FOR_INVALID") {
			t.Errorf("%s: err = %v, want REPORT_WAITING_FOR_INVALID", name, err)
		}
	}
}

func TestDoneWithFollowUpClosesTheRelatedFollowUp(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	timer, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, Delay: time.Hour, State: string(domain.ReportBlocked), Instruction: "check the deploy"})
	if err != nil {
		t.Fatal(err)
	}
	got := f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportDone, Note: "deployed", FollowUpID: timer.ID})
	if fu := f.followUp(timer.ID); fu.Status == domain.FollowUpOpen {
		t.Fatalf("timer = %s after --done --follow-up, want closed", fu.Status)
	}
	if got.FilterDecision != domain.ReportFilterWake || got.FilterReason != domain.ReportReasonTimerSatisfied {
		t.Fatalf("report = %s (%s), want a wake for the closed timer", got.FilterDecision, got.FilterReason)
	}

	other := f.session(domain.KindWorker)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: other, State: string(domain.ReportBlocked), Instruction: "answer it"})
	if err != nil {
		t.Fatal(err)
	}
	f.v2report(reportsvc.CreateInput{SessionID: other, State: domain.ReportDone, Note: "no question after all", FollowUpID: watch.ID})
	if fu := f.followUp(watch.ID); fu.Status != domain.FollowUpFired {
		t.Fatalf("blocked watch named by --follow-up = %s, want fired", fu.Status)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportDone, Note: "again", FollowUpID: timer.ID}); !hasCode(err, "FOLLOW_UP_NOT_OPEN") {
		t.Fatalf("closed follow-up: err = %v, want FOLLOW_UP_NOT_OPEN", err)
	}
}

// A blocked report that names a timer closes only that timer, not another watch on the same worker.
func TestNamedTimerClosesAndLeavesAMatchingWatchOpen(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	timer, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, Delay: time.Hour, State: string(domain.ReportBlocked), Instruction: "check the deploy"})
	if err != nil {
		t.Fatal(err)
	}
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: string(domain.ReportNeedsInput), Instruction: "answer it"})
	if err != nil {
		t.Fatal(err)
	}
	got := f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportBlocked, Note: "which region?", FollowUpID: timer.ID})
	if fu := f.followUp(timer.ID); fu.Status != domain.FollowUpFired {
		t.Fatalf("named timer = %s, want fired", fu.Status)
	}
	if fu := f.followUp(watch.ID); fu.Status != domain.FollowUpOpen {
		t.Fatalf("other watch = %s, want open", fu.Status)
	}
	if got.FilterDecision != domain.ReportFilterWake || got.FilterReason != domain.ReportReasonTimerSatisfied {
		t.Fatalf("report = %s (%s), want a timer wake", got.FilterDecision, got.FilterReason)
	}
}

// A report for a parent worker never reaches the orchestrator, so it cannot answer the orchestrator's follow-up.
func TestFollowUpIsRefusedOnAReportForAParent(t *testing.T) {
	f := newFlow(t)
	parent := f.session(domain.KindWorker)
	child := f.childWorker(parent)
	timer, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: child, Delay: time.Hour, State: string(domain.ReportBlocked), Instruction: "check it"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: child, State: domain.ReportDone, Note: "done", FollowUpID: timer.ID}); !hasCode(err, "REPORT_FOLLOW_UP_TARGET") {
		t.Fatalf("err = %v, want REPORT_FOLLOW_UP_TARGET", err)
	}
	if fu := f.followUp(timer.ID); fu.Status != domain.FollowUpOpen {
		t.Fatalf("timer = %s after a refused report, want open", fu.Status)
	}
}

func TestBlockedWatchMatchesLegacyNeedsInputWatch(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: string(domain.ReportNeedsInput), Instruction: "answer it"})
	if err != nil {
		t.Fatal(err)
	}
	f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportBlocked, Note: "which region?"})
	if fu := f.followUp(watch.ID); fu.Status != domain.FollowUpFired {
		t.Fatalf("needs_input watch = %s after a blocked report, want fired", fu.Status)
	}
}

func TestSilentNoteOncePerIdleStretch(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.turn(worker, f.now, f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 1 {
		t.Fatalf("silent reports = %d, want 1", len(got))
	}
	// A later turn ends without a report while the worker is still in the same idle stretch.
	f.turn(worker, f.now, f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(h)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 1 {
		t.Fatalf("silent reports = %d after a second quiet turn, want still 1", len(got))
	}
	// The user writes to it: a new stretch starts.
	if _, err := f.store.RecordSessionLatestUserPrompt(f.ctx, worker, "keep going", f.now); err != nil {
		t.Fatal(err)
	}
	f.turn(worker, f.now.Add(time.Second), f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 2 {
		t.Fatalf("silent reports = %d after the user wrote, want 2", len(got))
	}
	// A report ends the stretch too.
	f.report(worker, domain.ReportWaiting, "CI running")
	f.turn(worker, f.now.Add(time.Second), f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 3 {
		t.Fatalf("silent reports = %d after the worker reported, want 3", len(got))
	}
	for _, r := range f.silentReports(worker) {
		// An undelivered note is merged into a later report (superseded) or an earlier same note (repeat).
		superseded := r.FilterDecision == domain.ReportFilterHold &&
			(strings.HasPrefix(r.FilterReason, "superseded by ") || strings.HasPrefix(r.FilterReason, "repeat of "))
		if r.FilterDecision != domain.ReportFilterRideAlong && !superseded {
			t.Fatalf("silent note %s = %s (%s), want ride_along by default", r.ID, r.FilterDecision, r.FilterReason)
		}
	}
}

func TestWaitingPastItsDurationIsFlaggedOnce(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	start := f.now
	f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportWaiting, Note: "CI running", WaitingFor: 30 * time.Minute})
	f.turn(worker, start, f.now.Add(time.Second))
	f.now = start.Add(20 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 0 {
		t.Fatalf("flagged before the wait was over: %+v", got)
	}
	f.now = start.Add(35 * time.Minute)
	f.tick(h)
	f.tick(h)
	got := f.silentReports(worker)
	if len(got) != 1 || !strings.Contains(got[0].Note, "waiting on CI running for about 30m") {
		t.Fatalf("overdue notes = %+v, want one naming the wait", got)
	}
	f.now = f.now.Add(time.Hour)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 1 {
		t.Fatalf("overdue notes = %d an hour later, want still 1", len(got))
	}
}

// A short wait runs on its own clock, not after the ten-minute silent-stop grace.
func TestShortWaitIsFlaggedBeforeTheSilentGrace(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	start := f.now
	f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportWaiting, Note: "a deploy", WaitingFor: 2 * time.Minute})
	f.turn(worker, start, f.now.Add(time.Second))
	f.now = start.Add(time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 0 {
		t.Fatalf("flagged before the wait was over: %+v", got)
	}
	f.now = start.Add(3 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 1 || !strings.Contains(got[0].Note, "for about 2m") {
		t.Fatalf("overdue notes three minutes in = %+v, want one", got)
	}
}

// New work from the orchestrator starts a new idle stretch, like a message from the user.
func TestOrchestratorAssignmentStartsANewIdleStretch(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.turn(worker, f.now, f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 1 {
		t.Fatalf("silent reports = %d, want 1", len(got))
	}
	sessions, err := f.store.ListSessions(f.ctx, "proj")
	if err != nil {
		t.Fatal(err)
	}
	var orchestrator domain.SessionID
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator {
			orchestrator = rec.ID
		}
	}
	f.now = f.now.Add(time.Second)
	if err := f.store.RecordSessionInteraction(f.ctx, worker, string(orchestrator), f.now); err != nil {
		t.Fatal(err)
	}
	f.turn(worker, f.now.Add(time.Second), f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 2 {
		t.Fatalf("silent reports = %d after the orchestrator sent new work, want 2", len(got))
	}
}

func TestWaitingWithoutDurationIsNeverFlagged(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	start := f.now
	f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportWaiting, Note: "CI running"})
	f.turn(worker, start, f.now.Add(time.Second))
	f.now = start.Add(3 * time.Hour)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 0 {
		t.Fatalf("a wait with no duration was flagged: %+v", got)
	}
}

func TestShortDurationNeverPrintsNothing(t *testing.T) {
	for d, want := range map[time.Duration]string{
		0: "under 1m", 20 * time.Second: "under 1m", 45 * time.Second: "1m",
		11 * time.Minute: "11m", 2 * time.Hour: "2h", 90 * time.Minute: "1h30m",
	} {
		if got := shortDuration(d); got != want {
			t.Errorf("shortDuration(%v) = %q, want %q", d, got, want)
		}
	}
}

// Only an answer closes a follow-up: a waiting report naming one is refused and fires nothing.
func TestWaitingDoesNotCloseAFollowUp(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: string(domain.ReportDone), Instruction: "review it"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.tryV2Report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportWaiting, Note: "CI", FollowUpID: watch.ID}); !hasCode(err, "REPORT_FOLLOW_UP_STATE") {
		t.Fatalf("waiting --follow-up: err = %v, want REPORT_FOLLOW_UP_STATE", err)
	}
	if fu := f.followUp(watch.ID); fu.Status != domain.FollowUpOpen {
		t.Fatalf("done watch = %s after a refused waiting report, want open", fu.Status)
	}
	if f.followUp(watch.ID).Matches(domain.ReportRecord{SessionID: worker, State: domain.ReportWaiting, FollowUpID: watch.ID}) {
		t.Fatal("a waiting report naming the watch matched it")
	}
	f.v2report(reportsvc.CreateInput{SessionID: worker, State: domain.ReportBlocked, Note: "which region?", FollowUpID: watch.ID})
	if fu := f.followUp(watch.ID); fu.Status != domain.FollowUpFired {
		t.Fatalf("done watch = %s after a blocked answer naming it, want fired", fu.Status)
	}
}
