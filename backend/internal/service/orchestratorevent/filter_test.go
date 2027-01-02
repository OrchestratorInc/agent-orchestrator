package orchestratorevent

import (
	"cmp"
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type submission struct{ target, message, key string }

type fakeDelivery struct {
	sent     []submission
	failNext error
	err      error
	during   func()
}

func (d *fakeDelivery) Submit(_ context.Context, id domain.SessionID, message, key string) (string, error) {
	if d.during != nil {
		d.during()
	}
	if d.err != nil {
		return "", d.err
	}
	d.sent = append(d.sent, submission{string(id), message, key})
	err := d.failNext
	d.failNext = nil
	return "turn-" + strconv.Itoa(len(d.sent)), err
}

func (d *fakeDelivery) Interrupt(context.Context, domain.SessionID) error { return nil }

type flow struct {
	t    *testing.T
	ctx  context.Context
	mode domain.OrchestratorMode
	// noOrchestrator makes the project look like it has no live orchestrator, for standalone workers.
	noOrchestrator bool
	now            time.Time
	store          *sqlite.Store
	delivery       *fakeDelivery
	coordinator    *reportsvc.Coordinator
	reports        *reportsvc.Service
	// v2reports applies V2's report states (done, blocked, waiting); reports keeps V1's so older tests can send checkpoints.
	v2reports *reportsvc.Service
	filter    *Filter
	workers   []domain.SessionID
	asked     []submission
	tellErr   error
	artifacts string
}

func (f *flow) tellWorker(_ context.Context, id domain.SessionID, message string) error {
	if f.tellErr != nil {
		return f.tellErr
	}
	f.asked = append(f.asked, submission{target: string(id), message: message})
	return nil
}

func (f *flow) followUps() *FollowUps {
	return NewFollowUps(f.store, func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }, f.tellWorker, func() time.Time { return f.now })
}

func newFlow(t *testing.T) *flow {
	t.Helper()
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	f := &flow{t: t, ctx: ctx, mode: domain.OrchestratorModeV2, now: time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC), store: store, delivery: &fakeDelivery{}}
	dataDir := t.TempDir()
	f.artifacts = filepath.Join(dataDir, "artifacts")
	clock := func() time.Time { return f.now }
	mode := func(context.Context) domain.OrchestratorMode { return f.mode }
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: f.now}); err != nil {
		t.Fatal(err)
	}
	f.session(domain.KindOrchestrator)
	f.coordinator = reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{Store: store, Delivery: f.delivery, Now: clock, Held: PausedCheck(store, mode), ArtifactDir: func(id domain.SessionID) string {
		return filepath.Join(f.artifacts, string(id))
	}})
	f.filter = NewFilter(store, f.coordinator, clock)
	f.coordinator.SetEventSource(f.filter)
	router := New(Deps{
		Mode:     mode,
		Sink:     f.filter.Handle,
		V1Report: func(context.Context, domain.ReportRecord) { f.coordinator.Wake() },
	})
	sessions := sessionsvc.NewWithDeps(sessionsvc.Deps{Store: store, DataDir: dataDir, Clock: clock})
	f.reports = reportsvc.New(reportsvc.Deps{Store: store, Now: clock, OnCreated: router.ReportCreated, Serialize: f.coordinator.Exclusive, RoutineOutputs: sessions})
	f.v2reports = reportsvc.New(reportsvc.Deps{Store: store, Now: clock, OnCreated: router.ReportCreated, Serialize: f.coordinator.Exclusive, Mode: mode, RoutineOutputs: sessions,
		Orchestrated: func(context.Context, domain.ProjectID) bool { return !f.noOrchestrator }})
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
		f.brief(rec.ID)
	}
	return rec.ID
}

// brief opens a worker's chat with a finished turn its orchestrator started.
func (f *flow) brief(worker domain.SessionID) {
	f.t.Helper()
	chat, err := f.store.CreateConversation(f.ctx, "conv-"+string(worker), domain.ConversationScopeSession, "proj", worker, f.now)
	if err != nil {
		f.t.Fatal(err)
	}
	f.chatTurn(chat.ID, worker, "brief-"+string(worker), domain.ConversationMessage{Origin: domain.MessageOriginAutomation, SenderSessionID: string(f.orchestratorID())})
	if err := f.store.SettleTurn(f.ctx, chat.ID, "p-brief-"+string(worker), domain.TurnStateCompleted, "", f.now); err != nil {
		f.t.Fatal(err)
	}
}

func (f *flow) chatTurn(conversation string, id domain.SessionID, turn string, msg domain.ConversationMessage) {
	f.t.Helper()
	msg.ID, msg.ClientMessageID = "m-"+turn, cmp.Or(msg.ClientMessageID, "client-"+turn)
	msg.Role, msg.Text = domain.MessageRoleUser, "text"
	if _, err := f.store.AppendUserMessage(f.ctx, conversation, id, "gen", msg, turn, f.now); err != nil {
		f.t.Fatal(err)
	}
	if err := f.store.BindTurnToProvider(f.ctx, turn, "p-"+turn, f.now); err != nil {
		f.t.Fatal(err)
	}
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

func (f *flow) afterGather() {
	f.t.Helper()
	f.now = f.now.Add(domain.WakeGatherWindow)
	f.runDue()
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
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke inside the gather window: %+v", f.delivery.sent)
	}
	f.afterGather()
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
	f.afterGather()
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

func TestDefaultDecisionsWakeOnBlockedAndDoneAfterTheGatherWindow(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	needs := f.report(worker, domain.ReportNeedsInput, "pick one")
	if needs.FilterDecision != domain.ReportFilterWake || !needs.AvailableAt.Equal(needs.CreatedAt.Add(domain.WakeGatherWindow)) {
		t.Fatalf("needs_input = %s at %v", needs.FilterDecision, needs.AvailableAt)
	}
	blocked := f.v2report(reportsvc.CreateInput{SessionID: f.session(domain.KindWorker), State: domain.ReportBlocked, Note: "which region?"})
	if blocked.FilterDecision != domain.ReportFilterWake || blocked.FilterReason != domain.ReportReasonGather || !blocked.AvailableAt.Equal(blocked.CreatedAt.Add(domain.WakeGatherWindow)) {
		t.Fatalf("blocked = %s (%s) at %v, want a wake after the gather window", blocked.FilterDecision, blocked.FilterReason, blocked.AvailableAt)
	}
	done := f.report(f.session(domain.KindWorker), domain.ReportDone, "merged")
	if done.FilterDecision != domain.ReportFilterWake || !done.AvailableAt.Equal(done.CreatedAt.Add(domain.WakeGatherWindow)) {
		t.Fatalf("done = %s at %v, want a wake after the gather window by default", done.FilterDecision, done.AvailableAt)
	}
	waiting := f.report(f.session(domain.KindWorker), domain.ReportWaiting, "CI running")
	if waiting.FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("waiting = %s, want ride_along: it never wakes", waiting.FilterDecision)
	}
}

func TestBlockedAndDoneWakeTogetherAfterTwentySeconds(t *testing.T) {
	f := newFlow(t)
	f.report(f.session(domain.KindWorker), domain.ReportDone, "merged the docs PR")
	f.now = f.now.Add(5 * time.Second)
	f.v2report(reportsvc.CreateInput{SessionID: f.session(domain.KindWorker), State: domain.ReportBlocked, Note: "which region?"})
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke inside the gather window: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(domain.WakeGatherWindow)
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "merged the docs PR") || !strings.Contains(f.delivery.sent[0].message, "which region?") {
		t.Fatalf("submissions = %+v, want one wake with both reports", f.delivery.sent)
	}
}

func TestDoneReportsLogSettingWaitsForTheNextWake(t *testing.T) {
	f := newFlow(t)
	f.setDoneReports(domain.DoneReportsLog)
	done := f.report(f.session(domain.KindWorker), domain.ReportDone, "merged")
	if done.FilterDecision != domain.ReportFilterRideAlong || !done.AvailableAt.After(done.CreatedAt.Add(RideAlongLimit)) {
		t.Fatalf("done = %s at %v, want ride_along with doneReports log", done.FilterDecision, done.AvailableAt)
	}
}

func TestWaitingDoneDoesNotStartTheSettleFlushOrGetReplaced(t *testing.T) {
	f := newFlow(t)
	f.setDoneReports(domain.DoneReportsLog)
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

func hasCode(err error, code string) bool {
	var apiErr *apierr.Error
	return errors.As(err, &apiErr) && apiErr.Code == code
}

func (f *flow) orchestratorID() domain.SessionID {
	f.t.Helper()
	recs, err := f.store.ListSessions(f.ctx, "proj")
	if err != nil {
		f.t.Fatal(err)
	}
	for _, rec := range recs {
		if rec.Kind == domain.KindOrchestrator {
			return rec.ID
		}
	}
	f.t.Fatal("no orchestrator")
	return ""
}

func (f *flow) confirm(worker domain.SessionID, followUpID, note string) (domain.ReportRecord, error) {
	f.t.Helper()
	f.now = f.now.Add(time.Second)
	rec, err := f.reports.Create(f.ctx, reportsvc.CreateInput{SessionID: worker, State: domain.ReportCheckpoint, Note: note, FollowUpID: followUpID})
	if err != nil {
		return rec, err
	}
	return f.get(rec.ID), nil
}

func TestDoneWatchWakesAtOnceAndCarriesItsInstruction(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "review the schema"})
	if err != nil {
		t.Fatal(err)
	}
	if len(f.asked) != 0 || !watch.DueAt.IsZero() {
		t.Fatalf("a done watch asked the worker (%+v) or got a timeout (%v)", f.asked, watch.DueAt)
	}
	f.report(worker, domain.ReportCheckpoint, "not what the watch waits for")
	done := f.report(worker, domain.ReportDone, "schema merged")
	if done.FilterDecision != domain.ReportFilterWake || !done.AvailableAt.Equal(f.now) {
		t.Fatalf("watched done = %s at %v, want wake now", done.FilterDecision, done.AvailableAt)
	}
	got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, watch.ID)
	if err != nil || got.Status != domain.FollowUpFired || got.FiredReportID != done.ID {
		t.Fatalf("watch = %+v, %v", got, err)
	}
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "Your follow-up for this: review the schema") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
}

func TestConditionalWatchAsksTheWorkerAndFiresOnlyOnItsID(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "checkpoint", Instruction: "CI passes on your PR"})
	if err != nil {
		t.Fatal(err)
	}
	if !watch.DueAt.Equal(f.now.Add(domain.DefaultWatchTimeout)) {
		t.Fatalf("timeout = %v, want the 2h default", watch.DueAt)
	}
	if len(f.asked) != 1 || f.asked[0].target != string(worker) {
		t.Fatalf("worker messages = %+v", f.asked)
	}
	for _, want := range []string{"CI passes on your PR", "--follow-up " + watch.ID, "expires in 2h."} {
		if !strings.Contains(f.asked[0].message, want) {
			t.Fatalf("worker message is missing %q:\n%s", want, f.asked[0].message)
		}
	}

	plain := f.report(worker, domain.ReportCheckpoint, "writing tests")
	if plain.FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("plain checkpoint = %s, want ride_along", plain.FilterDecision)
	}
	if got, _, _ := f.store.GetOrchestratorFollowUp(f.ctx, watch.ID); got.Status != domain.FollowUpOpen {
		t.Fatalf("a plain checkpoint used up the watch: %+v", got)
	}

	confirmed, err := f.confirm(worker, watch.ID, "CI is green")
	if err != nil {
		t.Fatal(err)
	}
	if confirmed.FilterDecision != domain.ReportFilterWake || confirmed.FollowUpID != watch.ID {
		t.Fatalf("confirming report = %+v", confirmed)
	}
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "CI is green\nYou asked to be woken when: CI passes on your PR") || !strings.Contains(msg, "writing tests") {
		t.Fatalf("wake:\n%s", msg)
	}
}

func TestFollowUpReportMustAnswerAnOpenWatchForThisWorker(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	other := f.session(domain.KindWorker)
	svc := f.followUps()
	watch, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "any", Instruction: "the migration runs"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "merge"})
	if err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct {
		worker domain.SessionID
		id     string
		code   string
	}{
		"another worker": {other, watch.ID, "FOLLOW_UP_NOT_FOR_WORKER"},
		"unknown id":     {worker, "fu_nope", "FOLLOW_UP_NOT_FOR_WORKER"},
	} {
		if _, err := f.confirm(tc.worker, tc.id, "x"); !hasCode(err, tc.code) {
			t.Errorf("%s: err = %v, want %s", name, err, tc.code)
		}
	}
	if _, err := f.confirm(worker, watch.ID, "it runs"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.confirm(worker, watch.ID, "it runs again"); !hasCode(err, "FOLLOW_UP_NOT_OPEN") {
		t.Fatalf("second confirm err = %v, want FOLLOW_UP_NOT_OPEN", err)
	}
}

func TestWatchIsNotSetWhenTheWorkerCannotBeAsked(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.tellErr = errors.New("session exited")
	svc := f.followUps()
	if _, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "checkpoint", Instruction: "CI passes"}); !hasCode(err, "FOLLOW_UP_WORKER_UNREACHABLE") {
		t.Fatalf("err = %v, want FOLLOW_UP_WORKER_UNREACHABLE", err)
	}
	if open, err := svc.List(f.ctx, f.orchestratorID(), false); err != nil || len(open) != 0 {
		t.Fatalf("open after a failed ask = %+v, %v", open, err)
	}
}

func TestEventsWakeWithRideAlongReports(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.report(worker, domain.ReportCheckpoint, "halfway")
	timer, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{ID: "fu_t", ProjectID: "proj", Kind: domain.FollowUpTimer, Instruction: "check CI", CreatedAt: f.now, DueAt: f.now})
	if err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(40 * time.Minute)
	if err := f.filter.Handle(f.ctx, domain.FollowUpDueEvent(timer, f.now)); err != nil {
		t.Fatal(err)
	}
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "fu_t is due: check CI") || !strings.Contains(msg, "halfway") {
		t.Fatalf("timer wake:\n%s", msg)
	}
	pending, err := f.store.ListPendingReportsBySession(f.ctx, worker)
	if err != nil || len(pending) != 0 {
		t.Fatalf("pending after the wake = %+v, %v", pending, err)
	}
}

func TestFollowUpRemembersTheTurnsThatSetAndFiredIt(t *testing.T) {
	f := newFlow(t)
	orchestrator := f.orchestratorID()
	if _, err := f.store.CreateConversation(f.ctx, "conv_o", domain.ConversationScopeProject, "proj", orchestrator, f.now); err != nil {
		t.Fatal(err)
	}
	if err := f.store.AdoptProviderTurn(f.ctx, "conv_o", orchestrator, "gen", "turn-setup", "p1", f.now); err != nil {
		t.Fatal(err)
	}
	svc := f.followUps()
	timer, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: orchestrator, Delay: time.Minute, User: true, Instruction: "remind me about the release"})
	if err != nil || timer.CreatedTurnID != "turn-setup" {
		t.Fatalf("created = %+v, %v; want the running turn", timer, err)
	}
	f.now = f.now.Add(2 * time.Minute)
	if err := f.filter.Handle(f.ctx, domain.FollowUpDueEvent(timer, f.now)); err != nil {
		t.Fatal(err)
	}
	listed, err := svc.ListProject(f.ctx, "proj")
	if err != nil || len(listed) != 1 || listed[0].Status != domain.FollowUpFired || listed[0].FiredTurnID != "turn-"+strconv.Itoa(len(f.delivery.sent)) {
		t.Fatalf("listed = %+v, %v; want it fired into the delivered turn", listed, err)
	}
	worker := f.session(domain.KindWorker)
	watch, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: orchestrator, WorkerID: worker, State: "done", Timeout: time.Hour, Instruction: "review it"})
	if err != nil {
		t.Fatal(err)
	}
	f.report(worker, domain.ReportDone, "merged")
	f.runDue()
	turn := "turn-" + strconv.Itoa(len(f.delivery.sent))
	if listed, err = svc.ListProject(f.ctx, "proj"); err != nil || len(listed) != 2 || listed[1].ID != watch.ID || listed[1].FiredTurnID != turn || turn == listed[0].FiredTurnID {
		t.Fatalf("listed = %+v, %v; want the watch fired into its report's turn %s", listed, err, turn)
	}
	f.now = f.now.Add(FiredFollowUpShown + time.Hour)
	if listed, err := svc.ListProject(f.ctx, "proj"); err != nil || len(listed) != 0 {
		t.Fatalf("listed long after = %+v, %v", listed, err)
	}
}

func TestTheUserSeesOnlyFollowUpsTheOrchestratorDidNotSetForItself(t *testing.T) {
	f := newFlow(t)
	orchestrator := f.orchestratorID()
	if _, err := f.store.CreateConversation(f.ctx, "conv_o", domain.ConversationScopeProject, "proj", orchestrator, f.now); err != nil {
		t.Fatal(err)
	}
	if err := f.store.AdoptProviderTurn(f.ctx, "conv_o", orchestrator, "gen", "turn-user", "p1", f.now); err != nil {
		t.Fatal(err)
	}
	worker := f.session(domain.KindWorker)
	svc := f.followUps()
	set := func(by domain.FollowUpRequester, in CreateFollowUpInput) domain.OrchestratorFollowUp {
		t.Helper()
		in.SessionID, in.RequestedBy = orchestrator, by
		fu, err := svc.Create(f.ctx, in)
		if err != nil || fu.CreatedTurnID != "turn-user" || fu.RequestedBy != by {
			t.Fatalf("created = %+v, %v; want %q in the user's turn", fu, err, by)
		}
		return fu
	}
	own := set(domain.FollowUpRequestedByOrchestrator, CreateFollowUpInput{Delay: 2 * time.Hour, WorkerID: worker, State: "done", Instruction: "check the claimed PRs"})
	ownWatch := set(domain.FollowUpRequestedByOrchestrator, CreateFollowUpInput{WorkerID: worker, State: "blocked", Instruction: "unblock it"})
	asked := set(domain.FollowUpRequestedByUser, CreateFollowUpInput{Delay: 2 * time.Hour, Instruction: "remind the user to debug this"})
	dropped := set(domain.FollowUpRequestedByUser, CreateFollowUpInput{Delay: 3 * time.Hour, Instruction: "another reminder"})
	unknown := set("", CreateFollowUpInput{Delay: 4 * time.Hour, Instruction: "from an older CLI"})
	if _, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: orchestrator, Delay: time.Hour, Instruction: "x", RequestedBy: "worker"}); err == nil {
		t.Fatal("an unknown requester was accepted")
	}
	shown := func(want ...string) {
		t.Helper()
		listed, err := svc.ListProject(f.ctx, "proj")
		var got []string
		for _, fu := range listed {
			got = append(got, fu.ID)
		}
		if slices.Sort(got); err != nil || !slices.Equal(got, slices.Sorted(slices.Values(want))) {
			t.Fatalf("shown = %v, %v; want %v", got, err, want)
		}
	}
	shown(asked.ID, dropped.ID, unknown.ID)
	if all, err := svc.List(f.ctx, orchestrator, false); err != nil || len(all) != 5 {
		t.Fatalf("the orchestrator lists %d, %v; want all 5", len(all), err)
	}
	if _, err := svc.CancelProject(f.ctx, "proj", dropped.ID); err != nil {
		t.Fatal(err)
	}
	shown(asked.ID, unknown.ID)

	f.now = f.now.Add(2*time.Hour + time.Minute)
	if err := f.filter.Handle(f.ctx, domain.FollowUpDueEvent(own, f.now)); err != nil {
		t.Fatal(err)
	}
	f.report(worker, domain.ReportStuck, "need a key")
	f.runDue()
	for _, fu := range []domain.OrchestratorFollowUp{own, asked, ownWatch} {
		if got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, fu.ID); err != nil || got.Status != domain.FollowUpFired || got.FiredTurnID == "" {
			t.Errorf("%q = %+v, %v; want it fired into a turn", fu.Instruction, got, err)
		}
		if !slices.ContainsFunc(f.delivery.sent, func(s submission) bool { return strings.Contains(s.message, fu.Instruction) }) {
			t.Errorf("no wake carried %q", fu.Instruction)
		}
	}
	shown(asked.ID, unknown.ID)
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
	svc := NewFollowUps(f.store, func(context.Context) domain.OrchestratorMode { return mode }, f.tellWorker, func() time.Time { return f.now })
	timer := CreateFollowUpInput{SessionID: orchestrator, Delay: time.Hour, Instruction: "check CI"}
	if _, err := svc.Create(f.ctx, timer); err == nil {
		t.Fatal("V1 set a follow-up")
	}
	mode = domain.OrchestratorModeV2
	for name, in := range map[string]CreateFollowUpInput{
		"from a worker":          {SessionID: worker, Delay: time.Hour, Instruction: "x"},
		"watch another project":  {SessionID: orchestrator, WorkerID: stranger.ID, State: "done", Instruction: "x"},
		"timer with a condition": {SessionID: orchestrator, Delay: time.Hour, WorkerID: worker, State: "checkpoint", Instruction: "x"},
		"timer state, no worker": {SessionID: orchestrator, Delay: time.Hour, State: "done", Instruction: "x"},
		"unknown state":          {SessionID: orchestrator, WorkerID: worker, State: "working", Instruction: "x"},
		"too far":                {SessionID: orchestrator, Delay: MaxFollowUpDelay + time.Hour, Instruction: "x"},
		"timeout on a timer":     {SessionID: orchestrator, Delay: time.Hour, Timeout: time.Hour, Instruction: "x"},
		"timeout too long":       {SessionID: orchestrator, WorkerID: worker, State: "done", Timeout: MaxFollowUpDelay + time.Hour, Instruction: "x"},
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

func (f *flow) deliveredStuck(worker domain.SessionID, note string) domain.ReportRecord {
	f.t.Helper()
	first := f.report(worker, domain.ReportStuck, note)
	f.afterGather()
	if len(f.delivery.sent) != 1 {
		f.t.Fatalf("first stuck = %+v, want one wake", f.delivery.sent)
	}
	return f.get(first.ID)
}

func TestSameNoteStuckRidesAlongInsideTheCooldown(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	asker := f.session(domain.KindWorker)
	f.deliveredStuck(worker, "CI is red: TestCheckout")

	f.now = f.now.Add(3 * time.Minute)
	held := f.report(worker, domain.ReportStuck, "CI is red: TestCheckout")
	if held.FilterDecision != domain.ReportFilterRideAlong || held.RepeatCount != 2 {
		t.Fatalf("same-note stuck = %s x%d, want ride_along x2", held.FilterDecision, held.RepeatCount)
	}
	f.now = f.now.Add(3 * time.Minute)
	third := f.report(worker, domain.ReportStuck, "CI is red: TestCheckout")
	if got := f.get(third.ID); got.RepeatCount != 3 || got.DeliveryState != domain.ReportPending || got.FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("held repeat after the third = %+v, want x3 still waiting", got)
	}
	if got := f.get(held.ID); got.DeliveryState == domain.ReportPending {
		t.Fatalf("the earlier held repeat is still pending: %+v", got)
	}
	f.afterGather()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("a same-note stuck woke the orchestrator: %+v", f.delivery.sent)
	}

	f.report(asker, domain.ReportNeedsInput, "which region?")
	f.afterGather()
	if len(f.delivery.sent) != 2 || !strings.Contains(f.delivery.sent[1].message, "(repeated 3 times)\nCI is red: TestCheckout") {
		t.Fatalf("submissions = %+v, want the held repeat riding along", f.delivery.sent)
	}
}

func TestDifferentNoteStuckStillWakes(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.deliveredStuck(worker, "CI is red: TestCheckout")
	f.now = f.now.Add(3 * time.Minute)
	next := f.report(worker, domain.ReportStuck, "CI is red: TestPayment now, TestCheckout passes")
	if next.FilterDecision != domain.ReportFilterWake {
		t.Fatalf("different-note stuck = %s, want wake", next.FilterDecision)
	}
	f.afterGather()
	if len(f.delivery.sent) != 2 {
		t.Fatalf("submissions = %d, want a second wake", len(f.delivery.sent))
	}
}

func TestHeldStuckWakesOnceWhenTheCooldownEnds(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	first := f.deliveredStuck(worker, "deploy fails")
	f.now = f.now.Add(3 * time.Minute)
	f.report(worker, domain.ReportStuck, "deploy fails")
	f.now = f.now.Add(3 * time.Minute)
	f.report(worker, domain.ReportStuck, "deploy fails")

	f.now = first.AcknowledgedAt.Add(StuckCooldown - time.Second)
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("woke before the cooldown ended: %+v", f.delivery.sent)
	}
	f.now = first.AcknowledgedAt.Add(StuckCooldown)
	f.runDue()
	f.now = f.now.Add(time.Minute)
	f.runDue()
	if len(f.delivery.sent) != 2 || !strings.Contains(f.delivery.sent[1].message, "(repeated 3 times)\ndeploy fails") {
		t.Fatalf("submissions = %+v, want one safety wake", f.delivery.sent)
	}
}

func TestNewerReportCancelsTheCooldownWake(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	first := f.deliveredStuck(worker, "deploy fails")
	f.now = f.now.Add(3 * time.Minute)
	f.report(worker, domain.ReportStuck, "deploy fails")
	f.now = f.now.Add(3 * time.Minute)
	f.report(worker, domain.ReportCheckpoint, "deploy fixed, rerunning")
	f.now = first.AcknowledgedAt.Add(StuckCooldown + time.Minute)
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("a held stuck woke after the worker moved on: %+v", f.delivery.sent)
	}
}

func TestGatherWindowStartsAtTheFirstEventAndDoesNotReset(t *testing.T) {
	f := newFlow(t)
	workers := []domain.SessionID{f.session(domain.KindWorker), f.session(domain.KindWorker), f.session(domain.KindWorker)}
	start := f.now.Add(time.Second)
	f.report(workers[0], domain.ReportNeedsInput, "which region?")
	f.now = start.Add(10*time.Second - time.Second)
	f.report(workers[1], domain.ReportStuck, "tests hang")
	f.now = start.Add(19*time.Second - time.Second)
	f.report(workers[2], domain.ReportNeedsInput, "which bucket?")
	f.now = start.Add(domain.WakeGatherWindow - time.Millisecond)
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke before the window ended: %+v", f.delivery.sent)
	}
	f.now = start.Add(domain.WakeGatherWindow)
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one wake 20s after the first event", f.delivery.sent)
	}
	for _, want := range []string{"which region?", "tests hang", "which bucket?"} {
		if !strings.Contains(f.delivery.sent[0].message, want) {
			t.Fatalf("wake is missing %q:\n%s", want, f.delivery.sent[0].message)
		}
	}
}

func TestNoGatherWindowWhileTheOrchestratorIsInATurn(t *testing.T) {
	f := newFlow(t)
	f.setActivity(f.orchestratorID(), domain.ActivityActive)
	needs := f.report(f.session(domain.KindWorker), domain.ReportNeedsInput, "which region?")
	if !needs.AvailableAt.Equal(needs.CreatedAt) {
		t.Fatalf("needs_input due at %v, want at once while the orchestrator is in a turn", needs.AvailableAt)
	}
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want the report queued at once", f.delivery.sent)
	}
}

func TestGatherWindowMergesNearbyWakes(t *testing.T) {
	f := newFlow(t)
	first := f.session(domain.KindWorker)
	second := f.session(domain.KindWorker)
	f.report(first, domain.ReportNeedsInput, "which region?")
	f.now = f.now.Add(5 * time.Second)
	f.report(second, domain.ReportStuck, "tests hang")
	f.now = f.now.Add(13 * time.Second)
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke inside the gather window: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(10 * time.Second)
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "which region?") || !strings.Contains(f.delivery.sent[0].message, "tests hang") {
		t.Fatalf("submissions = %+v, want one wake with both", f.delivery.sent)
	}
}

func TestStuckAfterADisarmedHoldWakesOnceTheCooldownIsOver(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	first := f.deliveredStuck(worker, "deploy fails")
	f.now = f.now.Add(3 * time.Minute)
	f.report(worker, domain.ReportStuck, "deploy fails")
	f.now = f.now.Add(3 * time.Minute)
	f.report(worker, domain.ReportCheckpoint, "deploy fixed, rerunning")
	f.now = first.AcknowledgedAt.Add(StuckCooldown + time.Minute)
	fresh := f.report(worker, domain.ReportStuck, "deploy fails")
	if fresh.DeliveryState != domain.ReportPending || fresh.FilterDecision != domain.ReportFilterWake {
		t.Fatalf("fresh stuck = %s %s, want its own wake", fresh.DeliveryState, fresh.FilterDecision)
	}
	f.afterGather()
	if len(f.delivery.sent) != 2 || !strings.Contains(f.delivery.sent[1].message, "deploy fails") {
		t.Fatalf("submissions = %+v, want a second wake", f.delivery.sent)
	}
}

func TestRepeatedReportStillFiresAWatchSetAfterTheFirst(t *testing.T) {
	f := newFlow(t)
	f.setDoneReports(domain.DoneReportsLog)
	worker := f.session(domain.KindWorker)
	f.session(domain.KindWorker)
	first := f.report(worker, domain.ReportDone, "ready")
	if first.FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("first done = %s, want ride_along", first.FilterDecision)
	}
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "merge it"})
	if err != nil {
		t.Fatal(err)
	}
	again := f.report(worker, domain.ReportDone, "ready")
	got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, watch.ID)
	if err != nil || got.Status != domain.FollowUpFired || got.FiredReportID != again.ID {
		t.Fatalf("watch = %+v, %v; want fired by the repeated report", got, err)
	}
}

func TestWatchRefusesAWorkerThatReportsToAParentWorker(t *testing.T) {
	f := newFlow(t)
	parent := f.session(domain.KindWorker)
	child := f.childWorker(parent)
	_, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: child, State: "done", Instruction: "review it"})
	if !hasCode(err, "FOLLOW_UP_WORKER_REPORTS_TO_PARENT") {
		t.Fatalf("watch on a child worker: %v", err)
	}
	if _, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: parent, State: "done", Instruction: "review it"}); err != nil {
		t.Fatalf("watch on the parent: %v", err)
	}
	if _, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: child, Delay: time.Hour, Instruction: "check it"}); err != nil {
		t.Fatalf("timer about a child worker: %v", err)
	}
}

func TestReportWhoseMessageWasCancelledNeverWakesButKeepsItsInstruction(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	if _, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "review and merge"}); err != nil {
		t.Fatal(err)
	}
	done := f.report(worker, domain.ReportDone, "merged")
	f.delivery.err = reportsvc.ErrDeliveryWithdrawn
	f.runDue()
	if got := f.get(done.ID); got.DeliveryState != domain.ReportPending || got.FilterReason != domain.ReportHeldStopped {
		t.Fatalf("done = %s %q, want set aside", got.DeliveryState, got.FilterReason)
	}
	f.delivery.err = nil
	h := f.healthLoop(domain.OrchestratorModeV2)
	for range 3 {
		f.now = f.now.Add(RideAlongLimit + 2*time.Hour)
		f.settle(h)
	}
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a cancelled message was sent again: %+v", f.delivery.sent)
	}

	repeat := f.report(worker, domain.ReportDone, "merged")
	f.report(f.session(domain.KindWorker), domain.ReportNeedsInput, "which color?")
	f.afterGather()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "review and merge") {
		t.Fatalf("submissions = %+v, want one new wake with the instruction", f.delivery.sent)
	}
	for _, id := range []string{done.ID, repeat.ID} {
		if got := f.get(id); got.DeliveredTurnID != "turn-1" {
			t.Fatalf("report %s went to %q, want the new wake", id, got.DeliveredTurnID)
		}
	}
}
