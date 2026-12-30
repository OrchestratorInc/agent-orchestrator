package store_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestReportStorePersistsOutputsAndDeadlinesAcrossRestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := sqlitetest.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	want := domain.ReportRecord{
		ID: "rpt_1", SessionID: sess.ID, ProjectID: sess.ProjectID,
		Outputs: []domain.ReportOutput{
			{Kind: domain.ReportOutputArtifact, Reference: "opaque-ref", Label: "Result"},
			{Kind: domain.ReportOutputArtifact, Reference: "second"},
			{Kind: domain.ReportOutputPRCreated, Reference: "https://github.com/o/r/pull/1"},
		},
		CreatedAt: now, DeliveryState: domain.ReportPending,
		AvailableAt: now.Add(domain.ReportBatchFallback), RepeatCount: 1,
	}
	if _, err = s.CreateReport(ctx, want); err != nil {
		t.Fatal(err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = sqlite.OpenPreMigrated(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	got, ok, err := s.GetReport(ctx, want.ID)
	if err != nil || !ok {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	if got.SessionID != sess.ID || got.ProjectID != sess.ProjectID || len(got.Outputs) != 3 || got.Outputs[0].Label != "Result" || got.Outputs[1].Reference != "second" || got.Outputs[2].Kind != domain.ReportOutputPRCreated || !got.AvailableAt.Equal(want.AvailableAt) {
		t.Fatalf("got=%+v", got)
	}
	if pending, err := s.ListPendingReports(ctx, now, 10); err != nil || len(pending) != 0 {
		t.Fatalf("early pending=%+v err=%v", pending, err)
	}
	urls, err := s.ListReportedPRURLs(ctx, sess.ID)
	if err != nil || len(urls) != 1 || urls[0] != "https://github.com/o/r/pull/1" {
		t.Fatalf("reported PR URLs=%v err=%v", urls, err)
	}
	events, err := s.EventsAfter(ctx, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	var reportEvents int
	for _, event := range events {
		if event.SessionID == string(sess.ID) && event.Type == "session_updated" {
			reportEvents++
		}
	}
	if reportEvents != 1 {
		t.Fatalf("reported PR CDC events=%d, want 1", reportEvents)
	}
	pending, err := s.ListPendingReports(ctx, want.AvailableAt, 10)
	if err != nil || len(pending) != 1 || pending[0].ID != want.ID || len(pending[0].Outputs) != 3 {
		t.Fatalf("pending=%+v err=%v", pending, err)
	}
}

func TestReportStoreRejectsInvalidRecord(t *testing.T) {
	s := newTestStore(t)
	_, err := s.CreateReport(context.Background(), domain.ReportRecord{})
	if err == nil {
		t.Fatal("expected validation error")
	}
}

func TestReportStoreClaimAcknowledgeAndTokenFence(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	rec := domain.ReportRecord{ID: "rpt_lease", SessionID: sess.ID, ProjectID: sess.ProjectID, State: domain.ReportDone, Note: "done", CreatedAt: now.Add(-domain.ReportSettlementWindow), DeliveryState: domain.ReportPending, AvailableAt: now, SettlementDeadline: now, RepeatCount: 1}
	if _, err = s.CreateReport(ctx, rec); err != nil {
		t.Fatal(err)
	}
	claimed, ok, err := s.ClaimReport(ctx, rec.ID, "lease-1", now)
	if err != nil || !ok || claimed.DeliveryAttempts != 1 || claimed.DeliveryState != domain.ReportClaimed {
		t.Fatalf("claimed=%+v ok=%v err=%v", claimed, ok, err)
	}
	if _, ok, err = s.ClaimReport(ctx, rec.ID, "lease-2", now); err != nil || ok {
		t.Fatalf("second claim ok=%v err=%v", ok, err)
	}
	if _, ok, err = s.AcknowledgeReport(ctx, rec.ID, "wrong", now.Add(time.Second)); err != nil || ok {
		t.Fatalf("wrong ack ok=%v err=%v", ok, err)
	}
	acked, ok, err := s.AcknowledgeReport(ctx, rec.ID, "lease-1", now.Add(time.Second))
	if err != nil || !ok || acked.DeliveryState != domain.ReportAcknowledged {
		t.Fatalf("acked=%+v ok=%v err=%v", acked, ok, err)
	}
}

func TestReportStoreRequeuesInterruptedClaimOnRestartAndFencesOldToken(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := sqlitetest.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	rec := domain.ReportRecord{ID: "rpt_restart", SessionID: sess.ID, ProjectID: sess.ProjectID, Message: "information", CreatedAt: now.Add(-time.Hour), DeliveryState: domain.ReportPending, AvailableAt: now, RepeatCount: 1}
	if _, err = s.CreateReport(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := s.ClaimReport(ctx, rec.ID, "old-token", now); err != nil || !ok {
		t.Fatalf("claim ok=%v err=%v", ok, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	s, err = sqlite.OpenPreMigrated(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if count, err := s.RequeueClaimedReports(ctx); err != nil || count != 1 {
		t.Fatalf("restart recovery count=%d err=%v", count, err)
	}
	recovered, ok, err := s.GetReport(ctx, rec.ID)
	if err != nil || !ok || recovered.DeliveryState != domain.ReportPending || recovered.ClaimToken != "" || !recovered.ClaimedAt.IsZero() || recovered.DeliveryAttempts != 1 || !strings.Contains(recovered.LastError, "restart") {
		t.Fatalf("recovered=%+v ok=%v err=%v", recovered, ok, err)
	}
	if _, ok, err := s.AcknowledgeReport(ctx, rec.ID, "old-token", now.Add(time.Second)); err != nil || ok {
		t.Fatalf("stale acknowledge ok=%v err=%v", ok, err)
	}
	claimed, ok, err := s.ClaimReport(ctx, rec.ID, "new-token", now.Add(2*time.Second))
	if err != nil || !ok || claimed.DeliveryAttempts != 2 {
		t.Fatalf("reclaim=%+v ok=%v err=%v", claimed, ok, err)
	}
	if _, ok, err := s.AcknowledgeReport(ctx, rec.ID, "old-token", now.Add(3*time.Second)); err != nil || ok {
		t.Fatalf("old token crossed fence ok=%v err=%v", ok, err)
	}
	if _, ok, err := s.AcknowledgeReport(ctx, rec.ID, "new-token", now.Add(4*time.Second)); err != nil || !ok {
		t.Fatalf("new acknowledge ok=%v err=%v", ok, err)
	}
}

func TestReportStoreDurableBatchIdentityExcludesLaterReportsOnRetry(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	create := func(id string) {
		t.Helper()
		_, err := s.CreateReport(ctx, domain.ReportRecord{ID: id, SessionID: sess.ID, ProjectID: "ao", Message: id, CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now, RepeatCount: 1})
		if err != nil {
			t.Fatal(err)
		}
	}
	create("first")
	create("second")
	claimed, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "token-1", now)
	if err != nil || len(claimed) != 2 || claimed[0].DeliveryBatchID == "" || claimed[0].DeliveryBatchID != claimed[1].DeliveryBatchID {
		t.Fatalf("claimed = %+v, err = %v", claimed, err)
	}
	batchID := claimed[0].DeliveryBatchID
	if _, err := s.ReleaseReportBatch(ctx, "ao", "token-1", now, "accepted response lost"); err != nil {
		t.Fatal(err)
	}
	create("later")
	retried, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "token-2", now)
	if err != nil || len(retried) != 2 || retried[0].DeliveryBatchID != batchID {
		t.Fatalf("retried = %+v, err = %v", retried, err)
	}
	if _, err := s.AcknowledgeReportBatch(ctx, "ao", "token-2", now, "turn-2"); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"first": "turn-2", "second": "turn-2", "later": ""} {
		got, ok, err := s.GetReport(ctx, id)
		if err != nil || !ok || got.DeliveredTurnID != want {
			t.Fatalf("report %s delivered turn = %q (ok=%v err=%v), want %q", id, got.DeliveredTurnID, ok, err, want)
		}
	}
	next, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "token-3", now)
	if err != nil || len(next) != 1 || next[0].ID != "later" || next[0].DeliveryBatchID == batchID {
		t.Fatalf("next = %+v, err = %v", next, err)
	}
}

func TestReportStoreInterruptLimitSurvivesRestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := sqlitetest.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if acquired, _, err := s.AcquireReportInterrupt(ctx, sess.ID, now, 3*time.Minute); err != nil || !acquired {
		t.Fatalf("first acquired = %v, err = %v", acquired, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = sqlite.OpenPreMigrated(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if acquired, next, err := s.AcquireReportInterrupt(ctx, sess.ID, now.Add(2*time.Minute), 3*time.Minute); err != nil || acquired || !next.Equal(now.Add(3*time.Minute)) {
		t.Fatalf("restart acquired = %v, err = %v", acquired, err)
	}
	if acquired, _, err := s.AcquireReportInterrupt(ctx, sess.ID, now.Add(3*time.Minute), 3*time.Minute); err != nil || !acquired {
		t.Fatalf("boundary acquired = %v, err = %v", acquired, err)
	}
}

func TestReportStoreDeferredBatchYieldsScheduleToOtherProjects(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	seedProject(t, s, "other")
	refusing, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	healthy, err := s.CreateSession(ctx, sampleRecord("other"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	for _, rec := range []domain.ReportRecord{
		{ID: "rpt_refused", SessionID: refusing.ID, ProjectID: "ao", Message: "stuck", CreatedAt: now.Add(-time.Minute), DeliveryState: domain.ReportPending, AvailableAt: now.Add(-time.Minute), RepeatCount: 1},
		{ID: "rpt_waiting", SessionID: healthy.ID, ProjectID: "other", Message: "done", CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now, RepeatCount: 1},
	} {
		if _, err := s.CreateReport(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	if claimed, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "token-1", now); err != nil || len(claimed) != 1 {
		t.Fatalf("claimed = %+v, err = %v", claimed, err)
	}
	if _, err := s.DeferReportBatch(ctx, "ao", "token-1", now.Add(5*time.Second), "composer is not empty"); err != nil {
		t.Fatal(err)
	}
	next, err := s.ListPendingReportSchedule(ctx, 1)
	if err != nil || len(next) != 1 || next[0].ID != "rpt_waiting" {
		t.Fatalf("next = %+v, err = %v; the refused batch kept the front of the schedule", next, err)
	}
	refused, ok, err := s.GetReport(ctx, "rpt_refused")
	if err != nil || !ok || refused.DeliveryState != domain.ReportPending || refused.LastError != "composer is not empty" || !refused.AvailableAt.Equal(now.Add(5*time.Second)) || refused.DeliveryBatchID == "" {
		t.Fatalf("refused = %+v ok=%v err=%v", refused, ok, err)
	}
}

func TestReportStoreListsPendingReportsOfDoneProjects(t *testing.T) {
	ctx := context.Background()
	s, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	reports := []domain.ReportRecord{
		{ID: "rpt_checkpoint", State: domain.ReportCheckpoint, Note: "progress", AvailableAt: now.Add(domain.ReportBatchFallback)},
		{ID: "rpt_done", State: domain.ReportDone, Note: "finished", AvailableAt: now.Add(domain.ReportSettlementWindow), SettlementDeadline: now.Add(domain.ReportSettlementWindow)},
	}
	for _, rec := range reports {
		rec.SessionID, rec.ProjectID, rec.CreatedAt, rec.DeliveryState, rec.RepeatCount = sess.ID, sess.ProjectID, now, domain.ReportPending, 1
		if _, err := s.CreateReport(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	seedProject(t, s, "other")
	other, err := s.CreateSession(ctx, sampleRecord("other"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateReport(ctx, domain.ReportRecord{ID: "rpt_other", SessionID: other.ID, ProjectID: other.ProjectID, State: domain.ReportCheckpoint, Note: "other progress", CreatedAt: now, AvailableAt: now, DeliveryState: domain.ReportPending, RepeatCount: 1}); err != nil {
		t.Fatal(err)
	}
	done, err := s.ListPendingReportsOfDoneProjects(ctx)
	if err != nil || len(done) != 2 || done[0].ID != "rpt_done" || done[1].ID != "rpt_checkpoint" || done[0].SessionID != sess.ID {
		t.Fatalf("pending reports of done projects=%+v err=%v", done, err)
	}
	if _, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: sess.ProjectID}, "token", now); err != nil {
		t.Fatal(err)
	}
	if done, err = s.ListPendingReportsOfDoneProjects(ctx); err != nil || len(done) != 0 {
		t.Fatalf("claimed done still pending=%+v err=%v", done, err)
	}
}

func TestReportStoreFailBatchTransitionsToTerminalFailed(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	rec := domain.ReportRecord{
		ID: "rpt_fail", SessionID: sess.ID, ProjectID: "ao", Message: "checkpoint",
		CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now, RepeatCount: 1,
	}
	if _, err := s.CreateReport(ctx, rec); err != nil {
		t.Fatal(err)
	}
	claimed, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "token-fail", now)
	if err != nil || len(claimed) != 1 {
		t.Fatalf("claim = %+v err = %v", claimed, err)
	}
	count, err := s.FailReportBatch(ctx, "ao", "token-fail", now, "attempts exceeded")
	if err != nil {
		t.Fatalf("FailReportBatch: %v", err)
	}
	if count != 1 {
		t.Fatalf("failed count = %d, want 1", count)
	}
	next, err := s.ListPendingReportSchedule(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(next) != 0 {
		t.Fatalf("pending reports = %+v, want none after terminal failure", next)
	}
	failed, ok, err := s.GetReport(ctx, "rpt_fail")
	if err != nil || !ok {
		t.Fatalf("GetReport ok=%v err=%v", ok, err)
	}
	if failed.DeliveryState != domain.ReportFailed {
		t.Fatalf("delivery state = %s, want %s", failed.DeliveryState, domain.ReportFailed)
	}
	if failed.LastError != "attempts exceeded" {
		t.Fatalf("last error = %q, want 'attempts exceeded'", failed.LastError)
	}
	if failed.ClaimToken != "" || !failed.ClaimedAt.IsZero() {
		t.Fatalf("claim token = %q, claimed_at = %v, want claim released", failed.ClaimToken, failed.ClaimedAt)
	}
}

func TestReportRetryBudgetSurvivesCoordinatorAndStoreRestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := sqlitetest.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	seedProject(t, s, "ao")
	worker, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	orch := sampleRecord("ao")
	orch.Kind, orch.Mode = domain.KindOrchestrator, domain.SessionModeChat
	if _, err := s.CreateSession(ctx, orch); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if _, err := s.CreateReport(ctx, domain.ReportRecord{
		ID: "restart-budget", SessionID: worker.ID, ProjectID: "ao", Message: "checkpoint",
		CreatedAt: now, AvailableAt: now, DeliveryState: domain.ReportPending, RepeatCount: 1,
	}); err != nil {
		t.Fatal(err)
	}
	delivery := &retryBudgetDelivery{err: reportsvc.ErrOrchestratorBusy}
	newCoordinator := func() *reportsvc.Coordinator {
		return reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{
			Store: s, Delivery: delivery, Now: func() time.Time { return now },
			MaxDeliveryAttempts: 3, Expiry: -1,
		})
	}
	c := newCoordinator()
	// Busy retries must never consume the persisted unacknowledged budget.
	for i := 0; i < 3; i++ {
		if _, err := c.RunDue(ctx); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Minute)
	}
	delivery.err = reportsvc.ErrUnacknowledgedDelivery
	for i := 0; i < 2; i++ {
		if _, err := c.RunDue(ctx); !errors.Is(err, delivery.err) {
			t.Fatalf("RunDue: %v", err)
		}
		rec, ok, err := s.GetReport(ctx, "restart-budget")
		if err != nil || !ok || rec.DeliveryState != domain.ReportPending {
			t.Fatalf("before restart: report=%+v, ok=%v, err=%v", rec, ok, err)
		}
		now = rec.AvailableAt
	}
	// A stale token must not increment the durable budget or terminate the batch.
	if n, err := s.RetryUnacknowledgedReportBatch(ctx, "ao", "stale", now, 3, "stale"); err != nil || n != 0 {
		t.Fatalf("stale retry: failed=%d err=%v", n, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = sqlite.OpenPreMigrated(dir)
	if err != nil {
		t.Fatal(err)
	}
	c = newCoordinator()
	if _, err := c.RunDue(ctx); !errors.Is(err, delivery.err) {
		t.Fatalf("RunDue after restart: %v", err)
	}
	rec, ok, err := s.GetReport(ctx, "restart-budget")
	if err != nil || !ok || rec.DeliveryState != domain.ReportFailed || rec.DeliveryAttempts != 6 {
		t.Fatalf("after restart: report=%+v, ok=%v, err=%v", rec, ok, err)
	}
	if c.UndeliveredCount("ao") != 1 {
		t.Fatal("terminal transition did not record failure notice")
	}
	submissions := delivery.submissions
	if _, err := c.RunDue(ctx); err != nil {
		t.Fatal(err)
	}
	if delivery.submissions != submissions {
		t.Fatal("retried a terminal report")
	}
}

type retryBudgetDelivery struct {
	err         error
	submissions int
}

func (d *retryBudgetDelivery) Submit(context.Context, domain.SessionID, string, string) (string, error) {
	d.submissions++
	return "", d.err
}
func (*retryBudgetDelivery) Interrupt(context.Context, domain.SessionID) error { return nil }

func TestReportStoreClaimsEachTargetSessionsReportsSeparately(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	for _, rec := range []domain.ReportRecord{
		{ID: "to-orchestrator", Message: "o"},
		{ID: "to-lead", Message: "l", TargetSessionID: "lead"},
	} {
		rec.SessionID, rec.ProjectID, rec.CreatedAt, rec.DeliveryState, rec.AvailableAt, rec.RepeatCount = sess.ID, "ao", now, domain.ReportPending, now, 1
		if _, err := s.CreateReport(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	lead, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao", Target: "lead"}, "token-lead", now)
	if err != nil || len(lead) != 1 || lead[0].ID != "to-lead" || lead[0].TargetSessionID != "lead" {
		t.Fatalf("lead claim = %+v, err = %v", lead, err)
	}
	orchestrator, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "token-orch", now)
	if err != nil || len(orchestrator) != 1 || orchestrator[0].ID != "to-orchestrator" {
		t.Fatalf("orchestrator claim = %+v, err = %v", orchestrator, err)
	}
}

// The board reads each session's newest claim and newest question: a later
// message-only report hides neither, and a session that never reported is
// absent.
func TestReportStoreListsEachSessionsLatestClaim(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	quiet, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	for i, rec := range []domain.ReportRecord{
		{State: domain.ReportNeedsInput, Note: "A or B?", CreatedAt: now.Add(-4 * time.Hour)},
		{State: domain.ReportCheckpoint, Note: "half way", CreatedAt: now.Add(-3 * time.Hour)},
		{State: domain.ReportDone, Note: "shipped it", CreatedAt: now.Add(-2 * time.Hour), SettlementDeadline: now},
		{Message: "fyi", CreatedAt: now.Add(-time.Hour)},
		// Orchestrator files a silent report for a worker that stopped without
		// one: it says nothing for the worker, so it is no claim either.
		{State: domain.ReportSilent, Note: "Stopped mid-task without reporting", CreatedAt: now.Add(-30 * time.Minute)},
		// Nor is the report it files for a question the worker asked in its chat.
		{ID: "question:act_1", State: domain.ReportNeedsInput, Note: "It asks in its own chat: C or D?", CreatedAt: now.Add(-20 * time.Minute)},
	} {
		if rec.ID == "" {
			rec.ID = fmt.Sprintf("rpt_claim_%d", i)
		}
		rec.SessionID, rec.ProjectID = sess.ID, sess.ProjectID
		rec.DeliveryState, rec.AvailableAt, rec.RepeatCount = domain.ReportPending, now, 1
		if _, err := s.CreateReport(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.ListReportClaims(ctx, []domain.SessionID{sess.ID, quiet.ID})
	if err != nil {
		t.Fatal(err)
	}
	if claim := got[sess.ID].Latest; claim.State != domain.ReportDone || claim.Note != "shipped it" || !claim.CreatedAt.Equal(now.Add(-2*time.Hour)) {
		t.Fatalf("latest claim = %+v, want the done report", claim)
	}
	if hold := got[sess.ID].Hold; hold.State != domain.ReportNeedsInput || hold.Note != "A or B?" {
		t.Fatalf("hold = %+v, want the question", hold)
	}
	if _, ok := got[quiet.ID]; ok || len(got) != 1 {
		t.Fatalf("claims = %+v, want only the reporting session", got)
	}
}

// A question is answered once a person or another session messages the
// session after it. AO's own nudges and follow-ups (automation with no sender
// session) do not answer it, nor does the session's own message.
func TestReportStoreMarksAQuestionAnsweredByAPersonOrAnotherSession(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	record := sampleRecord("ao")
	record.Mode = domain.SessionModeChat
	record.Metadata.ControllerGeneration = "gen-1"
	sess, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatal(err)
	}
	asked := time.Now().UTC().Truncate(time.Second).Add(-4 * time.Hour)
	conv, err := s.CreateConversation(ctx, "conversation-ask", domain.ConversationScopeSession, sess.ProjectID, sess.ID, asked.Add(-2*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	report := func(id, note string, at time.Time) {
		t.Helper()
		rec := domain.ReportRecord{ID: id, SessionID: sess.ID, ProjectID: sess.ProjectID, State: domain.ReportNeedsInput, Note: note,
			CreatedAt: at, DeliveryState: domain.ReportPending, AvailableAt: at, RepeatCount: 1}
		if _, err := s.CreateReport(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	sent := 0
	send := func(msg domain.ConversationMessage, at time.Time) {
		t.Helper()
		sent++
		msg.ID, msg.Text = fmt.Sprintf("msg-%d", sent), "a message"
		if created, err := s.AppendUserMessage(ctx, conv.ID, sess.ID, "gen-1", msg, fmt.Sprintf("turn-%d", sent), at); err != nil || !created {
			t.Fatalf("append message: created=%v err=%v", created, err)
		}
	}
	answered := func(step string, want bool) {
		t.Helper()
		got, err := s.ListReportClaims(ctx, []domain.SessionID{sess.ID})
		if err != nil {
			t.Fatal(err)
		}
		if got[sess.ID].Answered != want {
			t.Fatalf("%s: answered = %v, want %v (claims %+v)", step, got[sess.ID].Answered, want, got[sess.ID])
		}
	}
	send(domain.ConversationMessage{Origin: domain.MessageOriginHuman}, asked.Add(-time.Hour))
	report("rpt_ask_1", "A or B?", asked)
	answered("a person's message before the question", false)
	send(domain.ConversationMessage{Origin: domain.MessageOriginAutomation}, asked.Add(time.Minute))
	answered("AO's nudge", false)
	send(domain.ConversationMessage{Origin: domain.MessageOriginAutomation, SenderSessionID: string(sess.ID)}, asked.Add(2*time.Minute))
	answered("the session's own message", false)
	send(domain.ConversationMessage{Origin: domain.MessageOriginAutomation, SenderSessionID: "ao-orchestrator"}, asked.Add(3*time.Minute))
	answered("its orchestrator's message", true)

	report("rpt_ask_2", "C or D?", asked.Add(time.Hour))
	answered("a new question", false)
	send(domain.ConversationMessage{Origin: domain.MessageOriginHuman}, asked.Add(2*time.Hour))
	answered("a person's message", true)

	// Its orchestrator's message was queued while the agent was busy, and the
	// agent asked before it was delivered: the message answers it once it
	// reaches the agent.
	send(domain.ConversationMessage{Origin: domain.MessageOriginAutomation, SenderSessionID: "ao-orchestrator"}, asked.Add(3*time.Hour-time.Minute))
	report("rpt_ask_3", "E or F?", asked.Add(3*time.Hour))
	answered("a message still queued from before the question", false)
	if err := s.SettleTurnByID(ctx, fmt.Sprintf("turn-%d", sent), domain.TurnStateCompleted, "", asked.Add(3*time.Hour+time.Minute)); err != nil {
		t.Fatal(err)
	}
	answered("the queued message delivered after the question", true)
}

// immybot-268 asked Darren to choose A, B or C. Two weeks later its
// coordinator, restarting, nudged all 51 agents in the same minute; that
// broadcast answered nothing, so the question stays open. A message the
// coordinator then sends 268 alone answers it.
func TestReportStoreLeavesAQuestionABroadcastDidNotAnswer(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	asked := time.Now().UTC().Truncate(time.Second).Add(-4 * time.Hour)
	chat := func(i int) (domain.SessionID, string) {
		t.Helper()
		record := sampleRecord("ao")
		record.Mode = domain.SessionModeChat
		record.Metadata.ControllerGeneration = "gen-1"
		sess, err := s.CreateSession(ctx, record)
		if err != nil {
			t.Fatal(err)
		}
		conv, err := s.CreateConversation(ctx, fmt.Sprintf("conversation-%d", i), domain.ConversationScopeSession, sess.ProjectID, sess.ID, asked.Add(-time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		return sess.ID, conv.ID
	}
	asking, askingConv := chat(0)
	if _, err := s.CreateReport(ctx, domain.ReportRecord{ID: "rpt_268", SessionID: asking, ProjectID: "ao", State: domain.ReportNeedsInput,
		Note: "Darren, use A, B, or C for this folder?", CreatedAt: asked, DeliveryState: domain.ReportPending, AvailableAt: asked, RepeatCount: 1}); err != nil {
		t.Fatal(err)
	}
	sent := 0
	send := func(conv string, id domain.SessionID, at time.Time) {
		t.Helper()
		sent++
		msg := domain.ConversationMessage{ID: fmt.Sprintf("msg-%d", sent), Origin: domain.MessageOriginAutomation, SenderSessionID: "ao-coordinator", Text: "a message"}
		if created, err := s.AppendUserMessage(ctx, conv, id, "gen-1", msg, fmt.Sprintf("turn-%d", sent), at); err != nil || !created {
			t.Fatalf("append message: created=%v err=%v", created, err)
		}
	}
	answered := func(step string, want bool) {
		t.Helper()
		got, err := s.ListReportClaims(ctx, []domain.SessionID{asking})
		if err != nil {
			t.Fatal(err)
		}
		if got[asking].Answered != want {
			t.Fatalf("%s: answered = %v, want %v", step, got[asking].Answered, want)
		}
	}
	nudged := asked.Add(time.Hour)
	send(askingConv, asking, nudged)
	for i := 1; i <= 5; i++ {
		id, conv := chat(i)
		send(conv, id, nudged.Add(time.Duration(i)*7*time.Second))
	}
	answered("the coordinator's broadcast to six sessions", false)
	send(askingConv, asking, nudged.Add(time.Hour))
	answered("the coordinator's message to it alone", true)
}

// A question for the orchestrator keeps who it asked, and escalating it hands
// it to the user once; a session that never asked has nothing to escalate.
func TestReportStoreEscalatesAQuestionForTheOrchestrator(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	quiet, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	asked := time.Now().UTC().Truncate(time.Second).Add(-10 * time.Minute)
	if _, err := s.CreateReport(ctx, domain.ReportRecord{ID: "rpt_q", SessionID: sess.ID, ProjectID: "ao", State: domain.ReportNeedsInput, Note: "A or B?",
		CreatedAt: asked, DeliveryState: domain.ReportPending, AvailableAt: asked, RepeatCount: 1,
		Audience: domain.ReportForOrchestrator, AudienceSessionID: "ao-orch"}); err != nil {
		t.Fatal(err)
	}
	hold := func() domain.ReportRecord {
		t.Helper()
		got, err := s.ListReportClaims(ctx, []domain.SessionID{sess.ID})
		if err != nil {
			t.Fatal(err)
		}
		return got[sess.ID].Hold
	}
	if h := hold(); h.Audience != domain.ReportForOrchestrator || h.AudienceSessionID != "ao-orch" || !h.EscalatedAt.IsZero() {
		t.Fatalf("hold = %+v, want a question for ao-orch, not escalated", h)
	}
	escalated := asked.Add(5 * time.Minute)
	if ok, err := s.EscalateQuestion(ctx, sess.ID, escalated); err != nil || !ok {
		t.Fatalf("escalate = %v, %v", ok, err)
	}
	if ok, err := s.EscalateQuestion(ctx, sess.ID, escalated.Add(time.Minute)); err != nil || !ok {
		t.Fatalf("escalate again = %v, %v", ok, err)
	}
	if h := hold(); !h.EscalatedAt.Equal(escalated) {
		t.Fatalf("escalated at %v, want the first escalation %v", h.EscalatedAt, escalated)
	}
	if ok, err := s.EscalateQuestion(ctx, quiet.ID, escalated); err != nil || ok {
		t.Fatalf("escalate a session that never asked = %v, %v; want false", ok, err)
	}
}

// Orchestrator V2 files a worker's question or stuck report as blocked. It
// holds the session as needs_input and stuck do: a later checkpoint only
// restates it, escalating hands it to the user, and a person's message
// answers it.
func TestReportStoreHoldsAV2BlockedReport(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	record := sampleRecord("ao")
	record.Mode = domain.SessionModeChat
	record.Metadata.ControllerGeneration = "gen-1"
	sess, err := s.CreateSession(ctx, record)
	if err != nil {
		t.Fatal(err)
	}
	blocked := time.Now().UTC().Truncate(time.Second).Add(-time.Hour)
	conv, err := s.CreateConversation(ctx, "conversation-blocked", domain.ConversationScopeSession, sess.ProjectID, sess.ID, blocked.Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	for _, rec := range []domain.ReportRecord{
		{ID: "rpt_blocked", State: domain.ReportBlocked, Note: "No QA access", CreatedAt: blocked,
			Audience: domain.ReportForOrchestrator, AudienceSessionID: "ao-orch"},
		{ID: "rpt_restated", State: domain.ReportCheckpoint, Note: "Still waiting on QA access", CreatedAt: blocked.Add(time.Minute)},
	} {
		rec.SessionID, rec.ProjectID, rec.DeliveryState, rec.AvailableAt, rec.RepeatCount = sess.ID, sess.ProjectID, domain.ReportPending, rec.CreatedAt, 1
		if _, err := s.CreateReport(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	claims := func() domain.ReportClaims {
		t.Helper()
		got, err := s.ListReportClaims(ctx, []domain.SessionID{sess.ID})
		if err != nil {
			t.Fatal(err)
		}
		return got[sess.ID]
	}
	if c := claims(); c.Hold.State != domain.ReportBlocked || c.Hold.Note != "No QA access" || c.Latest.State != domain.ReportCheckpoint || c.Answered {
		t.Fatalf("claims = %+v, want the blocked report held under the checkpoint, unanswered", c)
	}
	escalated := blocked.Add(5 * time.Minute)
	if ok, err := s.EscalateQuestion(ctx, sess.ID, escalated); err != nil || !ok {
		t.Fatalf("escalate = %v, %v", ok, err)
	}
	if c := claims(); !c.Hold.EscalatedAt.Equal(escalated) {
		t.Fatalf("escalated at %v, want %v", c.Hold.EscalatedAt, escalated)
	}
	msg := domain.ConversationMessage{ID: "msg-1", Origin: domain.MessageOriginHuman, Text: "Use the shared tenant"}
	if created, err := s.AppendUserMessage(ctx, conv.ID, sess.ID, "gen-1", msg, "turn-1", blocked.Add(10*time.Minute)); err != nil || !created {
		t.Fatalf("append message: created=%v err=%v", created, err)
	}
	if c := claims(); !c.Answered {
		t.Fatalf("claims = %+v, want the person's message to answer the blocked report", c)
	}
}
