package store_test

import (
	"context"
	"errors"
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

func TestReportDeliveryEventsAppendOnlyAndTransitions(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	rec := domain.ReportRecord{
		ID: "rpt_journal", SessionID: sess.ID, ProjectID: "ao", State: domain.ReportDone, Note: "done",
		CreatedAt: base, DeliveryState: domain.ReportPending, AvailableAt: base, SettlementDeadline: base.Add(5 * time.Minute), RepeatCount: 1,
	}
	if _, err := s.CreateReport(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "tok-1", base.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DeferReportBatch(ctx, "ao", "tok-1", base.Add(2*time.Minute), "project ao has no active orchestrator"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "tok-2", base.Add(3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RequeueClaimedReports(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "tok-3", base.Add(4*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AcknowledgeReportBatch(ctx, "ao", "tok-3", base.Add(5*time.Minute), "turn-42"); err != nil {
		t.Fatal(err)
	}

	events, err := s.ListReportDeliveryEvents(ctx, domain.ReportDeliveryEventFilter{ReportID: "rpt_journal"})
	if err != nil {
		t.Fatal(err)
	}
	wantCauses := []domain.ReportDeliveryCause{
		domain.DeliveryCauseEmitted,
		domain.DeliveryCauseClaimed,
		domain.DeliveryCauseDeferred,
		domain.DeliveryCauseClaimed,
		domain.DeliveryCauseRestartRequeue,
		domain.DeliveryCauseClaimed,
		domain.DeliveryCauseAcknowledged,
	}
	if len(events) != len(wantCauses) {
		t.Fatalf("events=%+v, want %d events", events, len(wantCauses))
	}
	for i, want := range wantCauses {
		if events[i].Cause != want {
			t.Fatalf("event[%d].Cause = %q, want %q", i, events[i].Cause, want)
		}
	}
	if events[2].Reason != "project ao has no active orchestrator" || events[6].Reason != "turn-42" {
		t.Fatalf("unexpected reasons: deferred=%q acked=%q", events[2].Reason, events[6].Reason)
	}

	if _, err := s.DeleteSession(ctx, sess.ID); err != nil {
		t.Fatal(err)
	}
	afterDelete, err := s.ListReportDeliveryEvents(ctx, domain.ReportDeliveryEventFilter{ReportID: "rpt_journal"})
	if err != nil || len(afterDelete) != len(wantCauses) {
		t.Fatalf("events after deleting session = %d err=%v, want %d", len(afterDelete), err, len(wantCauses))
	}
}

func TestListStuckReportCandidatesAndSummary(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "ao")
	sess, err := s.CreateSession(ctx, sampleRecord("ao"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

	overdue := domain.ReportRecord{
		ID: "rpt_overdue", SessionID: sess.ID, ProjectID: "ao", State: domain.ReportDone, Note: "done",
		CreatedAt: now.Add(-2 * time.Hour), DeliveryState: domain.ReportPending, AvailableAt: now.Add(-90 * time.Minute), SettlementDeadline: now.Add(-90 * time.Minute), RepeatCount: 1,
	}
	fresh := domain.ReportRecord{
		ID: "rpt_fresh", SessionID: sess.ID, ProjectID: "ao", State: domain.ReportDone, Note: "fresh",
		CreatedAt: now.Add(-5 * time.Minute), DeliveryState: domain.ReportPending, AvailableAt: now, SettlementDeadline: now, RepeatCount: 1,
	}
	held := domain.ReportRecord{
		ID: "rpt_held", SessionID: sess.ID, ProjectID: "ao", State: domain.ReportDone, Note: "paused",
		CreatedAt: now.Add(-3 * time.Hour), DeliveryState: domain.ReportPending, AvailableAt: now.Add(-3 * time.Hour), SettlementDeadline: now.Add(-2 * time.Hour), RepeatCount: 1,
	}
	failed := domain.ReportRecord{
		ID: "rpt_failed", SessionID: sess.ID, ProjectID: "ao", State: domain.ReportBlocked, Note: "blocked",
		CreatedAt: now.Add(-30 * time.Minute), DeliveryState: domain.ReportPending, AvailableAt: now.Add(-30 * time.Minute), RepeatCount: 1,
	}
	if _, err := s.CreateReport(ctx, held); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := s.ClaimReport(ctx, "rpt_held", "tok-held", now.Add(-170*time.Minute)); err != nil || !ok {
		t.Fatalf("claim held report: ok=%v err=%v", ok, err)
	}
	if _, err := s.DeferReportBatch(ctx, "ao", "tok-held", now.Add(-160*time.Minute), "orchestrator is busy"); err != nil {
		t.Fatal(err)
	}
	if n, err := s.HoldPendingProjectReports(ctx, "ao"); err != nil || n != 1 {
		t.Fatalf("hold reports: n=%d err=%v", n, err)
	}
	for _, rec := range []domain.ReportRecord{overdue, fresh, failed} {
		if _, err := s.CreateReport(ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok, err := s.ClaimReport(ctx, "rpt_failed", "tok-fail", now.Add(-29*time.Minute)); err != nil || !ok {
		t.Fatalf("claim failed report: ok=%v err=%v", ok, err)
	}
	if _, err := s.FailReportBatch(ctx, "ao", "tok-fail", now.Add(-28*time.Minute), "delivery failed: prompt submission was not observed"); err != nil {
		t.Fatal(err)
	}

	cutoff := now.Add(-time.Hour)
	got, err := s.ListStuckReportCandidates(ctx, 10, cutoff, cutoff)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "rpt_overdue" || got[1].ID != "rpt_failed" {
		t.Fatalf("stuck candidates = %+v, want rpt_overdue and rpt_failed", got)
	}

	summary, err := s.GetReportDeliverySummary(ctx, now.AddDate(0, 0, -7), 7)
	if err != nil {
		t.Fatal(err)
	}
	if summary.Total != 4 || summary.Pending != 3 || summary.Failed != 1 || summary.Acknowledged != 0 {
		t.Fatalf("summary = %+v", summary)
	}

	if claimed, err := s.ClaimPendingReportBatch(ctx, domain.ReportLane{ProjectID: "ao"}, "tok-ride", now); err != nil || len(claimed) != 3 {
		t.Fatalf("claim the queue = %+v, %v", claimed, err)
	}
	got, err = s.ListStuckReportCandidates(ctx, 10, cutoff, cutoff)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[0].ID != "rpt_held" {
		t.Fatalf("stuck candidates = %+v, want the claimed rpt_held too", got)
	}
}
