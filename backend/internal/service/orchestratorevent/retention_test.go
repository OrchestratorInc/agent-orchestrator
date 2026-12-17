package orchestratorevent

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func (f *flow) delivered(worker domain.SessionID, note string) domain.ReportRecord {
	f.t.Helper()
	rec := f.report(worker, domain.ReportCheckpoint, note)
	if ok, err := f.store.RetireFilteredReport(f.ctx, rec.ID, domain.ReportFilterHold, "test", f.now); err != nil || !ok {
		f.t.Fatalf("retire %s: %v %v", rec.ID, ok, err)
	}
	return f.get(rec.ID)
}

func (f *flow) projects() []domain.ProjectRecord {
	f.t.Helper()
	project, _, err := f.store.GetProject(f.ctx, "proj")
	if err != nil {
		f.t.Fatal(err)
	}
	return []domain.ProjectRecord{project}
}

func (f *flow) exists(id string) bool {
	_, ok, err := f.store.GetReport(f.ctx, id)
	if err != nil {
		f.t.Fatal(err)
	}
	return ok
}

func TestRetentionDeletesOnlyOldDeliveredReports(t *testing.T) {
	f := newFlow(t)
	busy := f.session(domain.KindWorker)
	f.setActivity(busy, domain.ActivityActive)
	worker := f.session(domain.KindWorker)
	old := f.delivered(worker, "old")
	pending := f.report(busy, domain.ReportCheckpoint, "still waiting")
	done := f.report(worker, domain.ReportDone, "done, never delivered")
	f.setPaused(true)
	held := f.report(worker, domain.ReportNeedsInput, "held for the pause")
	f.setPaused(false)
	f.now = f.now.Add(89 * 24 * time.Hour)
	recent := f.delivered(worker, "recent")
	f.now = f.now.Add(2 * 24 * time.Hour)

	exclusive := 0
	r := NewRetention(f.store, func(ctx context.Context, fn func()) error {
		exclusive++
		return f.coordinator.Exclusive(ctx, fn)
	}, nil, nil, nil)
	if err := r.Tick(f.ctx, f.now); err != nil {
		t.Fatal(err)
	}
	if f.exists(old.ID) {
		t.Fatal("kept an old delivered report")
	}
	for _, rec := range []domain.ReportRecord{pending, done, held, recent} {
		if !f.exists(rec.ID) {
			t.Fatalf("deleted %s (%s, %s)", rec.ID, rec.State, rec.Note)
		}
	}
	if exclusive == 0 {
		t.Fatal("deleted outside the delivery lock")
	}
	if err := r.Tick(f.ctx, f.now.Add(time.Hour)); err != nil || exclusive != 1 {
		t.Fatalf("ran twice in a day: %d, %v", exclusive, err)
	}
}

func TestRetentionBatchesResumesAndSkipsReferencedReports(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	var ids []string
	for range 7 {
		ids = append(ids, f.delivered(worker, "old").ID)
	}
	watched := ids[0]
	if _, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_u", ProjectID: "proj", Kind: domain.FollowUpTimer, TargetKind: domain.FollowUpTargetUser, FireMode: domain.FollowUpAtTime,
		DueAt: f.now.Add(100 * 24 * time.Hour), RelatedRef: watched, Instruction: "ask about it", CreatedAt: f.now,
	}); err != nil {
		t.Fatal(err)
	}
	inWake := ids[1]
	f.now = f.now.Add(91 * 24 * time.Hour)

	calls := 0
	interrupted := func(ctx context.Context, fn func()) error {
		calls++
		if calls > 1 {
			return context.Canceled
		}
		fn()
		return nil
	}
	r := NewRetention(f.store, interrupted, func() map[string]bool { return map[string]bool{inWake: true} }, nil, nil)
	r.batch = 2
	if err := r.Run(f.ctx, f.projects(), f.now); err == nil {
		t.Fatal("an interrupted run reported success")
	}
	left := 0
	for _, id := range ids {
		if f.exists(id) {
			left++
		}
	}
	if left != 5 {
		t.Fatalf("after one batch %d reports are left, want 5", left)
	}

	r = NewRetention(f.store, f.coordinator.Exclusive, func() map[string]bool { return map[string]bool{inWake: true} }, nil, nil)
	r.batch = 2
	if err := r.Run(f.ctx, f.projects(), f.now); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		// The open worker's latest report stays too.
		if want := id == watched || id == inWake || id == ids[len(ids)-1]; f.exists(id) != want {
			t.Fatalf("report %s exists = %v, want %v", id, !want, want)
		}
	}
}

func TestRetentionDeletesOldDeliveredDigestItems(t *testing.T) {
	r := newOutcomeRig(t)
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "x", Message: "old"})
	r.userWrites()
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "x", Message: "still waiting"})
	r.now = r.now.Add(91 * 24 * time.Hour)
	if err := NewRetention(r.store, nil, nil, nil, nil).Run(r.ctx, r.projects(), r.now); err != nil {
		t.Fatal(err)
	}
	if texts := r.pendingDigestTexts(); len(texts) != 1 || texts[0] != "still waiting" {
		t.Fatalf("pending digest = %v", texts)
	}
	n, err := r.store.DeleteDeliveredOrchestratorDigestItems(r.ctx, "proj", r.now, 10)
	if err != nil || n != 0 {
		t.Fatalf("delivered items left = %d, %v", n, err)
	}
}

func TestRetentionKeepsTheLatestReportOfAnOpenSession(t *testing.T) {
	f := newFlow(t)
	open, closed := f.session(domain.KindWorker), f.session(domain.KindWorker)
	older := f.delivered(open, "first pass")
	latest := f.delivered(open, "all done")
	gone := f.delivered(closed, "finished long ago")
	rec, _, err := f.store.GetSession(f.ctx, closed)
	if err != nil {
		t.Fatal(err)
	}
	rec.IsTerminated, rec.UpdatedAt = true, f.now
	if err := f.store.UpdateSession(f.ctx, rec); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(91 * 24 * time.Hour)
	if err := NewRetention(f.store, f.coordinator.Exclusive, nil, nil, nil).Run(f.ctx, f.projects(), f.now); err != nil {
		t.Fatal(err)
	}
	if !f.exists(latest.ID) {
		t.Fatal("deleted the open session's latest report; its finished turn would look like a silent stop")
	}
	if f.exists(older.ID) || f.exists(gone.ID) {
		t.Fatalf("kept older=%v closed=%v, want both deleted", f.exists(older.ID), f.exists(gone.ID))
	}
}

func TestRetentionFollowsTheSetting(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	old := f.delivered(worker, "old")
	f.delivered(worker, "latest")
	f.now = f.now.Add(40 * 24 * time.Hour)
	enabled, days := false, 30
	r := NewRetention(f.store, f.coordinator.Exclusive, nil, func(context.Context) (bool, int, error) { return enabled, days, nil }, nil)
	if err := r.Tick(f.ctx, f.now); err != nil || !f.exists(old.ID) {
		t.Fatalf("deleted a report while retention is off: exists=%v err=%v", f.exists(old.ID), err)
	}
	enabled = true
	if err := r.Tick(f.ctx, f.now.Add(time.Minute)); err != nil || f.exists(old.ID) {
		t.Fatalf("turning retention on did not run it within the day: exists=%v err=%v", f.exists(old.ID), err)
	}
}
