package session

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestPRSubscriptionLifecycleAndHeadDetection(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	now := time.Now().UTC().Truncate(time.Second)
	repo := t.TempDir()
	runGit(t, repo, "init", "-q", "-b", "feat/x")
	commit := func(text string) string {
		runGit(t, repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", text)
		return strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	}
	first, second, third := commit("one"), commit("two"), commit("three")
	diverged := strings.TrimSpace(runGit(t, repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", "-p", first, "-m", "rebased", first+"^{tree}"))
	pushed := func(sha string) { runGit(t, repo, "update-ref", "refs/remotes/origin/feat/x", sha) }

	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: repo, RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	rec, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Metadata:  domain.SessionMetadata{Branch: "feat/x", WorkspacePath: repo},
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	prURL := "https://github.com/acme/repo/pull/1"
	if err := st.WriteSCMObservation(ctx, domain.PullRequest{URL: prURL, SessionID: rec.ID, Number: 1, HeadSHA: second, SourceBranch: "feat/x", UpdatedAt: now, ObservedAt: now},
		nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	enabled := true
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st})
	svc.SetBackgroundCIEnabled(func(context.Context) bool { return enabled })
	create := func(head string) (CreatePRSubscriptionResult, error) {
		return svc.CreatePRSubscription(ctx, rec.ID, CreatePRSubscriptionInput{Events: []domain.PRSubscriptionEvent{domain.PREventCIFinished}, HeadSHA: head})
	}

	for _, tc := range []struct{ name, tracking, explicit, want string }{
		{"a stale tracking ref is ignored", first, "", ""},
		{"a stale divergent ref is ignored", diverged, "", ""},
		{"a newer push is waited for", third, "", third},
		{"an explicit commit wins", first, third, third},
	} {
		pushed(tc.tracking)
		res, err := create(tc.explicit)
		if err != nil || res.Subscription.HeadSHA != tc.want {
			t.Fatalf("%s: head = %q, want %q (%v)", tc.name, res.Subscription.HeadSHA, tc.want, err)
		}
	}
	pushed(second)
	pushed(diverged)
	if res, err := create(""); err != nil || res.Subscription.HeadSHA != diverged {
		t.Fatalf("a force push is waited for: head = %q (%v)", res.Subscription.HeadSHA, err)
	}
	var refused *apierr.Error
	if _, err := create(strings.Repeat("a", 40)); !errors.As(err, &refused) || !strings.Contains(refused.Message, "could not be compared") {
		t.Fatalf("an unknown headSha: %v", err)
	}
	watcher, err := st.CreateSession(ctx, domain.SessionRecord{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, CreatedAt: now, UpdatedAt: now})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CreatePRSubscription(ctx, watcher.ID, CreatePRSubscriptionInput{PR: prURL, Events: []domain.PRSubscriptionEvent{domain.PREventCIFinished}, HeadSHA: first}); !errors.As(err, &refused) || !strings.Contains(refused.Message, "superseded") {
		t.Fatalf("a superseded headSha from a session without a checkout: %v", err)
	}
	if _, err := create(first); !errors.As(err, &refused) || refused.Code != "INVALID_PR_SUBSCRIPTION" {
		t.Fatalf("an already superseded headSha: %v", err)
	}

	subs, err := svc.ListPRSubscriptions(ctx, rec.ID, false)
	if err != nil || len(subs) != 1 {
		t.Fatalf("the same events on the same PR must leave one watch: %+v (%v)", subs, err)
	}
	sub := subs[0]
	sub.DeliveryID, sub.FiredEvent = "delivery-1", domain.PREventCIFinished
	for _, want := range []bool{true, false} {
		if reserved, err := st.ReservePRSubscription(ctx, sub); err != nil || reserved != want {
			t.Fatalf("reserve = %v, want %v (%v)", reserved, want, err)
		}
	}
	status := func() domain.PRSubscriptionStatus {
		t.Helper()
		row, found, err := st.GetPRSubscription(ctx, sub.ID)
		if err != nil || !found {
			t.Fatalf("get: found=%v err=%v", found, err)
		}
		return row.Status
	}
	if err := st.SettlePRSubscriptionDelivery(ctx, rec.ID, "delivery-1", time.Time{}); err != nil || status() != domain.PRSubscriptionActive {
		t.Fatalf("released watch = %s (%v)", status(), err)
	}

	enabled = false
	if _, err := create(""); !errors.As(err, &refused) || refused.Code != "BACKGROUND_CI_DISABLED" {
		t.Fatalf("a new watch while the setting is off: %v", err)
	}
	if subs, err := svc.ListPRSubscriptions(ctx, rec.ID, false); err != nil || len(subs) != 1 {
		t.Fatalf("existing watches must stay listed while off: %+v (%v)", subs, err)
	}
	if reserved, err := st.ReservePRSubscription(ctx, sub); err != nil || !reserved {
		t.Fatalf("reserve after release = %v (%v)", reserved, err)
	}
	if canceled, err := svc.CancelPRSubscription(ctx, rec.ID, sub.ID); err != nil || canceled.Status != domain.PRSubscriptionCanceled {
		t.Fatalf("cancel a pending watch while off = %+v (%v)", canceled, err)
	}
	if err := st.SettlePRSubscriptionDelivery(ctx, rec.ID, "delivery-1", now); err != nil || status() != domain.PRSubscriptionCanceled {
		t.Fatalf("a late acknowledgement revived a canceled watch: %s (%v)", status(), err)
	}

	enabled = true
	automatic, err := st.CreatePRSubscription(ctx, domain.PRSubscription{ID: "sub_auto", SessionID: rec.ID, PRURL: prURL, PRNumber: 1, CreatedAt: now,
		Events: []domain.PRSubscriptionEvent{domain.PREventReviewAddressed}, Baseline: domain.PRSubscriptionBaseline{Review: domain.PRReviewBaseline{Automatic: true, HeadAt: now}}})
	if err != nil || !automatic.Baseline.Review.Automatic || !automatic.Baseline.Review.HeadAt.Equal(now) {
		t.Fatalf("stored automatic watch = %+v (%v)", automatic, err)
	}
	explicit, err := svc.CreatePRSubscription(ctx, rec.ID, CreatePRSubscriptionInput{Events: []domain.PRSubscriptionEvent{domain.PREventReviewAddressed, domain.PREventMerged}})
	if err != nil {
		t.Fatal(err)
	}
	if subs, err := svc.ListPRSubscriptions(ctx, rec.ID, false); err != nil || len(subs) != 1 || subs[0].ID != explicit.Subscription.ID {
		t.Fatalf("an explicit review_addressed watch must replace the automatic one: %+v (%v)", subs, err)
	}
	if canceled, err := svc.CancelPRSubscription(ctx, rec.ID, explicit.Subscription.ID); err != nil || canceled.FiredSummary != domain.PRSubscriptionDeclined {
		t.Fatalf("canceled review watch = %+v (%v)", canceled, err)
	}
}

func TestReviewAddressedWatchOnAPRTheSessionHasNotAttached(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	now := time.Now().UTC().Truncate(time.Second)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	rec, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, CreatedAt: now, UpdatedAt: now,
		AutoInjectCI: true, AutoInjectReview: true, AutoReviewEnabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	theirs, own := "https://github.com/other/repo/pull/7", "https://github.com/acme/repo/pull/1"
	if err := st.WriteSCMObservation(ctx, domain.PullRequest{URL: own, SessionID: rec.ID, Number: 1, HeadSHA: "c1", UpdatedAt: now, ObservedAt: now},
		nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	enabled := true
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st, SCM: fakeSCM{obs: ports.SCMObservation{Fetched: true, PR: ports.SCMPRObservation{URL: theirs, Number: 7, HeadSHA: "c1"}}}})
	svc.SetBackgroundCIEnabled(func(context.Context) bool { return enabled })
	svc.runBackground = runInline
	create := func(pr string, events ...domain.PRSubscriptionEvent) (domain.PRSubscription, error) {
		res, err := svc.CreatePRSubscription(ctx, rec.ID, CreatePRSubscriptionInput{PR: pr, Events: events})
		return res.Subscription, err
	}
	report := func(pr string) []domain.PRSubscription {
		t.Helper()
		svc.WatchReportedReviews(rec.ID, []domain.ReportOutput{{Kind: domain.ReportOutputPRReviewed, Reference: pr}})
		subs, err := svc.ListPRSubscriptions(ctx, rec.ID, false)
		if err != nil {
			t.Fatal(err)
		}
		return subs
	}

	var refused *apierr.Error
	if _, err := create(own, domain.PREventReviewAddressed); !errors.As(err, &refused) || refused.Code != "PR_IS_OWN_WORK" {
		t.Fatalf("the session's own PR: %v", err)
	}
	if _, err := create(theirs, domain.PREventCIPassed); !errors.As(err, &refused) || refused.Code != "PR_NOT_TRACKED" {
		t.Fatalf("another event on an unattached PR: %v", err)
	}
	enabled = false
	if subs := report(theirs); len(subs) != 0 {
		t.Fatalf("watches set while the setting is off: %+v", subs)
	}
	enabled = true
	if subs := report(own); len(subs) != 0 {
		t.Fatalf("a report on the session's own PR set a watch: %+v", subs)
	}
	subs := report(theirs)
	if len(subs) != 1 || !subs[0].Baseline.Review.Automatic || subs[0].PRURL != theirs {
		t.Fatalf("watches after a reported review = %+v", subs)
	}
	if _, found, err := st.GetPR(ctx, theirs); err != nil || found {
		t.Fatalf("the reviewed PR was stored: found=%v err=%v", found, err)
	}

	seen := subs[0].Baseline
	seen.Review.ReviewID, seen.Review.Head, seen.Review.Request, seen.Review.ThreadsAt = "r1", "c2", "request-2", now
	if err := st.UpdatePRSubscriptionBaseline(ctx, subs[0].ID, seen); err != nil {
		t.Fatal(err)
	}
	replaced, err := create(theirs, domain.PREventReviewAddressed)
	if got := replaced.Baseline.Review; err != nil || got.Automatic || got.Request != "request-2" || got.KnownRequest != "" || !got.ThreadsAt.Equal(now) {
		t.Fatalf("an explicit watch must go on from the automatic one: %+v (%v)", got, err)
	}
	late := subs[0]
	late.ID = "sub_late"
	if _, err := st.CreatePRSubscription(ctx, late); !errors.Is(err, domain.ErrReviewWatchKept) {
		t.Fatalf("an automatic watch replaced an explicit one: %v", err)
	}
	subs[0] = replaced
	if _, err := st.ClosePRSubscription(ctx, subs[0].ID, domain.PRSubscriptionFired, domain.PREventReviewAddressed, "fired", now); err != nil {
		t.Fatal(err)
	}
	again, err := create(theirs, domain.PREventReviewAddressed)
	if err != nil || again.Baseline.Review.ReviewID != "r1" || again.Baseline.Review.SinceHead != "c2" {
		t.Fatalf("a new watch must start after the commits already reported: %+v (%v)", again.Baseline.Review, err)
	}
	if _, err := svc.CancelPRSubscription(ctx, rec.ID, again.ID); err != nil {
		t.Fatal(err)
	}
	if subs := report(theirs); len(subs) != 1 || subs[0].Baseline.Review.DeclinedAt.IsZero() {
		t.Fatalf("a report after a canceled watch must wait for a later review: %+v", subs)
	}
}
