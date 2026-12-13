package orchestratorevent

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type submission struct{ target, message, key string }

type fakeDelivery struct{ sent []submission }

func (d *fakeDelivery) Submit(_ context.Context, id domain.SessionID, message, key string) (string, error) {
	d.sent = append(d.sent, submission{string(id), message, key})
	return "", nil
}

func (d *fakeDelivery) Interrupt(context.Context, domain.SessionID) error { return nil }

type flow struct {
	t           *testing.T
	ctx         context.Context
	now         time.Time
	store       *sqlite.Store
	delivery    *fakeDelivery
	coordinator *reportsvc.Coordinator
	reports     *reportsvc.Service
	filter      *Filter
	workers     []domain.SessionID
}

func newFlow(t *testing.T) *flow {
	t.Helper()
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	f := &flow{t: t, ctx: ctx, now: time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC), store: store, delivery: &fakeDelivery{}}
	clock := func() time.Time { return f.now }
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: f.now}); err != nil {
		t.Fatal(err)
	}
	f.session(domain.KindOrchestrator)
	f.coordinator = reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{Store: store, Delivery: f.delivery, Now: clock})
	f.filter = NewFilter(store, f.coordinator, clock)
	router := New(Deps{
		Mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 },
		Sink: f.filter.Handle,
	})
	f.reports = reportsvc.New(reportsvc.Deps{Store: store, Now: clock, OnCreated: router.ReportCreated})
	return f
}

func (f *flow) session(kind domain.SessionKind) domain.SessionID {
	f.t.Helper()
	rec, err := f.store.CreateSession(f.ctx, domain.SessionRecord{
		ProjectID: "proj", Kind: kind, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now}, CreatedAt: f.now, UpdatedAt: f.now,
	})
	if err != nil {
		f.t.Fatal(err)
	}
	if kind == domain.KindWorker {
		f.workers = append(f.workers, rec.ID)
	}
	return rec.ID
}

func (f *flow) report(worker domain.SessionID, state domain.ReportState, note string, outputs ...domain.ReportOutput) domain.ReportRecord {
	f.t.Helper()
	f.now = f.now.Add(time.Second)
	rec, err := f.reports.Create(f.ctx, reportsvc.CreateInput{SessionID: worker, State: state, Note: note, Outputs: outputs})
	if err != nil {
		f.t.Fatal(err)
	}
	got, ok, err := f.store.GetReport(f.ctx, rec.ID)
	if err != nil || !ok {
		f.t.Fatalf("get report %s: %v %v", rec.ID, ok, err)
	}
	return got
}

func (f *flow) get(id string) domain.ReportRecord {
	f.t.Helper()
	got, ok, err := f.store.GetReport(f.ctx, id)
	if err != nil || !ok {
		f.t.Fatalf("get report %s: %v %v", id, ok, err)
	}
	return got
}

func (f *flow) runDue() {
	f.t.Helper()
	if _, err := f.coordinator.RunDue(f.ctx); err != nil {
		f.t.Fatal(err)
	}
}

func TestCheckpointsRideAlongAndOnlyTheLatestStays(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	first := f.report(worker, domain.ReportCheckpoint, "tests written")
	withPR := f.report(worker, domain.ReportCheckpoint, "PR open", domain.ReportOutput{Kind: domain.ReportOutputPRCreated, Reference: "https://github.com/o/r/pull/1"})
	latest := f.report(worker, domain.ReportCheckpoint, "tests pass")

	if latest.FilterDecision != domain.ReportFilterRideAlong || !latest.AvailableAt.After(latest.CreatedAt.Add(RideAlongLimit)) {
		t.Fatalf("latest checkpoint = %s at %v, want ride_along after the sweep", latest.FilterDecision, latest.AvailableAt)
	}
	if got := f.get(first.ID); got.DeliveryState != domain.ReportAcknowledged || got.FilterDecision != domain.ReportFilterHold || got.FilterReason != "superseded by "+withPR.ID {
		t.Fatalf("first checkpoint = %+v, want retired as superseded", got)
	}
	if got := f.get(withPR.ID); got.DeliveryState != domain.ReportPending {
		t.Fatalf("a checkpoint with outputs was superseded: %+v", got)
	}

	f.now = f.now.Add(2 * time.Hour)
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a checkpoint woke the orchestrator on its own: %+v", f.delivery.sent)
	}

	f.report(worker, domain.ReportNeedsInput, "which API version?")
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %d, want the needs_input wake", len(f.delivery.sent))
	}
	msg := f.delivery.sent[0].message
	for _, want := range []string{"which API version?", "tests pass", "pull/1"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("wake is missing %q:\n%s", want, msg)
		}
	}
	if strings.Contains(msg, "tests written") {
		t.Fatalf("a superseded checkpoint rode along:\n%s", msg)
	}
}

func TestExactRepeatsCollapseIntoOneReport(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	first := f.report(worker, domain.ReportStuck, "CI is red")
	repeat := f.report(worker, domain.ReportStuck, "CI is red")
	f.report(worker, domain.ReportStuck, "CI is red")

	if got := f.get(first.ID); got.RepeatCount != 3 || got.FilterDecision != domain.ReportFilterWake {
		t.Fatalf("kept report = repeat %d, %s; want 3, wake", got.RepeatCount, got.FilterDecision)
	}
	if got := f.get(repeat.ID); got.DeliveryState != domain.ReportAcknowledged || got.FilterReason != "repeat of "+first.ID {
		t.Fatalf("repeat = %+v, want retired as a repeat", got)
	}
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "repeated 3 times") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
}

func (f *flow) setDoneReports(mode domain.DoneReportsMode) {
	f.t.Helper()
	project, ok, err := f.store.GetProject(f.ctx, "proj")
	if err != nil || !ok {
		f.t.Fatalf("get project: %v %v", ok, err)
	}
	project.Config.DoneReports = mode
	if err := f.store.UpsertProject(f.ctx, project); err != nil {
		f.t.Fatal(err)
	}
}

func (f *flow) childWorker(parent domain.SessionID) domain.SessionID {
	f.t.Helper()
	rec, err := f.store.CreateSession(f.ctx, domain.SessionRecord{
		ProjectID: "proj", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		ParentSessionID: parent, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now},
		CreatedAt: f.now, UpdatedAt: f.now,
	})
	if err != nil {
		f.t.Fatal(err)
	}
	return rec.ID
}

func TestDefaultDecisionsKeepUrgentAndDoneWaits(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	needs := f.report(worker, domain.ReportNeedsInput, "pick one")
	if needs.FilterDecision != domain.ReportFilterWake || !needs.AvailableAt.Equal(needs.CreatedAt) {
		t.Fatalf("needs_input = %s at %v", needs.FilterDecision, needs.AvailableAt)
	}
	done := f.report(f.session(domain.KindWorker), domain.ReportDone, "merged")
	if done.FilterDecision != domain.ReportFilterRideAlong || !done.AvailableAt.After(done.CreatedAt.Add(RideAlongLimit)) {
		t.Fatalf("done = %s at %v, want ride_along by default", done.FilterDecision, done.AvailableAt)
	}
}

func TestDoneReportsWakeSettingKeepsTheSettleWindow(t *testing.T) {
	f := newFlow(t)
	f.setDoneReports(domain.DoneReportsWake)
	done := f.report(f.session(domain.KindWorker), domain.ReportDone, "merged")
	if done.FilterDecision != domain.ReportFilterWake || !done.AvailableAt.Equal(done.CreatedAt.Add(domain.ReportSettlementWindow)) {
		t.Fatalf("done = %s at %v, want the settle window", done.FilterDecision, done.AvailableAt)
	}
}

func TestWaitingDoneDoesNotStartTheSettleFlushOrGetReplaced(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	done := f.report(worker, domain.ReportDone, "merged")
	f.report(worker, domain.ReportCheckpoint, "cleaning up")
	f.now = f.now.Add(10 * time.Minute)
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a waiting done woke the orchestrator: %+v", f.delivery.sent)
	}
	if got := f.get(done.ID); got.DeliveryState != domain.ReportPending {
		t.Fatalf("a later checkpoint replaced the done: %+v", got)
	}
}

func TestReportsToAParentWorkerKeepTheirTiming(t *testing.T) {
	f := newFlow(t)
	parent := f.session(domain.KindWorker)
	child := f.childWorker(parent)
	done := f.report(child, domain.ReportDone, "subtask merged")
	if done.TargetSessionID != parent || done.FilterDecision != "" || !done.AvailableAt.Equal(done.CreatedAt.Add(domain.ReportSettlementWindow)) {
		t.Fatalf("done to parent = target %s, %q at %v; want the parent's settle window", done.TargetSessionID, done.FilterDecision, done.AvailableAt)
	}
}

func TestEventWatchWakesAtOnceAndCarriesItsInstruction(t *testing.T) {
	f := newFlow(t)
	orchestrator := domain.SessionID("")
	if recs, err := f.store.ListSessions(f.ctx, "proj"); err == nil && len(recs) > 0 {
		orchestrator = recs[0].ID
	}
	worker := f.session(domain.KindWorker)
	watch, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_1", ProjectID: "proj", Kind: domain.FollowUpEventWatch, TargetSessionID: worker,
		MatchState: string(domain.ReportCheckpoint), Instruction: "review the schema", CreatedBySessionID: orchestrator, CreatedAt: f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.report(worker, domain.ReportDone, "not what the watch waits for")
	checkpoint := f.report(worker, domain.ReportCheckpoint, "schema drafted")
	if checkpoint.FilterDecision != domain.ReportFilterWake || !checkpoint.AvailableAt.Equal(f.now) {
		t.Fatalf("watched checkpoint = %s at %v, want wake now", checkpoint.FilterDecision, checkpoint.AvailableAt)
	}
	got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, watch.ID)
	if err != nil || got.Status != domain.FollowUpFired || got.FiredReportID != checkpoint.ID {
		t.Fatalf("watch = %+v, %v", got, err)
	}
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "Your follow-up for this: review the schema") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
}

func TestEventsWakeWithRideAlongReports(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.report(worker, domain.ReportCheckpoint, "halfway")
	quiet := f.now
	f.now = f.now.Add(40 * time.Minute)
	if err := f.filter.Handle(f.ctx, domain.WorkerSilentEvent("proj", worker, quiet, f.now)); err != nil {
		t.Fatal(err)
	}
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "no activity for 40m0s") || !strings.Contains(msg, "halfway") {
		t.Fatalf("silent wake:\n%s", msg)
	}
	pending, err := f.store.ListPendingReportsBySession(f.ctx, worker)
	if err != nil || len(pending) != 0 {
		t.Fatalf("pending after the wake = %+v, %v", pending, err)
	}
}

func TestFollowUpsBelongToV2Orchestrators(t *testing.T) {
	f := newFlow(t)
	recs, err := f.store.ListSessions(f.ctx, "proj")
	if err != nil || len(recs) != 1 {
		t.Fatalf("sessions = %+v, %v", recs, err)
	}
	orchestrator := recs[0].ID
	worker := f.session(domain.KindWorker)
	if err := f.store.UpsertProject(f.ctx, domain.ProjectRecord{ID: "other", Path: t.TempDir(), RegisteredAt: f.now}); err != nil {
		t.Fatal(err)
	}
	stranger, err := f.store.CreateSession(f.ctx, domain.SessionRecord{
		ProjectID: "other", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, CreatedAt: f.now, UpdatedAt: f.now,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now},
	})
	if err != nil {
		t.Fatal(err)
	}
	mode := domain.OrchestratorModeV1
	svc := NewFollowUps(f.store, func(context.Context) domain.OrchestratorMode { return mode }, func() time.Time { return f.now })
	timer := CreateFollowUpInput{SessionID: orchestrator, Delay: time.Hour, Instruction: "check CI"}
	if _, err := svc.Create(f.ctx, timer); err == nil {
		t.Fatal("V1 set a follow-up")
	}
	mode = domain.OrchestratorModeV2
	for name, in := range map[string]CreateFollowUpInput{
		"from a worker":         {SessionID: worker, Delay: time.Hour, Instruction: "x"},
		"watch another project": {SessionID: orchestrator, WorkerID: stranger.ID, State: "done", Instruction: "x"},
		"both delay and state":  {SessionID: orchestrator, Delay: time.Hour, WorkerID: worker, State: "done", Instruction: "x"},
		"unknown state":         {SessionID: orchestrator, WorkerID: worker, State: "working", Instruction: "x"},
		"too far":               {SessionID: orchestrator, Delay: MaxFollowUpDelay + time.Hour, Instruction: "x"},
	} {
		if _, err := svc.Create(f.ctx, in); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	created, err := svc.Create(f.ctx, timer)
	if err != nil || created.Kind != domain.FollowUpTimer || !created.DueAt.Equal(f.now.Add(time.Hour)) {
		t.Fatalf("timer = %+v, %v", created, err)
	}
	if _, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: orchestrator, WorkerID: worker, State: "any", Instruction: "look"}); err != nil {
		t.Fatal(err)
	}
	if canceled, err := svc.Cancel(f.ctx, orchestrator, created.ID); err != nil || canceled.Status != domain.FollowUpCanceled {
		t.Fatalf("cancel = %+v, %v", canceled, err)
	}
	if _, err := svc.Cancel(f.ctx, orchestrator, created.ID); err == nil {
		t.Fatal("canceled a follow-up twice")
	}
	open, err := svc.List(f.ctx, orchestrator, false)
	if err != nil || len(open) != 1 || open[0].Kind != domain.FollowUpEventWatch {
		t.Fatalf("open = %+v, %v", open, err)
	}
	if all, err := svc.List(f.ctx, orchestrator, true); err != nil || len(all) != 2 {
		t.Fatalf("all = %+v, %v", all, err)
	}
}
