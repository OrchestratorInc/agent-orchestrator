package pr

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
)

type fakeActionStore struct {
	pr          domain.PullRequest
	ok          bool
	checks      []domain.PullRequestCheck
	comments    []domain.PullRequestComment
	threads     []domain.PullRequestReviewThread
	reviews     []domain.PullRequestReview
	activeCount int
}

func (f *fakeActionStore) GetPR(context.Context, string) (domain.PullRequest, bool, error) {
	return f.pr, f.ok, nil
}

func (f *fakeActionStore) GetPRByNumber(_ context.Context, number int) (domain.PullRequest, bool, error) {
	return f.pr, f.ok && f.pr.Number == number, nil
}

func (f *fakeActionStore) CountActivePRsByNumber(context.Context, int) (int, error) {
	if f.activeCount > 0 {
		return f.activeCount, nil
	}
	if f.ok {
		return 1, nil
	}
	return 0, nil
}

func (f *fakeActionStore) ListChecks(context.Context, string) ([]domain.PullRequestCheck, error) {
	return append([]domain.PullRequestCheck(nil), f.checks...), nil
}

func (f *fakeActionStore) ListPRComments(context.Context, string) ([]domain.PullRequestComment, error) {
	return append([]domain.PullRequestComment(nil), f.comments...), nil
}

func (f *fakeActionStore) ListPRReviewThreads(context.Context, string) ([]domain.PullRequestReviewThread, error) {
	return append([]domain.PullRequestReviewThread(nil), f.threads...), nil
}

func (f *fakeActionStore) ListPRReviews(context.Context, string) ([]domain.PullRequestReview, error) {
	return append([]domain.PullRequestReview(nil), f.reviews...), nil
}

type fakeActionWriter struct {
	writeCalls       int
	threadWriteCalls int
	resolvedThreads  []string
	threads          []domain.PullRequestReviewThread
	comments         []domain.PullRequestComment
	writeErr         error
	threadWriteErr   error
	mergedURL        string
	mergeCommitSHA   string
	mergedAt         time.Time
	engagedSession   domain.SessionID
	engagedAt        time.Time
}

func (f *fakeActionWriter) RecordSessionEngaged(_ context.Context, id domain.SessionID, at time.Time) error {
	f.engagedSession, f.engagedAt = id, at
	return nil
}

func (f *fakeActionWriter) MarkPRMerged(_ context.Context, prURL, mergeCommitSHA string, mergedAt time.Time) error {
	f.writeCalls++
	if f.writeErr != nil {
		return f.writeErr
	}
	f.mergedURL = prURL
	f.mergeCommitSHA = mergeCommitSHA
	f.mergedAt = mergedAt
	return nil
}

func (f *fakeActionWriter) WriteSCMObservation(_ context.Context, _ domain.PullRequest, _ []domain.PullRequestCheck, _ []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, _ ports.ReviewWriteMode) error {
	f.writeCalls++
	if f.writeErr != nil {
		return f.writeErr
	}
	f.threads = append([]domain.PullRequestReviewThread(nil), threads...)
	f.comments = append([]domain.PullRequestComment(nil), comments...)
	return nil
}

func (f *fakeActionWriter) MarkPRReviewThreadResolved(_ context.Context, _ string, threadID string) error {
	f.threadWriteCalls++
	if f.threadWriteErr != nil {
		return f.threadWriteErr
	}
	f.resolvedThreads = append(f.resolvedThreads, threadID)
	return nil
}

type fakeSCMAction struct {
	observation      ports.SCMObservation
	review           ports.SCMReviewObservation
	reviewFetchCalls atomic.Int32
	mergeErr         error
	request          ports.SCMMergeRequest
	mergeCalls       int
	resolveErr       error
	resolveErrs      []error
	resolveCalls     int
	resolveRequests  []ports.SCMReviewResolveRequest
}

type fakeActionLifecycle struct {
	calls     int
	sessionID domain.SessionID
	obs       ports.SCMObservation
	err       error
	onApply   func(context.Context)
}

func (*fakeActionLifecycle) HoldMergeArchive(domain.SessionID) func() {
	return func() {}
}

func (f *fakeActionLifecycle) ApplySCMObservation(ctx context.Context, sessionID domain.SessionID, obs ports.SCMObservation) error {
	if f.onApply != nil {
		f.onApply(ctx)
	}
	f.calls++
	f.sessionID = sessionID
	f.obs = obs
	return f.err
}

func (f *fakeSCMAction) FetchPullRequests(context.Context, []ports.SCMPRRef) ([]ports.SCMObservation, error) {
	return []ports.SCMObservation{f.observation}, nil
}

func (f *fakeSCMAction) FetchReviewThreads(context.Context, ports.SCMPRRef) (ports.SCMReviewObservation, error) {
	f.reviewFetchCalls.Add(1)
	return f.review, nil
}

func (f *fakeSCMAction) MergePullRequest(_ context.Context, request ports.SCMMergeRequest) (ports.SCMMergeResult, error) {
	f.mergeCalls++
	f.request = request
	return ports.SCMMergeResult{MergeCommitSHA: "merge-sha"}, f.mergeErr
}

func (f *fakeSCMAction) ResolveReviewThread(_ context.Context, request ports.SCMReviewResolveRequest) error {
	err := f.resolveErr
	if len(f.resolveErrs) >= f.resolveCalls+1 {
		err = f.resolveErrs[f.resolveCalls]
	}
	f.resolveCalls++
	f.resolveRequests = append(f.resolveRequests, request)
	return err
}

func mergeableActionFixture() (domain.PullRequest, *fakeSCMAction) {
	pr := domain.PullRequest{
		URL:          "https://github.com/acme/widgets/pull/42",
		Number:       42,
		Provider:     "github",
		Host:         "github.com",
		Repo:         "acme/widgets",
		HeadSHA:      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		Mergeability: domain.MergeMergeable,
	}
	scm := &fakeSCMAction{observation: ports.SCMObservation{
		Fetched:      true,
		PR:           ports.SCMPRObservation{URL: pr.URL, Number: pr.Number, HeadSHA: pr.HeadSHA},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: pr.HeadSHA},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable), Mergeable: true},
	}}
	return pr, scm
}

func TestActionServiceMerge_GuardsAndSquashMergesExactHead(t *testing.T) {
	pr, scm := mergeableActionFixture()
	svc := NewActionService(ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, Reader: scm, Merger: scm})
	result, err := svc.Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA})
	if err != nil {
		t.Fatal(err)
	}
	if result.PRNumber != 42 || result.Method != "squash" || result.State != domain.PRStateMerged || result.MergeCommitSHA != "merge-sha" {
		t.Fatalf("result = %#v", result)
	}
	if scm.mergeCalls != 1 || scm.request.ExpectedHeadSHA != pr.HeadSHA || scm.request.Method != ports.SCMMergeSquash {
		t.Fatalf("request = %#v, calls = %d", scm.request, scm.mergeCalls)
	}
}

func TestActionServiceMerge_PersistsMergedStateImmediately(t *testing.T) {
	pr, scm := mergeableActionFixture()
	pr.SessionID = "session-1"
	mergedAt := time.Date(2026, 10, 19, 11, 6, 22, 0, time.UTC)
	writer := &fakeActionWriter{}
	lifecycle := &fakeActionLifecycle{}
	svc := NewActionService(ActionDeps{
		Store:       &fakeActionStore{pr: pr, ok: true},
		Reader:      scm,
		Merger:      scm,
		MergeWriter: writer,
		Lifecycle:   lifecycle,
		Clock:       func() time.Time { return mergedAt },
	})

	ctx := telemetrymeta.WithSurface(context.Background(), domain.RequestSurfaceDesktop)
	result, err := svc.Merge(ctx, MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA})
	if err != nil {
		t.Fatal(err)
	}
	if writer.engagedSession != pr.SessionID || !writer.engagedAt.Equal(mergedAt) {
		t.Fatalf("desktop merge engagement = %q at %v", writer.engagedSession, writer.engagedAt)
	}
	if err := svc.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if writer.writeCalls != 1 {
		t.Fatalf("writes=%d, want one merged-state write", writer.writeCalls)
	}
	if writer.mergedURL != pr.URL || writer.mergeCommitSHA != "merge-sha" || !writer.mergedAt.Equal(mergedAt) {
		t.Fatalf("persisted merge url=%q sha=%q at=%s", writer.mergedURL, writer.mergeCommitSHA, writer.mergedAt)
	}
	if !result.StateChangedAt.Equal(mergedAt) {
		t.Fatalf("result stateChangedAt = %s, want %s", result.StateChangedAt, mergedAt)
	}
	if lifecycle.calls != 1 || lifecycle.sessionID != pr.SessionID || !lifecycle.obs.PR.Merged || lifecycle.obs.PR.State != string(domain.PRStateMerged) || lifecycle.obs.PR.MergeCommitSHA != "merge-sha" || !lifecycle.obs.ObservedAt.Equal(mergedAt) {
		t.Fatalf("lifecycle calls=%d session=%q observation=%+v", lifecycle.calls, lifecycle.sessionID, lifecycle.obs)
	}
}

func TestActionServiceMerge_LocalWriteFailureStillReturnsRemoteSuccess(t *testing.T) {
	pr, scm := mergeableActionFixture()
	writer := &fakeActionWriter{writeErr: errors.New("database locked")}
	lifecycle := &fakeActionLifecycle{}
	var logs bytes.Buffer
	svc := NewActionService(ActionDeps{
		Store:       &fakeActionStore{pr: pr, ok: true},
		Reader:      scm,
		Merger:      scm,
		MergeWriter: writer,
		Lifecycle:   lifecycle,
		Logger:      slog.New(slog.NewTextHandler(&logs, nil)),
	})

	result, err := svc.Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA})
	if err != nil || result.State != domain.PRStateMerged {
		t.Fatalf("result=%+v err=%v, want authoritative merge success", result, err)
	}
	if err := svc.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logs.String(), "local state persistence failed") || !strings.Contains(logs.String(), pr.URL) {
		t.Fatalf("missing persistence diagnostic: %s", logs.String())
	}
	if lifecycle.calls != 0 {
		t.Fatalf("lifecycle calls=%d, want 0 without a durable merge state", lifecycle.calls)
	}
}

func TestActionServiceMerge_ReturnsBeforeLifecycleTeardownCompletes(t *testing.T) {
	pr, scm := mergeableActionFixture()
	pr.SessionID = "session-1"
	writer := &fakeActionWriter{}
	release := make(chan struct{})
	var notifyCtxErr error
	lifecycle := &fakeActionLifecycle{
		onApply: func(ctx context.Context) {
			<-release
			notifyCtxErr = ctx.Err()
		},
	}
	svc := NewActionService(ActionDeps{
		Store:       &fakeActionStore{pr: pr, ok: true},
		Reader:      scm,
		Merger:      scm,
		MergeWriter: writer,
		Lifecycle:   lifecycle,
	})

	reqCtx, cancel := context.WithCancel(context.Background())
	result, err := svc.Merge(reqCtx, MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA, Admin: true})
	cancel()
	if err != nil || result.State != domain.PRStateMerged {
		close(release)
		t.Fatalf("result=%+v err=%v", result, err)
	}
	if writer.writeCalls != 1 {
		close(release)
		t.Fatalf("writes=%d, want 1 before Merge returns", writer.writeCalls)
	}
	close(release)
	if err := svc.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if lifecycle.calls != 1 || notifyCtxErr != nil {
		t.Fatalf("lifecycle calls=%d ctxErr=%v", lifecycle.calls, notifyCtxErr)
	}
}

func TestActionServiceMerge_MergesAPRThatNeedsNoReview(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{
		Decision: string(domain.ReviewNone),
		Reviews:  []ports.SCMReviewSummaryObservation{{ID: "r1", State: "COMMENTED"}},
	}
	svc := NewActionService(ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, Reader: scm, Merger: scm})
	if _, err := svc.Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA}); err != nil {
		t.Fatal(err)
	}
	if scm.mergeCalls != 1 {
		t.Fatalf("merge calls = %d, want 1", scm.mergeCalls)
	}
}

func TestActionServiceMerge_FailsClosedForStaleHeadOrReadiness(t *testing.T) {
	pr, scm := mergeableActionFixture()
	svc := NewActionService(ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, Reader: scm, Merger: scm})
	_, err := svc.Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"})
	if !errors.Is(err, ErrPRHeadChanged) || scm.mergeCalls != 0 {
		t.Fatalf("stale head error = %v, calls = %d", err, scm.mergeCalls)
	}

	pr, scm = mergeableActionFixture()
	scm.observation.CI.Summary = string(domain.CIPending)
	svc = NewActionService(ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, Reader: scm, Merger: scm})
	_, err = svc.Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA})
	if !errors.Is(err, ErrPRPreconditions) || scm.mergeCalls != 0 {
		t.Fatalf("pending CI error = %v, calls = %d", err, scm.mergeCalls)
	}
}

// fakeHeadChecks answers what a provider knows about a head's checks.
type fakeHeadChecks struct {
	facts ports.SCMHeadChecks
	err   error
	shas  []string
}

func (f *fakeHeadChecks) HeadChecks(_ context.Context, _ ports.SCMRepo, sha string) (ports.SCMHeadChecks, error) {
	f.shas = append(f.shas, sha)
	return f.facts, f.err
}

var mergeNow = time.Date(2026, 11, 12, 10, 0, 0, 0, time.UTC)

// An app that never runs here leaves a queued suite, and nothing else checks
// the head: settled for longer than noChecksSettle.
func settledNoChecks() *fakeHeadChecks {
	return &fakeHeadChecks{facts: ports.SCMHeadChecks{Suites: 3, Since: mergeNow.Add(-3 * time.Minute)}}
}

// GitHub reports no status rollup for a head nothing checks, and also for one
// pushed seconds ago whose checks haven't registered. Only a merge that asks
// for it (the PR view's), on a head the provider confirms has had nothing
// checking it for a while, treats no checks as passing.
func TestActionServiceMerge_NoChecksMergesOnlyWhenAskedAndSettled(t *testing.T) {
	noChecks := func(pr domain.PullRequest, scm *fakeSCMAction) {
		scm.observation.CI = ports.SCMCIObservation{Summary: string(domain.CIUnknown), HeadSHA: pr.HeadSHA}
	}
	for _, tc := range []struct {
		name   string
		allow  bool
		checks *fakeHeadChecks
		setup  func(domain.PullRequest, *fakeSCMAction)
		merges bool
	}{
		{name: "asked and settled", allow: true, checks: settledNoChecks(), setup: noChecks, merges: true},
		{name: "not asked, as the CLI", allow: false, checks: settledNoChecks(), setup: noChecks},
		{name: "pushed seconds ago", allow: true, checks: &fakeHeadChecks{facts: ports.SCMHeadChecks{Suites: 3, Since: mergeNow.Add(-10 * time.Second)}}, setup: noChecks},
		// An agent pushes and runs `ao pr merge` at once, before Actions registers its runs.
		{name: "ao pr merge right after a push", allow: false, checks: &fakeHeadChecks{facts: ports.SCMHeadChecks{Suites: 1, Since: mergeNow.Add(-3 * time.Second)}}, setup: noChecks},
		{name: "a suite has started", allow: true, checks: &fakeHeadChecks{facts: ports.SCMHeadChecks{Suites: 4, Started: 1, Since: mergeNow.Add(-time.Hour)}}, setup: noChecks},
		{name: "a status was posted", allow: true, checks: &fakeHeadChecks{facts: ports.SCMHeadChecks{Statuses: 1, Since: mergeNow.Add(-time.Hour)}}, setup: noChecks},
		{name: "unknown since when", allow: true, checks: &fakeHeadChecks{facts: ports.SCMHeadChecks{Suites: 3}}, setup: noChecks},
		{name: "provider unreadable", allow: true, checks: &fakeHeadChecks{err: errors.New("rate limited")}, setup: noChecks},
		{name: "no provider", allow: true, setup: noChecks},
		{name: "a cancelled run", allow: true, checks: settledNoChecks(), setup: func(pr domain.PullRequest, scm *fakeSCMAction) {
			scm.observation.CI = ports.SCMCIObservation{Summary: string(domain.CIUnknown), HeadSHA: pr.HeadSHA, FailedChecks: []ports.SCMCheckObservation{{Name: "test", Status: "cancelled"}}}
		}},
		{name: "blocked by the provider", allow: true, checks: settledNoChecks(), setup: func(pr domain.PullRequest, scm *fakeSCMAction) {
			noChecks(pr, scm)
			scm.observation.Mergeability = ports.SCMMergeabilityObservation{State: string(domain.MergeBlocked)}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pr, scm := mergeableActionFixture()
			tc.setup(pr, scm)
			deps := ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, Reader: scm, Merger: scm, Clock: func() time.Time { return mergeNow }}
			if tc.checks != nil {
				deps.HeadChecks = tc.checks
			}
			_, err := NewActionService(deps).Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA, AllowNoChecks: tc.allow})
			if tc.merges != (err == nil) || tc.merges != (scm.mergeCalls == 1) {
				t.Fatalf("err = %v, calls = %d, want merged = %v", err, scm.mergeCalls, tc.merges)
			}
			if tc.merges && (len(tc.checks.shas) != 1 || tc.checks.shas[0] != pr.HeadSHA) {
				t.Fatalf("head checks read for %v, want the PR's head", tc.checks.shas)
			}
		})
	}
}

func TestScmRepoForPR_NestedNamespace(t *testing.T) {
	tests := []struct {
		name      string
		repo      string
		wantOK    bool
		wantOwner string
		wantName  string
	}{
		{
			name:      "nested GitLab namespace group/subgroup/project",
			repo:      "group/subgroup/project",
			wantOK:    true,
			wantOwner: "group/subgroup",
			wantName:  "project",
		},
		{
			name:      "standard owner/repo",
			repo:      "owner/repo",
			wantOK:    true,
			wantOwner: "owner",
			wantName:  "repo",
		},
		{
			name:   "single segment rejected",
			repo:   "single",
			wantOK: false,
		},
		{
			name:   "empty string rejected",
			repo:   "",
			wantOK: false,
		},
		{
			name:      "deeply nested group/a/b/c/project",
			repo:      "group/a/b/c/project",
			wantOK:    true,
			wantOwner: "group/a/b/c",
			wantName:  "project",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			repo, ok := scmRepoForPR(domain.PullRequest{Repo: tt.repo, Provider: "gitlab", Host: "gitlab.com"})
			if ok != tt.wantOK {
				t.Fatalf("ok = %v, want %v", ok, tt.wantOK)
			}
			if !tt.wantOK {
				return
			}
			if repo.Owner != tt.wantOwner {
				t.Errorf("Owner = %q, want %q", repo.Owner, tt.wantOwner)
			}
			if repo.Name != tt.wantName {
				t.Errorf("Name = %q, want %q", repo.Name, tt.wantName)
			}
		})
	}
}

func TestActionServiceMerge_MapsProviderConflict(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.mergeErr = ports.ErrSCMHeadChanged
	svc := NewActionService(ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, Reader: scm, Merger: scm})
	_, err := svc.Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA})
	if !errors.Is(err, ErrPRHeadChanged) {
		t.Fatalf("error = %v", err)
	}
}

func TestActionServiceResolveComments_ResolvesRemoteThreadsBeforeWritingLocalState(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{
		{ID: "thread-1"},
		{ID: "thread-2", Resolved: true},
		{ID: "thread-3"},
	}}
	store := &fakeActionStore{
		pr: pr, ok: true,
		threads:  []domain.PullRequestReviewThread{{ThreadID: "thread-1"}, {ThreadID: "thread-3"}},
		comments: []domain.PullRequestComment{{ID: "comment-1", ThreadID: "thread-1"}, {ID: "comment-3", ThreadID: "thread-3"}},
	}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	result, err := svc.ResolveComments(context.Background(), "42", nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.Resolved != 2 || scm.resolveCalls != 2 || writer.threadWriteCalls != 2 {
		t.Fatalf("result=%+v resolveCalls=%d threadWriteCalls=%d", result, scm.resolveCalls, writer.threadWriteCalls)
	}
	for _, request := range scm.resolveRequests {
		if request.PR.Number != 42 || request.PR.Repo.Owner != "acme" || request.PR.Repo.Name != "widgets" {
			t.Fatalf("resolve request = %+v", request)
		}
	}
	if got := strings.Join(writer.resolvedThreads, ","); got != "thread-1,thread-3" {
		t.Fatalf("resolved thread ids = %q", got)
	}
}

func TestActionServiceResolveComments_ExplicitIDsAreDeduplicated(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{
		{ID: "thread-1", Comments: []ports.SCMReviewCommentObservation{{ID: "comment-1"}}},
		{ID: "thread-2", Comments: []ports.SCMReviewCommentObservation{{ID: "comment-2"}}},
	}}
	store := &fakeActionStore{pr: pr, ok: true}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	result, err := svc.ResolveComments(context.Background(), "42", []string{"thread-1", "", "thread-1", "thread-2"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Resolved != 2 || scm.resolveCalls != 2 || writer.threadWriteCalls != 2 {
		t.Fatalf("result=%+v resolveCalls=%d", result, scm.resolveCalls)
	}
}

func TestActionServiceResolveComments_MapsCommentIDsAndRejectsUnknownIDs(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{
		{ID: "thread-1", Comments: []ports.SCMReviewCommentObservation{{ID: "comment-1"}}},
	}}
	store := &fakeActionStore{pr: pr, ok: true}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	result, err := svc.ResolveComments(context.Background(), "42", []string{"comment-1"})
	if err != nil || result.Resolved != 1 || len(scm.resolveRequests) != 1 || scm.resolveRequests[0].ThreadID != "thread-1" {
		t.Fatalf("comment id result=%+v err=%v requests=%+v", result, err, scm.resolveRequests)
	}

	scm.resolveRequests = nil
	_, err = svc.ResolveComments(context.Background(), "42", []string{"foreign-comment"})
	if !errors.Is(err, ErrThreadNotFound) || errors.Is(err, ErrPRPreconditions) || scm.resolveCalls != 1 {
		t.Fatalf("unknown id err=%v resolveCalls=%d, want thread not found without provider mutation", err, scm.resolveCalls)
	}
}

func TestActionServiceResolveComments_RejectsPartialProviderListing(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{Partial: true, Threads: []ports.SCMReviewThreadObservation{{ID: "thread-1"}}}
	store := &fakeActionStore{pr: pr, ok: true}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	if _, err := svc.ResolveComments(context.Background(), "42", nil); !errors.Is(err, ErrPRPreconditions) {
		t.Fatalf("error = %v, want incomplete observation precondition", err)
	}
	if scm.resolveCalls != 0 || writer.threadWriteCalls != 0 {
		t.Fatalf("remote resolves=%d local writes=%d, want 0", scm.resolveCalls, writer.threadWriteCalls)
	}
}

func TestActionServiceResolveComments_AllowsKnownExplicitIDFromPartialListing(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{Partial: true, Threads: []ports.SCMReviewThreadObservation{{ID: "thread-1"}}}
	store := &fakeActionStore{pr: pr, ok: true}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	result, err := svc.ResolveComments(context.Background(), "42", []string{"thread-1"})
	if err != nil || result.Resolved != 1 || scm.resolveCalls != 1 || writer.threadWriteCalls != 1 {
		t.Fatalf("result=%+v err=%v resolves=%d writes=%d", result, err, scm.resolveCalls, writer.threadWriteCalls)
	}

	_, err = svc.ResolveComments(context.Background(), "42", []string{"unknown-thread"})
	if !errors.Is(err, ErrThreadNotFound) || errors.Is(err, ErrPRPreconditions) || scm.resolveCalls != 1 {
		t.Fatalf("unknown id err=%v resolves=%d, want thread not found without mutation", err, scm.resolveCalls)
	}
}

func TestActionServiceResolveComments_RejectsAmbiguousActivePRNumber(t *testing.T) {
	pr, scm := mergeableActionFixture()
	store := &fakeActionStore{pr: pr, ok: true, activeCount: 2}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	if _, err := svc.ResolveComments(context.Background(), "42", nil); !errors.Is(err, ErrPRPreconditions) {
		t.Fatalf("error = %v, want ambiguous PR precondition", err)
	}
	if scm.resolveCalls != 0 || writer.threadWriteCalls != 0 {
		t.Fatalf("remote resolves=%d local writes=%d, want 0", scm.resolveCalls, writer.threadWriteCalls)
	}
}

func TestActionServiceResolveComments_PersistsSuccessfulSubsetBeforeProviderFailure(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{{ID: "thread-1"}, {ID: "thread-2"}}}
	scm.resolveErrs = []error{nil, errors.New("provider unavailable")}
	store := &fakeActionStore{pr: pr, ok: true}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	result, err := svc.ResolveComments(context.Background(), "42", nil)
	if err == nil || result.Resolved != 1 || writer.threadWriteCalls != 1 || len(writer.resolvedThreads) != 1 || writer.resolvedThreads[0] != "thread-1" {
		t.Fatalf("result=%+v err=%v writes=%d ids=%v", result, err, writer.threadWriteCalls, writer.resolvedThreads)
	}
}

func TestActionServiceResolveComments_RemoteFailureDoesNotWriteLocalState(t *testing.T) {
	pr, scm := mergeableActionFixture()
	scm.review = ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{{ID: "thread-1"}}}
	scm.resolveErr = errors.New("provider unavailable")
	store := &fakeActionStore{pr: pr, ok: true}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	if _, err := svc.ResolveComments(context.Background(), "42", nil); err == nil {
		t.Fatal("expected provider error")
	}
	if writer.threadWriteCalls != 0 {
		t.Fatalf("threadWriteCalls=%d, want 0", writer.threadWriteCalls)
	}
}

func TestActionServiceResolveComments_NothingToResolve(t *testing.T) {
	pr, scm := mergeableActionFixture()
	store := &fakeActionStore{pr: pr, ok: true}
	writer := &fakeActionWriter{}
	svc := NewActionService(ActionDeps{Store: store, Reader: scm, Resolver: scm, Writer: writer})

	if _, err := svc.ResolveComments(context.Background(), "42", nil); !errors.Is(err, ErrNothingToResolve) {
		t.Fatalf("error=%v, want ErrNothingToResolve", err)
	}
	if writer.writeCalls != 0 || scm.resolveCalls != 0 {
		t.Fatalf("writes=%d resolves=%d, want 0", writer.writeCalls, scm.resolveCalls)
	}
}

func TestActionServiceMerge_RefusalAfterFreshReadRequestsRefresh(t *testing.T) {
	for _, tc := range []struct {
		name       string
		enqueueErr error
		setup      func(*domain.PullRequest, *fakeSCMAction)
		want       error
		refresh    bool
	}{
		{name: "conflict landed on the base", want: ErrPRPreconditions, refresh: true, setup: func(_ *domain.PullRequest, scm *fakeSCMAction) {
			scm.observation.Mergeability = ports.SCMMergeabilityObservation{State: string(domain.MergeConflicting)}
		}},
		{name: "head moved on the provider", want: ErrPRHeadChanged, refresh: true, setup: func(_ *domain.PullRequest, scm *fakeSCMAction) {
			scm.observation.PR.HeadSHA = "cccccccccccccccccccccccccccccccccccccccc"
		}},
		{name: "already in the merge queue", want: ErrPRQueued, refresh: true, setup: func(_ *domain.PullRequest, scm *fakeSCMAction) {
			scm.observation.PR.MergeQueue = &domain.MergeQueueEntry{}
		}},
		{name: "provider refuses as unmergeable", want: ErrPRNotMergeable, refresh: true, setup: func(_ *domain.PullRequest, scm *fakeSCMAction) {
			scm.mergeErr = ports.ErrSCMNotMergeable
		}},
		{name: "provider refuses a moved head", want: ErrPRHeadChanged, refresh: true, setup: func(_ *domain.PullRequest, scm *fakeSCMAction) {
			scm.mergeErr = ports.ErrSCMHeadChanged
		}},
		{name: "queue refuses a moved head", want: ErrPRHeadChanged, refresh: true, enqueueErr: ports.ErrSCMHeadChanged, setup: func(_ *domain.PullRequest, scm *fakeSCMAction) {
			scm.observation.PR.MergeQueueRequired = true
		}},
		{name: "stored row is a draft", want: ErrPRNotMergeable, setup: func(pr *domain.PullRequest, _ *fakeSCMAction) {
			pr.Draft = true
		}},
		{name: "provider unreachable", want: nil, setup: func(_ *domain.PullRequest, scm *fakeSCMAction) {
			scm.mergeErr = errors.New("connection reset")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pr, scm := mergeableActionFixture()
			tc.setup(&pr, scm)
			refresher := &fakeRefresher{}
			svc := NewActionService(ActionDeps{Store: &fakeActionStore{pr: pr, ok: true}, Reader: scm, Merger: scm, Queuer: &fakeQueuer{enqueueErr: tc.enqueueErr}, Refresher: refresher})
			_, err := svc.Merge(context.Background(), MergeRequest{PRID: "42", PRURL: pr.URL, ExpectedHeadSHA: pr.HeadSHA})
			if err == nil || (tc.want != nil && !errors.Is(err, tc.want)) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			if tc.refresh && !slices.Equal(refresher.urls, []string{pr.URL}) {
				t.Fatalf("refresh requests = %v, want one for %s", refresher.urls, pr.URL)
			}
			if !tc.refresh && len(refresher.urls) != 0 {
				t.Fatalf("refresh requests = %v, want none", refresher.urls)
			}
		})
	}
}
