package review

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reviewcore "github.com/aoagents/agent-orchestrator/backend/internal/review"
)

type fakeStore struct {
	run                     domain.ReviewRun
	beforeClaim             func()
	ok                      bool
	review                  domain.Review
	reviewOK                bool
	batchRuns               []domain.ReviewRun
	prs                     []domain.PullRequest
	prReviews               map[string][]domain.PullRequestReview
	prComments              map[string][]domain.PullRequestComment
	sessionAutoInjectReview *bool
	autoInjectSets          []bool

	updateCalls       int
	activityUpdates   int
	resolvedThreadIDs []string
}

type fakeNotificationSink struct {
	intents []ports.NotificationIntent
}

func (f *fakeNotificationSink) Notify(_ context.Context, intent ports.NotificationIntent) error {
	f.intents = append(f.intents, intent)
	return nil
}

func (f *fakeStore) GetReviewByID(_ context.Context, id string) (domain.Review, bool, error) {
	if f.reviewOK && f.review.ID == id {
		return f.review, true, nil
	}
	return domain.Review{}, false, nil
}

func (f *fakeStore) UpdateReviewActivity(_ context.Context, id string, state domain.ActivityState, agentSessionID, launchID string) (bool, error) {
	if !f.reviewOK || f.review.ID != id {
		return false, nil
	}
	switch {
	case f.review.ReviewerLaunchID != "" && launchID != f.review.ReviewerLaunchID:
		return false, nil
	case f.review.ReviewerLaunchID == "" && launchID != "":
		return false, nil
	}
	f.activityUpdates++
	if agentSessionID != "" {
		f.review.AgentSessionID = agentSessionID
	}
	if state != "" {
		f.review.ReviewerActivityState = state
	}
	if launchID != "" {
		f.review.ReviewerLaunchID = launchID
	}
	return true, nil
}

func (f *fakeStore) GetReviewRun(ctx context.Context, id string) (domain.ReviewRun, bool, error) {
	if ctx.Err() != nil {
		return domain.ReviewRun{}, false, ctx.Err()
	}
	for _, run := range f.batchRuns {
		if run.ID == id {
			return run, true, nil
		}
	}
	if f.ok && f.run.ID == id {
		return f.run, true, nil
	}
	return domain.ReviewRun{}, false, nil
}

func (f *fakeStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	enabled := true
	if f.sessionAutoInjectReview != nil {
		enabled = *f.sessionAutoInjectReview
	}
	return domain.SessionRecord{ID: id, AutoInjectReview: enabled}, true, nil
}

func (f *fakeStore) SetSessionAutoInjectReview(_ context.Context, _ domain.SessionID, autoInject bool, _ time.Time) (bool, error) {
	f.autoInjectSets = append(f.autoInjectSets, autoInject)
	f.sessionAutoInjectReview = &autoInject
	return true, nil
}

func (f *fakeStore) TransitionReviewRun(_ context.Context, id string, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) (bool, error) {
	allowed := func(status domain.ReviewRunStatus) bool {
		for _, s := range from {
			if s == status {
				return true
			}
		}
		return false
	}
	apply := func(run *domain.ReviewRun) {
		run.Status = to
		if patch.Verdict != "" {
			run.Verdict = patch.Verdict
		}
		if patch.Body != nil {
			run.Body = *patch.Body
		}
		if patch.GithubReviewID != nil {
			run.GithubReviewID = *patch.GithubReviewID
		}
		if patch.Findings != nil {
			run.Findings = patch.Findings
		}
		if patch.PublishState != "" {
			run.PublishState = patch.PublishState
		}
		if patch.AutoInjectReview != nil {
			run.AutoInjectReview = *patch.AutoInjectReview
		}
		if patch.StartedAt != nil {
			run.StartedAt = patch.StartedAt
		}
		if patch.EndedAt != nil {
			run.EndedAt = patch.EndedAt
		}
	}
	for i := range f.batchRuns {
		if f.batchRuns[i].ID == id {
			if !allowed(f.batchRuns[i].Status) {
				return false, nil
			}
			f.updateCalls++
			apply(&f.batchRuns[i])
			if f.run.ID == id {
				f.run = f.batchRuns[i]
			}
			return true, nil
		}
	}
	if !allowed(f.run.Status) {
		return false, nil
	}
	f.updateCalls++
	apply(&f.run)
	return true, nil
}

func (f *fakeStore) ListReviewRunsByBatch(context.Context, domain.SessionID, string) ([]domain.ReviewRun, error) {
	out := append([]domain.ReviewRun(nil), f.batchRuns...)
	return out, nil
}

// updateRun applies change to the stored run with id when guard allows it.
func (f *fakeStore) updateRun(id string, guard func(domain.ReviewRun) bool, change func(*domain.ReviewRun)) bool {
	for i := range f.batchRuns {
		if f.batchRuns[i].ID == id {
			if !guard(f.batchRuns[i]) {
				return false
			}
			change(&f.batchRuns[i])
			if f.run.ID == id {
				f.run = f.batchRuns[i]
			}
			return true
		}
	}
	if f.run.ID != id || !guard(f.run) {
		return false
	}
	change(&f.run)
	return true
}

func (f *fakeStore) ResubmitReviewRunAfterFailedPublish(_ context.Context, id, body string, findings []domain.ReviewFinding) (bool, error) {
	if f.beforeClaim != nil {
		f.beforeClaim()
	}
	return f.updateRun(id, func(r domain.ReviewRun) bool {
		return r.Status == domain.ReviewRunCompleted && r.PublishState == domain.ReviewPublishFailed
	}, func(r *domain.ReviewRun) {
		r.Body, r.Findings, r.PublishState, r.PublishError = body, findings, domain.ReviewPublishPending, ""
	}), nil
}

func (f *fakeStore) ClaimReviewRunPublication(_ context.Context, id string) (bool, error) {
	if f.beforeClaim != nil {
		f.beforeClaim()
	}
	return f.updateRun(id, func(r domain.ReviewRun) bool {
		return r.Status == domain.ReviewRunCompleted && r.PublishState == domain.ReviewPublishPending
	}, func(r *domain.ReviewRun) { r.PublishState, r.PublishError = domain.ReviewPublishPublishing, "" }), nil
}

func (f *fakeStore) FinishReviewRunPublication(ctx context.Context, id string, state domain.ReviewPublishState, publishError, githubReviewID string) error {
	if _, bounded := ctx.Deadline(); bounded {
		return errors.New("the outcome must outlive the post's deadline")
	}
	f.updateRun(id, func(r domain.ReviewRun) bool { return r.PublishState == domain.ReviewPublishPublishing }, func(r *domain.ReviewRun) {
		r.PublishState, r.PublishError = state, publishError
		if githubReviewID != "" {
			r.GithubReviewID = githubReviewID
		}
	})
	return nil
}

func (f *fakeStore) ListPRsBySession(context.Context, domain.SessionID) ([]domain.PullRequest, error) {
	out := append([]domain.PullRequest(nil), f.prs...)
	return out, nil
}

func (f *fakeStore) ListPRReviews(_ context.Context, prURL string) ([]domain.PullRequestReview, error) {
	out := append([]domain.PullRequestReview(nil), f.prReviews[prURL]...)
	return out, nil
}

func (f *fakeStore) ListPRComments(_ context.Context, prURL string) ([]domain.PullRequestComment, error) {
	out := append([]domain.PullRequestComment(nil), f.prComments[prURL]...)
	return out, nil
}

func (f *fakeStore) ListUnsubmittedReviewMessages(context.Context, domain.SessionID) ([]domain.UnsubmittedReviewMessage, error) {
	return nil, nil
}

func (f *fakeStore) MarkPRReviewThreadResolved(_ context.Context, prURL, threadID string) error {
	f.resolvedThreadIDs = append(f.resolvedThreadIDs, threadID)
	comments := f.prComments[prURL]
	for i := range comments {
		if comments[i].ThreadID == threadID {
			comments[i].Resolved = true
		}
	}
	f.prComments[prURL] = comments
	return nil
}

type fakeReviewResolver struct {
	request ports.SCMReviewResolveRequest
	err     error
}

func (f *fakeReviewResolver) ResolveReviewThread(_ context.Context, request ports.SCMReviewResolveRequest) error {
	f.request = request
	return f.err
}

type fakeReviewRequester struct {
	request ports.SCMReviewRequest
	err     error
}

func (f *fakeReviewRequester) RequestReview(_ context.Context, request ports.SCMReviewRequest) error {
	f.request = request
	return f.err
}

func TestResolveReviewCommentResolvesTrackedThread(t *testing.T) {
	prURL := "https://github.com/acme/widget/pull/7"
	commentURL := "https://github.com/acme/widget/pull/7#discussion_r1"
	store := &fakeStore{
		prs: []domain.PullRequest{{URL: prURL, Number: 7, Provider: "github", Repo: "acme/widget"}},
		prComments: map[string][]domain.PullRequestComment{
			prURL: {
				{ThreadID: "thread-1", ID: "comment-1", URL: commentURL},
				{ThreadID: "thread-1", ID: "comment-2", URL: commentURL + "-reply"},
			},
		},
	}
	resolver := &fakeReviewResolver{}
	svc := New(nil, store, WithReviewResolver(resolver))

	if err := svc.ResolveReviewComment(context.Background(), "mer-1", prURL, commentURL); err != nil {
		t.Fatal(err)
	}
	if resolver.request.ThreadID != "thread-1" || resolver.request.PR.Number != 7 {
		t.Fatalf("request = %#v", resolver.request)
	}
	// The whole thread is marked, replies included, so the summary shows it resolved at once.
	if got := store.resolvedThreadIDs; len(got) != 1 || got[0] != "thread-1" {
		t.Fatalf("resolved thread ids = %#v", got)
	}
	for _, comment := range store.prComments[prURL] {
		if !comment.Resolved {
			t.Fatalf("comment was not marked resolved: %#v", comment)
		}
	}
}

func TestResolveReviewCommentMarksThreadWhenCommentIsAlreadyResolved(t *testing.T) {
	prURL := "https://github.com/acme/widget/pull/7"
	commentURL := "https://github.com/acme/widget/pull/7#discussion_r1"
	store := &fakeStore{
		prs: []domain.PullRequest{{URL: prURL, Number: 7, Provider: "github", Repo: "acme/widget"}},
		prComments: map[string][]domain.PullRequestComment{
			prURL: {{ThreadID: "thread-1", ID: "comment-1", URL: commentURL, Resolved: true}},
		},
	}
	resolver := &fakeReviewResolver{}
	svc := New(nil, store, WithReviewResolver(resolver))

	if err := svc.ResolveReviewComment(context.Background(), "mer-1", prURL, commentURL); err != nil {
		t.Fatal(err)
	}
	if resolver.request.ThreadID != "" {
		t.Fatalf("provider asked again for a resolved comment: %#v", resolver.request)
	}
	if got := store.resolvedThreadIDs; len(got) != 1 || got[0] != "thread-1" {
		t.Fatalf("resolved thread ids = %#v, want the thread marked locally", got)
	}
}

func TestResolveReviewCommentDoesNotPersistWhenProviderFails(t *testing.T) {
	prURL := "https://github.com/acme/widget/pull/7"
	commentURL := "https://github.com/acme/widget/pull/7#discussion_r1"
	store := &fakeStore{
		prs: []domain.PullRequest{{URL: prURL, Number: 7, Provider: "github", Repo: "acme/widget"}},
		prComments: map[string][]domain.PullRequestComment{
			prURL: {{ThreadID: "thread-1", ID: "comment-1", URL: commentURL}},
		},
	}
	resolver := &fakeReviewResolver{err: errors.New("provider down")}
	svc := New(nil, store, WithReviewResolver(resolver))

	if err := svc.ResolveReviewComment(context.Background(), "mer-1", prURL, commentURL); err == nil {
		t.Fatal("ResolveReviewComment error = nil, want provider failure")
	}
	if len(store.resolvedThreadIDs) != 0 {
		t.Fatalf("resolved thread ids = %#v, want none", store.resolvedThreadIDs)
	}
	if store.prComments[prURL][0].Resolved {
		t.Fatalf("comment was marked resolved after provider failure")
	}
}

func TestRequestRereviewRequestsReviewerForTrackedPR(t *testing.T) {
	prURL := "https://github.com/acme/widget/pull/7"
	store := &fakeStore{
		prs: []domain.PullRequest{{
			URL:      prURL,
			Number:   7,
			Provider: "github",
			Host:     "github.com",
			Repo:     "acme/widget",
		}},
		prReviews: map[string][]domain.PullRequestReview{
			prURL: {{Author: "prateek"}},
		},
	}
	requester := &fakeReviewRequester{}
	svc := New(nil, store, WithReviewRequester(requester))

	if err := svc.RequestRereview(context.Background(), "mer-1", prURL, "@prateek"); err != nil {
		t.Fatal(err)
	}
	if requester.request.Reviewer != "prateek" || requester.request.PR.Number != 7 || requester.request.PR.Repo.Owner != "acme" || requester.request.PR.Repo.Name != "widget" {
		t.Fatalf("request = %#v", requester.request)
	}
}

func TestRequestRereviewRejectsUnknownReviewer(t *testing.T) {
	prURL := "https://github.com/acme/widget/pull/7"
	store := &fakeStore{
		prs:       []domain.PullRequest{{URL: prURL, Number: 7, Provider: "github", Repo: "acme/widget"}},
		prReviews: map[string][]domain.PullRequestReview{prURL: {{Author: "someone-else"}}},
	}
	svc := New(nil, store, WithReviewRequester(&fakeReviewRequester{}))

	if err := svc.RequestRereview(context.Background(), "mer-1", prURL, "prateek"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("error = %v, want ErrInvalid", err)
	}
}

// The reviewer's posted findings reach the worker through the SCM observer
// like any other review; the service never stamps a run delivered. A
// submitted result is recorded and stays complete.
func TestSubmitRecordsTheResultWithoutASeparateDelivery(t *testing.T) {
	st := &fakeStore{
		ok:  true,
		run: domain.ReviewRun{ID: "run-1", SessionID: "mer-1", BatchID: "batch-1", PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunRunning},
		prs: []domain.PullRequest{{URL: "pr1", HeadSHA: "sha1"}},
	}
	svc := New(nil, st)

	for _, verdict := range []domain.ReviewVerdict{domain.VerdictChangesRequested, domain.VerdictApproved} {
		st.run.Status, st.run.Verdict, st.run.Body = domain.ReviewRunRunning, domain.VerdictNone, ""
		run, err := svc.Submit(context.Background(), "mer-1", "run-1", verdict, "body", "987")
		if err != nil {
			t.Fatalf("%s: Submit: %v", verdict, err)
		}
		if run.Status != domain.ReviewRunCompleted || run.DeliveredAt != nil {
			t.Fatalf("%s: run = %+v, want complete and never stamped delivered", verdict, run)
		}
	}
}

type fakeDoneNotifier struct {
	calls []domain.SessionID
	err   error
}

func (f *fakeDoneNotifier) DeliverReviewDoneNotices(_ context.Context, id domain.SessionID) error {
	f.calls = append(f.calls, id)
	return f.err
}

// Submitting a result hands the worker's "review done" notice to lifecycle at
// once; a delivery failure leaves it to the sweep and never fails the submit.
func TestSubmitAsksForTheReviewDoneNotice(t *testing.T) {
	st := &fakeStore{
		ok:  true,
		run: domain.ReviewRun{ID: "run-1", SessionID: "mer-1", RequesterSessionID: "orch", PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunRunning},
	}
	notifier := &fakeDoneNotifier{err: errors.New("pane gone")}
	svc := New(nil, st, WithReviewDoneNotifier(notifier))

	if _, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictApproved, "LGTM", "987"); err != nil {
		t.Fatalf("Submit: %v", err)
	}
	if len(notifier.calls) != 1 || notifier.calls[0] != "orch" {
		t.Fatalf("notifier calls = %v, want one for the worker", notifier.calls)
	}
}

// A fast reviewer can submit before the trigger records that its prompt was
// delivered. The submit completes the run and also records its start; a run
// that already ended rejects it.
func TestSubmitCompletesALaunchingRunAndRejectsAFinalOne(t *testing.T) {
	st := &fakeStore{
		ok:  true,
		run: domain.ReviewRun{ID: "run-1", SessionID: "mer-1", BatchID: "batch-1", PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunLaunching},
		prs: []domain.PullRequest{{URL: "pr1", HeadSHA: "sha1"}},
	}
	svc := New(nil, st)
	run, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictApproved, "", "")
	if err != nil {
		t.Fatalf("Submit: %v", err)
	}
	if run.Status != domain.ReviewRunCompleted || st.run.StartedAt == nil || st.run.EndedAt == nil {
		t.Fatalf("run = %+v stored = %+v, want completed with started and ended times", run, st.run)
	}

	for _, status := range []domain.ReviewRunStatus{domain.ReviewRunFailed, domain.ReviewRunCancelled, domain.ReviewRunSuperseded, domain.ReviewRunCancelling, domain.ReviewRunQueued} {
		st.run = domain.ReviewRun{ID: "run-1", SessionID: "mer-1", PRURL: "pr1", TargetSHA: "sha1", Status: status}
		if _, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictApproved, "", ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("submit on %s: err = %v, want rejected", status, err)
		}
		if st.run.Status != status {
			t.Fatalf("submit on %s changed the run to %s", status, st.run.Status)
		}
	}
}

func TestApplyReviewActivitySignalPersistsNativeReviewerSessionID(t *testing.T) {
	st := &fakeStore{
		reviewOK: true,
		review:   domain.Review{ID: "review-1", SessionID: "worker-1", Harness: domain.ReviewerOpenCode, AgentSessionID: "old-native"},
	}
	svc := New(nil, st)

	if err := svc.ApplyReviewActivitySignal(context.Background(), "review-1", ActivitySignal{
		Event:          "session-start",
		AgentSessionID: "opencode-native-2",
	}); err != nil {
		t.Fatalf("ApplyReviewActivitySignal: %v", err)
	}
	if st.activityUpdates != 1 || st.review.AgentSessionID != "opencode-native-2" {
		t.Fatalf("activity update calls=%d review=%+v", st.activityUpdates, st.review)
	}
	if st.review.SessionID != "worker-1" {
		t.Fatalf("worker session id changed: %+v", st.review)
	}
}

func TestApplyReviewActivitySignalPersistsReviewerActivityState(t *testing.T) {
	st := &fakeStore{
		reviewOK: true,
		review:   domain.Review{ID: "review-1", SessionID: "worker-1", Harness: domain.ReviewerOpenCode},
	}
	svc := New(nil, st)

	if err := svc.ApplyReviewActivitySignal(context.Background(), "review-1", ActivitySignal{
		Event: "stop",
		State: domain.ActivityIdle,
	}); err != nil {
		t.Fatalf("ApplyReviewActivitySignal: %v", err)
	}
	if st.activityUpdates != 1 || st.review.ReviewerActivityState != domain.ActivityIdle {
		t.Fatalf("activity update calls=%d review=%+v", st.activityUpdates, st.review)
	}
}

func TestApplyReviewActivitySignalIgnoresStaleLaunchGeneration(t *testing.T) {
	st := &fakeStore{
		reviewOK: true,
		review: domain.Review{
			ID:                    "review-1",
			SessionID:             "worker-1",
			Harness:               domain.ReviewerOpenCode,
			ReviewerLaunchID:      "launch-current",
			ReviewerActivityState: domain.ActivityActive,
		},
	}
	svc := New(nil, st)

	if err := svc.ApplyReviewActivitySignal(context.Background(), "review-1", ActivitySignal{
		Event:    "stop",
		State:    domain.ActivityIdle,
		LaunchID: "launch-stale",
	}); err != nil {
		t.Fatalf("ApplyReviewActivitySignal stale generation: %v", err)
	}
	if st.activityUpdates != 0 {
		t.Fatalf("stale generation performed update calls=%d review=%+v", st.activityUpdates, st.review)
	}
	if st.review.ReviewerActivityState != domain.ActivityActive || st.review.ReviewerLaunchID != "launch-current" {
		t.Fatalf("stale generation changed persisted review = %+v", st.review)
	}
}

func TestApplyReviewActivitySignalIgnoresMissingLaunchIDAfterGenerationClaimed(t *testing.T) {
	st := &fakeStore{
		reviewOK: true,
		review: domain.Review{
			ID:                    "review-1",
			SessionID:             "worker-1",
			Harness:               domain.ReviewerOpenCode,
			ReviewerLaunchID:      "launch-current",
			ReviewerActivityState: domain.ActivityActive,
			AgentSessionID:        "native-current",
		},
	}
	svc := New(nil, st)

	if err := svc.ApplyReviewActivitySignal(context.Background(), "review-1", ActivitySignal{
		Event:          "session-start",
		AgentSessionID: "legacy-native",
	}); err != nil {
		t.Fatalf("ApplyReviewActivitySignal missing launch id: %v", err)
	}
	if st.activityUpdates != 0 {
		t.Fatalf("missing launch id performed update calls=%d review=%+v", st.activityUpdates, st.review)
	}
	if st.review.ReviewerActivityState != domain.ActivityActive || st.review.ReviewerLaunchID != "launch-current" || st.review.AgentSessionID != "native-current" {
		t.Fatalf("missing launch id changed persisted review = %+v", st.review)
	}
}

func TestApplyReviewActivitySignalRequiresExistingReviewSession(t *testing.T) {
	svc := New(nil, &fakeStore{})

	err := svc.ApplyReviewActivitySignal(context.Background(), "missing-review", ActivitySignal{AgentSessionID: "native-1"})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound", err)
	}
}

func TestSubmitSnapshotsDisabledPolicyAndNeverDeliversOnRetry(t *testing.T) {
	disabled := false
	st := &fakeStore{
		ok:                      true,
		sessionAutoInjectReview: &disabled,
		run: domain.ReviewRun{
			ID: "run-1", SessionID: "mer-1", BatchID: "batch-1", PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunRunning,
		},
		prs: []domain.PullRequest{{URL: "pr1", HeadSHA: "sha1"}},
	}
	svc := New(nil, st)

	run, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictChangesRequested, "fix it", "987")
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != domain.ReviewRunCompleted || run.AutoInjectReview {
		t.Fatalf("disabled review = %+v", run)
	}

	enabled := true
	st.sessionAutoInjectReview = &enabled
	run, err = svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictChangesRequested, "fix it", "987")
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != domain.ReviewRunCompleted || run.AutoInjectReview {
		t.Fatalf("retry rewrote disabled review = %+v", run)
	}
}

func TestSubmitEmitsIdempotentReviewResultNotification(t *testing.T) {
	st := &fakeStore{
		ok:  true,
		run: domain.ReviewRun{ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/acme/app/pull/42", Status: domain.ReviewRunRunning},
		prs: []domain.PullRequest{{URL: "https://github.com/acme/app/pull/42", Number: 42, Title: "Fix checkout"}},
	}
	sink := &fakeNotificationSink{}
	svc := New(nil, st, WithNotificationSink(sink))

	for range 2 {
		if _, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictApproved, "looks good", "987"); err != nil {
			t.Fatalf("Submit: %v", err)
		}
	}
	if len(sink.intents) != 2 {
		t.Fatalf("notification attempts = %d, want 2 so durable source-key dedupe can recover retries", len(sink.intents))
	}
	for _, intent := range sink.intents {
		if intent.Type != domain.NotificationReviewCompleted || intent.SourceKey != "review_run:run-1" || intent.PRNumber != 42 || intent.PRTitle != "Fix checkout" {
			t.Fatalf("notification intent = %+v", intent)
		}
	}
}

func TestSubmitEmitsChangesRequestedNotification(t *testing.T) {
	st := &fakeStore{ok: true, run: domain.ReviewRun{
		ID: "run-2", SessionID: "mer-1", PRURL: "https://github.com/acme/app/pull/43", Status: domain.ReviewRunRunning,
	}}
	sink := &fakeNotificationSink{}
	svc := New(nil, st, WithNotificationSink(sink))

	if _, err := svc.Submit(context.Background(), "mer-1", "run-2", domain.VerdictChangesRequested, "fix it", ""); err != nil {
		t.Fatalf("Submit: %v", err)
	}
	if len(sink.intents) != 1 || sink.intents[0].Type != domain.NotificationReviewChangesRequested {
		t.Fatalf("notification intents = %+v", sink.intents)
	}
}

func TestSubmitManySkipsSupersededRunAndRecordsSiblings(t *testing.T) {
	now := time.Unix(100, 0).UTC()
	st := &fakeStore{
		ok: true,
		batchRuns: []domain.ReviewRun{
			{ID: "run-1", SessionID: "mer-1", BatchID: "batch-1", PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunRunning},
			// A newer-commit trigger superseded run-2 while the reviewer was still
			// working on the original batch.
			{ID: "run-2", SessionID: "mer-1", BatchID: "batch-1", PRURL: "pr2", TargetSHA: "sha2", Status: domain.ReviewRunFailed},
		},
		prs: []domain.PullRequest{{URL: "pr1", HeadSHA: "sha1"}, {URL: "pr2", HeadSHA: "sha2-new"}},
	}
	svc := New(nil, st, WithClock(func() time.Time { return now }))

	runs, err := svc.SubmitMany(context.Background(), "mer-1", []SubmittedReview{
		{RunID: "run-1", Verdict: domain.VerdictChangesRequested, Body: "fix pr1"},
		{RunID: "run-2", Verdict: domain.VerdictChangesRequested, Body: "fix pr2"},
	})
	if err != nil {
		t.Fatalf("SubmitMany must record valid siblings when one run was superseded: %v", err)
	}
	if len(runs) != 1 || runs[0].ID != "run-1" || runs[0].Status != domain.ReviewRunCompleted {
		t.Fatalf("want only run-1 recorded, got %+v", runs)
	}
}

func TestSingleSubmitAfterSupersededSibling(t *testing.T) {
	st := &fakeStore{
		ok: true,
		batchRuns: []domain.ReviewRun{
			{ID: "stale", SessionID: "mer-1", BatchID: "batch", PRURL: "pr1", Status: domain.ReviewRunSuperseded},
			{ID: "current", SessionID: "mer-1", BatchID: "batch", PRURL: "pr2", TargetSHA: "sha2", Status: domain.ReviewRunRunning},
		},
		prs: []domain.PullRequest{{URL: "pr2", HeadSHA: "sha2"}},
	}
	svc := New(nil, st)
	if _, err := svc.Submit(context.Background(), "mer-1", "stale", domain.VerdictApproved, "ok", ""); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "superseded: stale") {
		t.Fatalf("expected superseded run error, got %v", err)
	}
	run, err := svc.Submit(context.Background(), "mer-1", "current", domain.VerdictApproved, "ok", "")
	if err != nil || run.ID != "current" || run.Status != domain.ReviewRunCompleted {
		t.Fatalf("submit current sibling = %+v, %v", run, err)
	}
}

func TestSubmitManyRejectsOnlySupersededRuns(t *testing.T) {
	st := &fakeStore{
		ok: true,
		batchRuns: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", BatchID: "batch-1", PRURL: "pr1", TargetSHA: "sha1", Status: domain.ReviewRunCancelled,
		}},
	}
	svc := New(nil, st)

	if _, err := svc.SubmitMany(context.Background(), "mer-1", []SubmittedReview{{
		RunID: "run-1", Verdict: domain.VerdictApproved,
	}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("err = %v, want ErrInvalid", err)
	} else if !strings.Contains(err.Error(), "superseded: run-1") {
		t.Fatalf("err = %v, want rejected run id", err)
	}
}

func TestSubmitCompletedRetryRejectsDifferentRecordedFields(t *testing.T) {
	tests := []struct {
		name           string
		body           string
		githubReviewID string
	}{
		{name: "different body", body: "different", githubReviewID: "987"},
		{name: "different review id", body: "fix it", githubReviewID: "654"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			st := &fakeStore{ok: true, run: domain.ReviewRun{
				ID: "run-1", SessionID: "mer-1", PRURL: "pr1", TargetSHA: "sha1",
				Status: domain.ReviewRunCompleted, Verdict: domain.VerdictChangesRequested,
				Body: "fix it", GithubReviewID: "987",
			}}
			svc := New(nil, st)

			if _, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictChangesRequested, tt.body, tt.githubReviewID); !errors.Is(err, ErrInvalid) {
				t.Fatalf("err = %v, want ErrInvalid", err)
			}
			if st.updateCalls != 0 {
				t.Fatalf("mismatched retry should not rewrite: update=%d", st.updateCalls)
			}
		})
	}
}

// recordingSink captures what the review service reports.
type recordingSink struct{ events []ports.TelemetryEvent }

func (r *recordingSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	r.events = append(r.events, ev)
}
func (r *recordingSink) Close(context.Context) error { return nil }

func (r *recordingSink) named(name string) []ports.TelemetryEvent {
	var out []ports.TelemetryEvent
	for _, ev := range r.events {
		if ev.Name == name {
			out = append(out, ev)
		}
	}
	return out
}

// Code review shipped with no telemetry at all, so there was no way to tell
// whether reviewers approve or request changes. This pins the outcome event.
func TestSubmitReportsReviewOutcome(t *testing.T) {
	created := time.Date(2026, 8, 4, 10, 0, 0, 0, time.UTC)
	store := &fakeStore{
		ok: true,
		run: domain.ReviewRun{
			ID: "run-1", SessionID: "worker-1", Status: domain.ReviewRunRunning,
			Harness: "claude-code", CreatedAt: created,
			PRURL: "https://github.com/acme/secret-repo/pull/7", TargetSHA: "deadbeefcafe",
		},
	}
	sink := &recordingSink{}
	svc := New(nil, store,
		WithTelemetry(sink),
		WithClock(func() time.Time { return created.Add(90 * time.Second) }),
	)

	ctx := context.WithValue(context.Background(), middleware.RequestIDKey, "req-1")
	if _, err := svc.Submit(ctx, "worker-1", "run-1",
		domain.VerdictChangesRequested, "please rename this", "gh-review-42"); err != nil {
		t.Fatalf("Submit: %v", err)
	}

	got := sink.named("ao.reviews.submitted")
	if len(got) != 1 {
		t.Fatalf("ao.reviews.submitted count = %d, want 1", len(got))
	}
	p := got[0].Payload
	if p["verdict"] != string(domain.VerdictChangesRequested) {
		t.Fatalf("verdict = %#v, want changes_requested", p["verdict"])
	}
	if p["harness"] != "claude-code" {
		t.Fatalf("harness = %#v, want claude-code", p["harness"])
	}
	if p["duration_ms"] != int64(90_000) {
		t.Fatalf("duration_ms = %#v, want 90000", p["duration_ms"])
	}
	if p["posted_to_provider"] != true {
		t.Fatalf("posted_to_provider = %#v, want true", p["posted_to_provider"])
	}
	if got[0].SessionID == nil || *got[0].SessionID != "worker-1" {
		t.Fatalf("SessionID = %#v, want worker-1", got[0].SessionID)
	}
	// The emit path detaches from the request context on purpose; the request id
	// must still be carried so review rows join to the HTTP request.
	if got[0].RequestID != "req-1" {
		t.Fatalf("RequestID = %q, want req-1", got[0].RequestID)
	}
}

// The review body is reviewer prose about someone's source code, and the PR URL
// and SHA identify the repository. None may ever reach the payload, regardless of
// what the daemon's remote allowlist would strip later.
func TestSubmitNeverReportsReviewProseOrRepoIdentifiers(t *testing.T) {
	store := &fakeStore{
		ok: true,
		run: domain.ReviewRun{
			ID: "run-1", SessionID: "worker-1", Status: domain.ReviewRunRunning,
			Harness: "codex", CreatedAt: time.Now().UTC(),
			PRURL: "https://github.com/acme/secret-repo/pull/7", TargetSHA: "deadbeefcafe",
		},
	}
	sink := &recordingSink{}
	svc := New(nil, store, WithTelemetry(sink))

	body := "leaks credentials in src/config/prod.ts"
	if _, err := svc.Submit(context.Background(), "worker-1", "run-1",
		domain.VerdictChangesRequested, body, ""); err != nil {
		t.Fatalf("Submit: %v", err)
	}

	for _, ev := range sink.events {
		for key, value := range ev.Payload {
			text, ok := value.(string)
			if !ok {
				continue
			}
			for _, forbidden := range []string{body, "secret-repo", "deadbeefcafe", "prod.ts", "github.com"} {
				if strings.Contains(text, forbidden) {
					t.Fatalf("payload %q leaked %q: %q", key, forbidden, text)
				}
			}
		}
		if _, ok := ev.Payload["body"]; ok {
			t.Fatalf("payload carries a body key: %#v", ev.Payload)
		}
	}
	if p := sink.named("ao.reviews.submitted")[0].Payload; p["posted_to_provider"] != false {
		t.Fatalf("posted_to_provider = %#v, want false when nothing was posted", p["posted_to_provider"])
	}
}

// Re-submitting an already-complete run is idempotent in the store, so it must be
// idempotent in telemetry too, or a retrying reviewer would double-count verdicts.
func TestResubmitDoesNotDoubleReport(t *testing.T) {
	store := &fakeStore{
		ok: true,
		run: domain.ReviewRun{
			ID: "run-1", SessionID: "worker-1", Status: domain.ReviewRunRunning,
			Harness: "opencode", CreatedAt: time.Now().UTC(),
		},
	}
	sink := &recordingSink{}
	svc := New(nil, store, WithTelemetry(sink))

	for i := 0; i < 3; i++ {
		if _, err := svc.Submit(context.Background(), "worker-1", "run-1",
			domain.VerdictApproved, "", ""); err != nil {
			t.Fatalf("Submit %d: %v", i, err)
		}
	}
	if got := len(sink.named("ao.reviews.submitted")); got != 1 {
		t.Fatalf("ao.reviews.submitted count = %d, want 1 across three submits", got)
	}
}

// Every existing caller constructs the service without a sink, so an unwired
// service must stay silent rather than panic.
func TestServiceWithoutTelemetrySinkStaysSilent(t *testing.T) {
	store := &fakeStore{
		ok:  true,
		run: domain.ReviewRun{ID: "run-1", SessionID: "worker-1", Status: domain.ReviewRunRunning},
	}
	svc := New(nil, store)
	if _, err := svc.Submit(context.Background(), "worker-1", "run-1", domain.VerdictApproved, "", ""); err != nil {
		t.Fatalf("Submit without a sink: %v", err)
	}
}

// reviewErrorKind must distinguish the engine's sentinels. They are wrapped with
// %w and only become *apierr.Error at the HTTP boundary, so the generic
// classifier would report every trigger failure as "internal" and the
// trigger_failed event's error_kind could never say why.
func TestReviewErrorKindClassifiesEngineSentinels(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"invalid", fmt.Errorf("%w: no PR", reviewcore.ErrInvalid), "invalid"},
		{"not_found", fmt.Errorf("%w: worker gone", reviewcore.ErrNotFound), "not_found"},
		{"agent_unavailable", fmt.Errorf("%w", ports.ErrAgentBinaryNotFound), "agent_unavailable"},
		{"fallback_internal", errors.New("something unexpected"), "internal"},
	}
	for _, c := range cases {
		if got := reviewErrorKind(c.err); got != c.want {
			t.Errorf("%s: reviewErrorKind = %q, want %q", c.name, got, c.want)
		}
	}
}

// An automatic pass was previously invisible: only the manual Trigger emitted,
// so auto-review could not be told apart from manual review anywhere
// downstream even though the two answer different product questions.
func TestTriggerReportsWhoStartedThePass(t *testing.T) {
	cases := []struct {
		name string
		call func(*Service) error
		want string
	}{
		{"manual", func(s *Service) error {
			_, err := s.TriggerRequested(context.Background(), "worker-1", TriggerRequest{Config: domain.AgentConfig{}})
			return err
		}, "manual"},
		{"auto", func(s *Service) error {
			_, err := s.TriggerAuto(context.Background(), "worker-1", "claude-code")
			return err
		}, "auto"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sink := &recordingSink{}
			svc := New(nil, &fakeStore{}, WithTelemetry(sink))
			svc.engineTrigger = func(
				_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions,
			) (reviewcore.TriggerResult, error) {
				return reviewcore.TriggerResult{
					Run:         domain.ReviewRun{Harness: "claude-code"},
					CreatedRuns: []domain.ReviewRun{{ID: "run-1"}},
				}, nil
			}
			if err := c.call(svc); err != nil {
				t.Fatalf("trigger: %v", err)
			}
			got := sink.named("ao.reviews.triggered")
			if len(got) != 1 {
				t.Fatalf("ao.reviews.triggered count = %d, want 1", len(got))
			}
			if got[0].Payload["trigger"] != c.want {
				t.Fatalf("trigger = %#v, want %q", got[0].Payload["trigger"], c.want)
			}
			if _, ok := got[0].Payload["reused"]; ok {
				t.Fatalf("reused is still present: %#v", got[0].Payload["reused"])
			}
		})
	}
}

func TestTriggerFailureReportsWhichPassFailed(t *testing.T) {
	sink := &recordingSink{}
	svc := New(nil, &fakeStore{}, WithTelemetry(sink))
	svc.engineTrigger = func(
		_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions,
	) (reviewcore.TriggerResult, error) {
		return reviewcore.TriggerResult{}, fmt.Errorf("%w: no PR", reviewcore.ErrInvalid)
	}

	if _, err := svc.TriggerAuto(context.Background(), "worker-1", "codex"); err == nil {
		t.Fatal("TriggerAuto: want error")
	}
	if got := sink.named("ao.reviews.triggered"); len(got) != 0 {
		t.Fatalf("ao.reviews.triggered count = %d, want 0 on failure", len(got))
	}
	got := sink.named("ao.reviews.trigger_failed")
	if len(got) != 1 {
		t.Fatalf("ao.reviews.trigger_failed count = %d, want 1", len(got))
	}
	if got[0].Payload["error_kind"] != "invalid" || got[0].Payload["trigger"] != "auto" {
		t.Fatalf("payload = %#v, want error_kind=invalid trigger=auto", got[0].Payload)
	}
}

func TestTriggerRejectsInvalidReviewerConfigBeforeEngine(t *testing.T) {
	sink := &recordingSink{}
	svc := New(nil, &fakeStore{}, WithTelemetry(sink))
	called := false
	svc.engineTrigger = func(
		_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions,
	) (reviewcore.TriggerResult, error) {
		called = true
		return reviewcore.TriggerResult{}, nil
	}

	if _, err := svc.TriggerRequested(context.Background(), "worker-1", TriggerRequest{Config: domain.AgentConfig{Mode: "turbo"}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("err = %v, want ErrInvalid", err)
	}
	if called {
		t.Fatal("engineTrigger should not run for invalid config")
	}
	got := sink.named("ao.reviews.trigger_failed")
	if len(got) != 1 {
		t.Fatalf("ao.reviews.trigger_failed count = %d, want 1", len(got))
	}
	if got[0].Payload["error_kind"] != "invalid" || got[0].Payload["trigger"] != "manual" {
		t.Fatalf("payload = %#v, want error_kind=invalid trigger=manual", got[0].Payload)
	}
}

// The submitted event has to carry enough to tell a shallow automatic approval
// apart from a substantial manual changes-requested pass.
func TestSubmitReportsPassShapeNotItsContents(t *testing.T) {
	policyOff := false
	store := &fakeStore{
		ok: true,
		run: domain.ReviewRun{
			ID: "run-1", SessionID: "worker-1", Status: domain.ReviewRunRunning,
			Harness: "codex", TriggerSource: domain.ReviewTriggerAuto, CreatedAt: time.Now().UTC(),
		},
		sessionAutoInjectReview: &policyOff,
	}
	sink := &recordingSink{}
	svc := New(nil, store, WithTelemetry(sink))

	body := "rename this symbol"
	if _, err := svc.Submit(context.Background(), "worker-1", "run-1",
		domain.VerdictChangesRequested, body, ""); err != nil {
		t.Fatalf("Submit: %v", err)
	}
	p := sink.named("ao.reviews.submitted")[0].Payload
	if p["trigger"] != string(domain.ReviewTriggerAuto) {
		t.Fatalf("trigger = %#v, want auto", p["trigger"])
	}
	if p["body_bytes"] != len(body) {
		t.Fatalf("body_bytes = %#v, want %d", p["body_bytes"], len(body))
	}
	if p["auto_inject"] != false {
		t.Fatalf("auto_inject = %#v, want false for a session with the policy off", p["auto_inject"])
	}
}
func TestRestartedManualPassIsNotReportedAsReused(t *testing.T) {
	sink := &recordingSink{}
	svc := New(nil, &fakeStore{}, WithTelemetry(sink))
	svc.engineTrigger = func(
		_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions,
	) (reviewcore.TriggerResult, error) {
		return reviewcore.TriggerResult{Run: domain.ReviewRun{Harness: "codex"}, Created: true, CreatedRuns: nil}, nil
	}

	if _, err := svc.TriggerRequested(context.Background(), "worker-1", TriggerRequest{Config: domain.AgentConfig{Model: "gpt-5-mini"}}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	got := sink.named("ao.reviews.triggered")
	if len(got) != 1 {
		t.Fatalf("ao.reviews.triggered count = %d, want 1", len(got))
	}
	if _, ok := got[0].Payload["reused"]; ok || got[0].Payload["created_runs"] != 0 {
		t.Fatalf("payload = %#v, want reused=false created_runs=0 for a restart", got[0].Payload)
	}
}

func TestReusedManualPassDoesNotReportNewReview(t *testing.T) {
	sink := &recordingSink{}
	svc := New(nil, &fakeStore{}, WithTelemetry(sink))
	svc.engineTrigger = func(
		_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions,
	) (reviewcore.TriggerResult, error) {
		return reviewcore.TriggerResult{Run: domain.ReviewRun{Harness: "codex"}, CreatedRuns: nil}, nil
	}

	if _, err := svc.TriggerRequested(context.Background(), "worker-1", TriggerRequest{Config: domain.AgentConfig{}}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	got := sink.named("ao.reviews.triggered")
	if len(got) != 0 {
		t.Fatalf("ao.reviews.triggered count = %d, want 0 for reuse", len(got))
	}
	if n := len(sink.events); n != 0 {
		t.Fatalf("emitted %d events, want none for a manual reuse", n)
	}
}

// An automatic sweep with an existing review or a skipped session is not a
// newly triggered review.
func TestReusedOrSkippedAutoPassDoesNotCountAsTriggered(t *testing.T) {
	cases := []struct {
		name    string
		result  reviewcore.TriggerResult
		harness any
	}{
		{"reused: a reviewer is already running", reviewcore.TriggerResult{
			Run: domain.ReviewRun{Harness: "claude-code"}, CreatedRuns: nil,
		}, "claude-code"},
		{"skipped: the session changed under the coordinator", reviewcore.TriggerResult{
			SkipReason: "worker_active",
		}, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sink := &recordingSink{}
			svc := New(nil, &fakeStore{}, WithTelemetry(sink))
			svc.engineTrigger = func(
				_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions,
			) (reviewcore.TriggerResult, error) {
				return c.result, nil
			}

			for i := 0; i < 6; i++ {
				if _, err := svc.TriggerAuto(context.Background(), "worker-1", "claude-code"); err != nil {
					t.Fatalf("TriggerAuto %d: %v", i, err)
				}
			}
			got := sink.named("ao.reviews.triggered")
			if len(got) != 0 {
				t.Fatalf("ao.reviews.triggered count = %d, want 0", len(got))
			}
			if failed := sink.named("ao.reviews.trigger_failed"); len(failed) != 0 {
				t.Fatalf("ao.reviews.trigger_failed count = %d, want 0", len(failed))
			}
		})
	}
}

func TestTriggerRequestedEnablesAutoInjectOnlyAfterAPassStarts(t *testing.T) {
	off := false
	st := &fakeStore{sessionAutoInjectReview: &off}
	sink := &recordingSink{}
	svc := New(nil, st, WithTelemetry(sink))
	var gotOpts reviewcore.TriggerOptions
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, opts reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		gotOpts = opts
		return reviewcore.TriggerResult{Created: true, CreatedRuns: []domain.ReviewRun{{ID: "run-1"}}}, nil
	}

	out, err := svc.TriggerRequested(context.Background(), "worker-1", TriggerRequest{
		Harness: domain.ReviewerCodex, Source: domain.ReviewTriggerAgent, RejectReviewedHead: true, EnableAutoInject: true,
	})
	if err != nil {
		t.Fatalf("TriggerRequested: %v", err)
	}
	if !out.AutoInjectEnabled || len(st.autoInjectSets) != 1 || !st.autoInjectSets[0] {
		t.Fatalf("outcome=%+v sets=%v, want auto-inject turned on once", out, st.autoInjectSets)
	}
	if gotOpts.Source != domain.ReviewTriggerAgent || !gotOpts.RejectReviewedHead || gotOpts.Harness != domain.ReviewerCodex {
		t.Fatalf("engine opts = %+v, want the request forwarded", gotOpts)
	}
	if got := sink.named("ao.reviews.triggered"); len(got) != 1 || got[0].Payload["trigger"] != "agent" {
		t.Fatalf("triggered events = %+v, want one agent trigger", got)
	}

	// Already on: nothing to change and nothing to report.
	out, err = svc.TriggerRequested(context.Background(), "worker-1", TriggerRequest{Source: domain.ReviewTriggerAgent, EnableAutoInject: true})
	if err != nil {
		t.Fatalf("second TriggerRequested: %v", err)
	}
	if out.AutoInjectEnabled || len(st.autoInjectSets) != 1 {
		t.Fatalf("outcome=%+v sets=%v, want no second write", out, st.autoInjectSets)
	}
}

func TestTriggerRequestedLeavesAutoInjectWhenTheTriggerIsRejected(t *testing.T) {
	off := false
	st := &fakeStore{sessionAutoInjectReview: &off}
	svc := New(nil, st)
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		return reviewcore.TriggerResult{}, fmt.Errorf("%w: PR #1 head abc was already reviewed", reviewcore.ErrHeadAlreadyReviewed)
	}

	_, err := svc.TriggerRequested(context.Background(), "worker-1", TriggerRequest{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true, EnableAutoInject: true})
	if !errors.Is(err, ErrHeadAlreadyReviewed) || !errors.Is(err, ErrConflict) {
		t.Fatalf("err = %v, want ErrHeadAlreadyReviewed", err)
	}
	if len(st.autoInjectSets) != 0 {
		t.Fatalf("a rejected trigger changed auto-inject: %v", st.autoInjectSets)
	}
	if kind := reviewErrorKind(err); kind != "conflict" {
		t.Fatalf("error kind = %q, want conflict", kind)
	}
}

func TestTriggerRequestedRejectsDaemonOnlySourceAndContradictoryPolicy(t *testing.T) {
	svc := New(nil, &fakeStore{})
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		t.Fatal("engine must not run")
		return reviewcore.TriggerResult{}, nil
	}
	for _, req := range []TriggerRequest{
		{Source: domain.ReviewTriggerAuto},
		{Source: "robot"},
		{Rerun: true, RejectReviewedHead: true},
	} {
		if _, err := svc.TriggerRequested(context.Background(), "worker-1", req); !errors.Is(err, ErrInvalid) {
			t.Fatalf("req %+v: err = %v, want ErrInvalid", req, err)
		}
	}
}

type fakePRRefresher struct {
	calls []string
	err   map[string]error
	// order records refreshes relative to the engine trigger.
	order *[]string
	// branchPRs, otherAuthorPRs, and findErr answer FindBranchPRs; finds
	// counts the lookups.
	branchPRs      []string
	otherAuthorPRs []string
	findErr        error
	finds          int
}

func (f *fakePRRefresher) FindBranchPRs(context.Context, domain.SessionID) (BranchPRs, error) {
	f.finds++
	return BranchPRs{Own: f.branchPRs, OtherAuthor: f.otherAuthorPRs}, f.findErr
}

func (f *fakePRRefresher) RefreshPR(_ context.Context, _ domain.SessionID, prURL string) error {
	f.calls = append(f.calls, prURL)
	if f.order != nil {
		*f.order = append(*f.order, "refresh "+prURL)
	}
	return f.err[prURL]
}

// A requested review fetches the worker's open PRs fresh first, so it reviews
// the commit really on the PR, and only then plans the pass.
func TestTriggerRequestedRefreshesOpenPRsBeforePlanning(t *testing.T) {
	var order []string
	st := &fakeStore{prs: []domain.PullRequest{
		{URL: "https://api/pr/1", HTMLURL: "https://github.com/o/r/pull/1"},
		{URL: "https://api/pr/2", HTMLURL: "https://github.com/o/r/pull/2", Merged: true},
	}}
	refresher := &fakePRRefresher{order: &order, err: map[string]error{"https://github.com/o/r/pull/1": errors.New("provider down")}}
	svc := New(nil, st, WithPRRefresher(refresher))
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		order = append(order, "trigger")
		return reviewcore.TriggerResult{Created: true}, nil
	}

	if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true}); err != nil {
		t.Fatalf("a failed best-effort refresh must fall back to stored facts: %v", err)
	}
	if strings.Join(order, ",") != "refresh https://github.com/o/r/pull/1,trigger" {
		t.Fatalf("order = %v, want the open PR refreshed (merged one skipped) before planning", order)
	}

	order = nil
	if _, err := svc.TriggerAuto(context.Background(), "mer-1", "claude-code"); err != nil {
		t.Fatal(err)
	}
	if strings.Join(order, ",") != "trigger" {
		t.Fatalf("auto-review must not refresh (the observer just ran): %v", order)
	}
}

// Naming a PR AO does not track yet attaches it and reviews only it. If it
// cannot be fetched there is nothing to review, so that is an error.
func TestTriggerRequestedNamedPRAttachesItAndTargetsIt(t *testing.T) {
	st := &fakeStore{}
	refresher := &fakePRRefresher{}
	svc := New(nil, st, WithPRRefresher(refresher))
	var got reviewcore.TriggerOptions
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, opts reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		got = opts
		return reviewcore.TriggerResult{Created: true}, nil
	}
	url := "https://github.com/o/r/pull/9"
	if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent, PRURL: " " + url + " "}); err != nil {
		t.Fatalf("TriggerRequested: %v", err)
	}
	if len(refresher.calls) != 1 || refresher.calls[0] != url || got.PRURL != url {
		t.Fatalf("refresh=%v target=%q, want the named PR attached then targeted", refresher.calls, got.PRURL)
	}

	refresher.err = map[string]error{url: fmt.Errorf("%w: owned", reviewcore.ErrPROwnedElsewhere)}
	if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{PRURL: url}); !errors.Is(err, ErrPROwnedElsewhere) {
		t.Fatalf("err = %v, want the attach failure for an untracked PR", err)
	}
}

type recordingReviewRefresher struct{ prURLs []string }

func (r *recordingReviewRefresher) RequestReviewRefresh(prURL string) {
	r.prURLs = append(r.prURLs, prURL)
}

func TestSubmitRequestsReviewRefreshForProviderPostedReview(t *testing.T) {
	const prURL = "https://github.com/acme/app/pull/42"
	st := &fakeStore{
		ok:  true,
		run: domain.ReviewRun{ID: "run-1", SessionID: "mer-1", PRURL: prURL, Status: domain.ReviewRunRunning},
		prs: []domain.PullRequest{{URL: prURL, Number: 42}},
	}
	refresher := &recordingReviewRefresher{}
	svc := New(nil, st, WithThreadRefresher(refresher))

	for range 2 {
		if _, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictApproved, "looks good", "987"); err != nil {
			t.Fatalf("Submit: %v", err)
		}
	}
	if len(refresher.prURLs) != 1 || refresher.prURLs[0] != prURL {
		t.Fatalf("refresh requests = %v, want one for %s", refresher.prURLs, prURL)
	}

	st.run = domain.ReviewRun{ID: "run-2", SessionID: "mer-1", PRURL: prURL, Status: domain.ReviewRunRunning}
	if _, err := svc.Submit(context.Background(), "mer-1", "run-2", domain.VerdictApproved, "looks good", ""); err != nil {
		t.Fatalf("Submit without provider review: %v", err)
	}
	if len(refresher.prURLs) != 1 {
		t.Fatalf("a review not posted to the provider requested a refresh: %v", refresher.prURLs)
	}
}

// A review requested right after opening a PR, before the SCM observer has
// discovered it, attaches the one open PR from the worker's branch and
// reviews it instead of failing.
func TestTriggerRequestedAttachesTheBranchPRWhenNoneIsTracked(t *testing.T) {
	var order []string
	url := "https://github.com/o/r/pull/9"
	refresher := &fakePRRefresher{order: &order, branchPRs: []string{url}}
	svc := New(nil, &fakeStore{}, WithPRRefresher(refresher))
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		order = append(order, "trigger")
		return reviewcore.TriggerResult{Created: true}, nil
	}
	if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent}); err != nil {
		t.Fatalf("TriggerRequested: %v", err)
	}
	if strings.Join(order, ",") != "refresh "+url+",trigger" {
		t.Fatalf("order = %v, want the branch PR attached before planning", order)
	}

	// A failed lookup says so, with the exact retry, instead of claiming the
	// branch has no PR.
	order = nil
	refresher.branchPRs, refresher.findErr = nil, errors.New("provider down")
	_, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent})
	if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "could not look up open PRs") || !strings.Contains(err.Error(), "`ao review trigger mer-1 --pr <url>`") {
		t.Fatalf("err = %v, want a lookup failure with the exact retry", err)
	}
	if len(order) != 0 {
		t.Fatalf("order = %v, want no attach and no planning", order)
	}
}

// A branch PR that cannot be attached right after the lookup found it (closed
// in between) is reported as found but not attached, keeping the claim's
// error class, and no review starts.
func TestTriggerRequestedReportsABranchPRThatCouldNotBeAttached(t *testing.T) {
	url := "https://github.com/o/r/pull/9"
	claimErr := fmt.Errorf("%w: pull request %s was not found on the provider", ErrNotFound, url)
	refresher := &fakePRRefresher{branchPRs: []string{url}, err: map[string]error{url: claimErr}}
	svc := New(nil, &fakeStore{}, WithPRRefresher(refresher))
	svc.engineTrigger = func(context.Context, domain.SessionID, reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		t.Fatal("a PR that could not be attached must not start a review")
		return reviewcore.TriggerResult{}, nil
	}
	_, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want the claim's ErrNotFound kept", err)
	}
	for _, want := range []string{"found PR " + url + " on worker \"mer-1\"'s branch but could not attach it", "`ao review trigger mer-1 --pr " + url + "`"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %v, want it to contain %s", err, want)
		}
	}
}

// The engine may say the worker's branch has no open PR only when a lookup
// ran and found none, not when it was skipped.
func TestTriggerRequestedTellsTheEngineWhetherTheBranchLookupFoundNone(t *testing.T) {
	var got []bool
	trigger := func(_ context.Context, _ domain.SessionID, opts reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		got = append(got, opts.BranchPRLookupFoundNone)
		return reviewcore.TriggerResult{Created: true}, nil
	}
	open := &fakeStore{prs: []domain.PullRequest{{URL: "https://github.com/o/r/pull/8"}}}
	for _, svc := range []*Service{
		New(nil, &fakeStore{}, WithPRRefresher(&fakePRRefresher{})),
		New(nil, &fakeStore{}, WithPRRefresher(namedPRRefresher{})),
		New(nil, open, WithPRRefresher(&fakePRRefresher{})),
		New(nil, &fakeStore{}),
	} {
		svc.engineTrigger = trigger
		if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent}); err != nil {
			t.Fatalf("TriggerRequested: %v", err)
		}
	}
	if fmt.Sprint(got) != "[true false false false]" {
		t.Fatalf("lookup found none = %v, want true only after a lookup that found nothing", got)
	}
}

// namedPRRefresher refreshes named PRs but cannot look up a branch's PRs.
type namedPRRefresher struct{}

func (namedPRRefresher) RefreshPR(context.Context, domain.SessionID, string) error { return nil }

// A session whose tracked PR was closed or merged may have opened a new PR on
// the same branch. With no open tracked PR, the branch lookup still runs and
// attaches it.
func TestTriggerRequestedAttachesTheBranchPRWhenOnlyAClosedPRIsTracked(t *testing.T) {
	var order []string
	url := "https://github.com/o/r/pull/9"
	st := &fakeStore{prs: []domain.PullRequest{{URL: "https://api/pr/8", HTMLURL: "https://github.com/o/r/pull/8", Closed: true}}}
	refresher := &fakePRRefresher{order: &order, branchPRs: []string{url}}
	svc := New(nil, st, WithPRRefresher(refresher))
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, _ reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		order = append(order, "trigger")
		return reviewcore.TriggerResult{Created: true}, nil
	}
	if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent, RejectReviewedHead: true}); err != nil {
		t.Fatalf("TriggerRequested: %v", err)
	}
	if strings.Join(order, ",") != "refresh "+url+",trigger" {
		t.Fatalf("order = %v, want the open branch PR attached before planning", order)
	}
}

func TestTriggerRequestedNamesEachBranchPRWhenSeveralAreOpen(t *testing.T) {
	refresher := &fakePRRefresher{branchPRs: []string{"https://github.com/o/r/pull/9", "https://github.com/o/r/pull/10"}}
	svc := New(nil, &fakeStore{}, WithPRRefresher(refresher))
	svc.engineTrigger = func(context.Context, domain.SessionID, reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		t.Fatal("ambiguous branch PRs must not start a review")
		return reviewcore.TriggerResult{}, nil
	}
	_, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent})
	if !errors.Is(err, ErrInvalid) {
		t.Fatalf("err = %v, want ErrInvalid", err)
	}
	for _, want := range []string{"`ao review trigger mer-1 --pr https://github.com/o/r/pull/9`", "`ao review trigger mer-1 --pr https://github.com/o/r/pull/10`"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %v, want it to contain %s", err, want)
		}
	}
	if len(refresher.calls) != 0 {
		t.Fatalf("attached %v, want nothing attached", refresher.calls)
	}
}

// A PR another developer opened on a branch of the same name is not attached
// on its own, the rule the SCM observer follows; the error says a PR from
// another author was found and gives the --pr override.
func TestTriggerRequestedDoesNotAttachAnotherAuthorsBranchPR(t *testing.T) {
	url := "https://github.com/o/r/pull/9"
	refresher := &fakePRRefresher{otherAuthorPRs: []string{url}}
	svc := New(nil, &fakeStore{}, WithPRRefresher(refresher))
	svc.engineTrigger = func(context.Context, domain.SessionID, reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		t.Fatal("another author's PR must not start a review")
		return reviewcore.TriggerResult{}, nil
	}
	_, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent})
	if !errors.Is(err, ErrInvalid) {
		t.Fatalf("err = %v, want ErrInvalid", err)
	}
	for _, want := range []string{"found a PR from another author on its branch", "`ao review trigger mer-1 --pr " + url + "`"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("err = %v, want it to contain %s", err, want)
		}
	}
	if len(refresher.calls) != 0 {
		t.Fatalf("attached %v, want nothing attached", refresher.calls)
	}
}

// The worker's own PR is still attached when another author also has one on
// a branch of the same name.
func TestTriggerRequestedAttachesTheOwnBranchPRBesideAnotherAuthors(t *testing.T) {
	var order []string
	own := "https://github.com/o/r/pull/9"
	refresher := &fakePRRefresher{order: &order, branchPRs: []string{own}, otherAuthorPRs: []string{"https://github.com/o/r/pull/10"}}
	svc := New(nil, &fakeStore{}, WithPRRefresher(refresher))
	svc.engineTrigger = func(context.Context, domain.SessionID, reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		order = append(order, "trigger")
		return reviewcore.TriggerResult{Created: true}, nil
	}
	if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent}); err != nil {
		t.Fatalf("TriggerRequested: %v", err)
	}
	if strings.Join(order, ",") != "refresh "+own+",trigger" {
		t.Fatalf("order = %v, want only the worker's own PR attached", order)
	}
}

// Naming a PR with --pr stays the override: it is attached as named, without
// a branch lookup or an authorship check.
func TestTriggerRequestedNamedPRSkipsTheBranchLookup(t *testing.T) {
	var order []string
	url := "https://github.com/o/r/pull/9"
	refresher := &fakePRRefresher{order: &order, otherAuthorPRs: []string{url}}
	svc := New(nil, &fakeStore{}, WithPRRefresher(refresher))
	svc.engineTrigger = func(_ context.Context, _ domain.SessionID, opts reviewcore.TriggerOptions) (reviewcore.TriggerResult, error) {
		order = append(order, "trigger "+opts.PRURL)
		return reviewcore.TriggerResult{Created: true}, nil
	}
	if _, err := svc.TriggerRequested(context.Background(), "mer-1", TriggerRequest{Source: domain.ReviewTriggerAgent, PRURL: url}); err != nil {
		t.Fatalf("TriggerRequested: %v", err)
	}
	if strings.Join(order, ",") != "refresh "+url+",trigger "+url || refresher.finds != 0 {
		t.Fatalf("order = %v finds = %d, want the named PR attached and reviewed without a branch lookup", order, refresher.finds)
	}
}

type fakeReviewPublisher struct {
	requests []ports.SCMReviewPostRequest
	errs     []error
}

func (f *fakeReviewPublisher) PublishReview(_ context.Context, request ports.SCMReviewPostRequest) (ports.SCMReviewPostResult, error) {
	f.requests = append(f.requests, request)
	if n := len(f.requests); n <= len(f.errs) && f.errs[n-1] != nil {
		return ports.SCMReviewPostResult{}, f.errs[n-1]
	}
	return ports.SCMReviewPostResult{ID: "555"}, nil
}

// A reviewer without GitHub write access submits only to AO, and AO posts the
// review. It posts each run once: a refused post can be corrected and posted
// again, an unclear answer never is.
func TestSubmitPublishesTheReviewItself(t *testing.T) {
	const prURL = "https://github.com/o/r/pull/1"
	finding := domain.ReviewFinding{Path: "calc.py", Line: 10, Body: "[P2] median is off by one"}
	setup := func(errs ...error) (*fakeStore, *fakeReviewPublisher, *Service) {
		st := &fakeStore{
			ok:  true,
			run: domain.ReviewRun{ID: "run-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: prURL, TargetSHA: "sha1", Status: domain.ReviewRunRunning},
			prs: []domain.PullRequest{{URL: prURL, Provider: "github", Repo: "o/r", Number: 1, HeadSHA: "sha1"}},
		}
		pub := &fakeReviewPublisher{errs: errs}
		return st, pub, New(nil, st, WithReviewPublisher(pub))
	}
	submit := func(t *testing.T, svc *Service, findings ...domain.ReviewFinding) domain.ReviewRun {
		t.Helper()
		runs, err := svc.SubmitMany(context.Background(), "mer-1", []SubmittedReview{{RunID: "run-1", Verdict: domain.VerdictChangesRequested, Body: "Fix median.", Findings: findings}})
		if err != nil {
			t.Fatalf("SubmitMany: %v", err)
		}
		return runs[0]
	}

	t.Run("posts once, marked as AO's", func(t *testing.T) {
		st, pub, svc := setup()
		run := submit(t, svc, finding)
		if len(pub.requests) != 1 {
			t.Fatalf("posts = %d, want 1", len(pub.requests))
		}
		req := pub.requests[0]
		if req.PR.Repo.Owner != "o" || req.PR.Repo.Name != "r" || req.PR.Number != 1 || req.CommitID != "sha1" {
			t.Fatalf("post target = %+v commit %q, want o/r#1 at sha1", req.PR, req.CommitID)
		}
		if !strings.Contains(req.Body, domain.ReviewRunMarker("run-1")) || len(req.Findings) != 1 || req.Findings[0] != finding {
			t.Fatalf("post = %+v, want the marked body and the finding", req)
		}
		if run.PublishState != domain.ReviewPublishPublished || run.GithubReviewID != "555" || st.run.GithubReviewID != "555" {
			t.Fatalf("run = %+v, stored %+v, want published as 555", run, st.run)
		}
		submit(t, svc, finding)
		if len(pub.requests) != 1 {
			t.Fatalf("a repeated submit posted again: %d posts", len(pub.requests))
		}
	})

	t.Run("a refused post is corrected and posted", func(t *testing.T) {
		st, pub, svc := setup(fmt.Errorf("%w: line 99 is not in the diff", ports.ErrSCMRejected))
		run := submit(t, svc, domain.ReviewFinding{Path: "calc.py", Line: 99, Body: "x"})
		if run.PublishState != domain.ReviewPublishFailed || !strings.Contains(run.PublishError, "line 99") {
			t.Fatalf("run = %+v, want failed with GitHub's reason", run)
		}
		run = submit(t, svc, finding)
		if len(pub.requests) != 2 || pub.requests[1].Findings[0] != finding || run.PublishState != domain.ReviewPublishPublished || st.run.GithubReviewID != "555" {
			t.Fatalf("after correction: posts %d, run %+v", len(pub.requests), run)
		}
	})

	t.Run("a delayed submit posts the corrected review", func(t *testing.T) {
		st, pub, svc := setup()
		st.beforeClaim = func() { st.run.Findings = []domain.ReviewFinding{finding} }
		run := submit(t, svc, domain.ReviewFinding{Path: "calc.py", Line: 99, Body: "x"})
		if len(pub.requests) != 1 || pub.requests[0].Findings[0] != finding || run.Findings[0] != finding {
			t.Fatalf("posts %+v, run %+v, want the stored finding posted", pub.requests, run)
		}
	})

	t.Run("a submit that lost the claim reports the post in progress", func(t *testing.T) {
		st, pub, svc := setup()
		st.beforeClaim = func() { st.run.PublishState = domain.ReviewPublishPublishing }
		if run := submit(t, svc, finding); len(pub.requests) != 0 || run.PublishState != domain.ReviewPublishPublishing {
			t.Fatalf("posts %d, run %+v, want publishing", len(pub.requests), run)
		}
	})

	t.Run("a correction that lost to another one reports the posted review", func(t *testing.T) {
		st, pub, svc := setup(fmt.Errorf("%w: line 99 is not in the diff", ports.ErrSCMRejected))
		submit(t, svc, finding)
		st.beforeClaim = func() { st.run.PublishState, st.run.GithubReviewID = domain.ReviewPublishPublished, "777" }
		if run := submit(t, svc, finding); len(pub.requests) != 1 || run.PublishState != domain.ReviewPublishPublished || run.GithubReviewID != "777" {
			t.Fatalf("posts %d, run %+v, want the other submit's review", len(pub.requests), run)
		}
	})

	t.Run("an expired request still returns the outcome", func(t *testing.T) {
		_, pub, svc := setup()
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if run, err := svc.Submit(ctx, "mer-1", "run-1", domain.VerdictApproved, "LGTM", ""); err != nil || len(pub.requests) != 1 || run.GithubReviewID != "555" {
			t.Fatalf("err %v, posts %d, run %+v, want it posted", err, len(pub.requests), run)
		}
	})

	t.Run("a blank body cannot request changes", func(t *testing.T) {
		_, pub, svc := setup()
		if _, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictChangesRequested, " \n", ""); !errors.Is(err, ErrInvalid) || len(pub.requests) != 0 {
			t.Fatalf("err = %v, posts %d, want ErrInvalid and no post", err, len(pub.requests))
		}
	})

	t.Run("an unclear answer is not posted again", func(t *testing.T) {
		_, pub, svc := setup(fmt.Errorf("%w: connection reset", ports.ErrSCMOutcomeUnknown))
		if run := submit(t, svc, finding); run.PublishState != domain.ReviewPublishUncertain {
			t.Fatalf("run = %+v, want uncertain", run)
		}
		submit(t, svc, finding)
		if len(pub.requests) != 1 {
			t.Fatalf("posts = %d, want 1", len(pub.requests))
		}
	})

	t.Run("a reviewer that posts first is never posted for", func(t *testing.T) {
		st, pub, svc := setup()
		st.run.Harness = domain.ReviewerCursor
		if run := submit(t, svc, finding); len(pub.requests) != 0 || run.PublishState != domain.ReviewPublishNone {
			t.Fatalf("posts %d, run %+v, want the verdict recorded only", len(pub.requests), run)
		}
	})

	t.Run("a provider without a review API keeps the verdict", func(t *testing.T) {
		_, _, svc := setup(fmt.Errorf("%w: reviews for provider gitlab", ports.ErrSCMUnsupported))
		if run := submit(t, svc, finding); run.Status != domain.ReviewRunCompleted || run.PublishState != domain.ReviewPublishNone || run.PublishError != "" {
			t.Fatalf("run = %+v, want completed with no publication", run)
		}
	})

	t.Run("a bad batch item does not hold back the one before it", func(t *testing.T) {
		st, pub, svc := setup()
		_, err := svc.SubmitMany(context.Background(), "mer-1", []SubmittedReview{
			{RunID: "run-1", Verdict: domain.VerdictApproved, Body: "LGTM"},
			{RunID: "run-1", Verdict: "bogus"},
		})
		if err == nil || len(pub.requests) != 1 || st.run.PublishState != domain.ReviewPublishPublished {
			t.Fatalf("err %v, posts %d, run %+v, want the first review posted", err, len(pub.requests), st.run)
		}
	})

	t.Run("a review the reviewer posted itself is not posted again", func(t *testing.T) {
		_, pub, svc := setup()
		run, err := svc.Submit(context.Background(), "mer-1", "run-1", domain.VerdictApproved, "LGTM", "987")
		if err != nil {
			t.Fatalf("Submit: %v", err)
		}
		if len(pub.requests) != 0 || run.PublishState != domain.ReviewPublishPublished || run.GithubReviewID != "987" {
			t.Fatalf("posts %d, run %+v, want the reviewer's review kept", len(pub.requests), run)
		}
	})
}
