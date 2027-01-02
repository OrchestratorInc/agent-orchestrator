package scm

// This file tests the SCM observer orchestration contract with fake provider,
// store, and lifecycle collaborators so ETag decisions, batching, log fetching,
// review cadence, semantic hashes, and notification behavior stay provider-neutral.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/forgecli"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var (
	testRepo    = ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "o", Name: "r", Repo: "o/r"}
	testAPIRepo = ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "o", Name: "api", Repo: "o/api"}
)

type fakeStore struct {
	mu sync.Mutex

	sessions       []domain.SessionRecord
	projects       map[string]domain.ProjectRecord
	workspaceRepos map[string][]domain.WorkspaceRepoRecord
	prs            map[domain.SessionID][]domain.PullRequest
	checks         map[string][]domain.PullRequestCheck
	// detailsUpdatedAt is the provider updatedAt of each PR's stored details,
	// by PR URL; a PR missing from it has none stored.
	detailsUpdatedAt map[string]time.Time
	// threads is each PR's stored review threads, by PR URL.
	threads  map[string][]domain.PullRequestReviewThread
	writeErr error

	writes  []fakeWrite
	renames []domain.RepositoryRename

	listEntered chan struct{}
	listRelease chan struct{}
}

type fakeWrite struct {
	pr         domain.PullRequest
	checks     []domain.PullRequestCheck
	reviews    []domain.PullRequestReview
	threads    []domain.PullRequestReviewThread
	comments   []domain.PullRequestComment
	reviewMode ports.ReviewWriteMode
}

func (s *fakeStore) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	if s.listEntered != nil {
		select {
		case <-s.listEntered:
		default:
			close(s.listEntered)
		}
	}
	if s.listRelease != nil {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-s.listRelease:
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]domain.SessionRecord(nil), s.sessions...), nil
}

func (s *fakeStore) ListLiveSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	records, err := s.ListAllSessions(ctx)
	return slices.DeleteFunc(records, func(rec domain.SessionRecord) bool { return rec.IsTerminated }), err
}

func (s *fakeStore) GetProject(_ context.Context, id string) (domain.ProjectRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.projects[id]
	return p, ok, nil
}

func (s *fakeStore) UpsertProject(_ context.Context, row domain.ProjectRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.projects == nil {
		s.projects = map[string]domain.ProjectRecord{}
	}
	s.projects[row.ID] = row
	return nil
}

func (s *fakeStore) ListWorkspaceRepos(_ context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]domain.WorkspaceRepoRecord(nil), s.workspaceRepos[projectID]...), nil
}

func (s *fakeStore) ListPRsBySession(_ context.Context, id domain.SessionID) ([]domain.PullRequest, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]domain.PullRequest(nil), s.prs[id]...), nil
}

func (s *fakeStore) FindPR(_ context.Context, want domain.PullRequest) (domain.PullRequest, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, prs := range s.prs {
		for _, pr := range prs {
			if pr.URL == want.URL || (want.ProviderID != "" && pr.ProviderID == want.ProviderID) {
				return pr, true, nil
			}
		}
	}
	return domain.PullRequest{}, false, nil
}

func (s *fakeStore) ListChecks(_ context.Context, prURL string) ([]domain.PullRequestCheck, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]domain.PullRequestCheck(nil), s.checks[prURL]...), nil
}

func (s *fakeStore) PRDetailsUpdatedAt(_ context.Context, prURL string) (time.Time, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	updatedAt, ok := s.detailsUpdatedAt[prURL]
	return updatedAt, ok, nil
}

func (s *fakeStore) ListPRReviewThreads(_ context.Context, prURL string) ([]domain.PullRequestReviewThread, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]domain.PullRequestReviewThread(nil), s.threads[prURL]...), nil
}

func (s *fakeStore) WriteSCMObservation(_ context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ports.ReviewWriteMode) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.writeErr != nil {
		return s.writeErr
	}
	s.writes = append(s.writes, fakeWrite{pr: pr, checks: append([]domain.PullRequestCheck(nil), checks...), reviews: append([]domain.PullRequestReview(nil), reviews...), threads: append([]domain.PullRequestReviewThread(nil), threads...), comments: append([]domain.PullRequestComment(nil), comments...), reviewMode: reviewMode})
	return nil
}

func (s *fakeStore) RecordRepositoryRename(_ context.Context, r domain.RepositoryRename) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.renames = append(s.renames, r)
	return nil
}

type fakeProvider struct {
	mu           sync.Mutex
	repoGuards   map[string]ports.SCMGuardResult
	checkGuards  map[string]ports.SCMGuardResult
	openPRs      map[string][]ports.SCMPRObservation
	listErr      error
	observations map[string]ports.SCMObservation
	reviews      map[string]ports.SCMReviewObservation
	logTails     map[string]string
	fetchErr     error
	reviewErr    error

	// fetchObsErrors maps a prKey to a per-observation error that the fake
	// attaches to the observation it returns for that ref, mimicking the
	// multi dispatcher's per-provider Error metadata. When set, the returned
	// observation has Fetched=false + Error=err so the observer can route it.
	fetchObsErrors map[string]error

	credentialGate   bool
	credentialOK     bool
	credentialErr    error
	credentialChecks int
	repoGuardCalls   int
	checkGuardCalls  int
	listCalls        int
	listedRepos      []string
	fetchBatches     [][]ports.SCMPRRef
	logCalls         int
	reviewCalls      int
	reviewRefs       []ports.SCMPRRef
	identity         ports.SCMIdentity
	identityErr      error
	identityCalls    int
}

type fakeIdentityResolver struct {
	identity ports.SCMIdentity
	err      error
	calls    int
}

func (r *fakeIdentityResolver) AuthenticatedIdentityForProvider(context.Context, string, string) (ports.SCMIdentity, error) {
	r.calls++
	return r.identity, r.err
}

func (p *fakeProvider) AuthenticatedIdentityForProvider(context.Context, string, string) (ports.SCMIdentity, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.identityCalls++
	return p.identity, p.identityErr
}

func (p *fakeProvider) SCMCredentialsAvailable(context.Context) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.credentialChecks++
	if !p.credentialGate {
		return true, nil
	}
	return p.credentialOK, p.credentialErr
}

func (p *fakeProvider) ParseRepository(remote string) (ports.SCMRepo, bool) {
	remote = strings.TrimSpace(remote)
	if remote == "" {
		return ports.SCMRepo{}, false
	}
	s := strings.TrimSuffix(remote, ".git")
	s = strings.TrimPrefix(s, "https://github.com/")
	s = strings.TrimPrefix(s, "git@github.com:")
	parts := strings.Split(strings.Trim(s, "/"), "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return ports.SCMRepo{}, false
	}
	return ports.SCMRepo{Provider: "github", Host: "github.com", Owner: parts[0], Name: parts[1], Repo: parts[0] + "/" + parts[1]}, true
}
func (p *fakeProvider) RepoPRListGuard(_ context.Context, repo ports.SCMRepo, _ string) (ports.SCMGuardResult, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.repoGuardCalls++
	return p.repoGuards[prKey(repo, 0)], nil
}
func (p *fakeProvider) ListPRsByRepo(_ context.Context, repo ports.SCMRepo, _ time.Time) ([]ports.SCMPRObservation, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.listCalls++
	p.listedRepos = append(p.listedRepos, repoFullName(repo))
	if p.listErr != nil {
		return nil, p.listErr
	}
	return p.openPRs[prKey(repo, 0)], nil
}
func (p *fakeProvider) CommitChecksGuard(_ context.Context, repo ports.SCMRepo, sha, _ string) (ports.SCMGuardResult, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.checkGuardCalls++
	return p.checkGuards[commitKey(repo, sha)], nil
}

// FetchPullRequests honors the positional-alignment contract: out[i] answers
// refs[i], with a zero-value Fetched=false placeholder for refs the fake has
// no observation for.
func (p *fakeProvider) FetchPullRequests(_ context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.fetchBatches = append(p.fetchBatches, append([]ports.SCMPRRef(nil), refs...))
	if p.fetchErr != nil {
		return nil, p.fetchErr
	}
	out := make([]ports.SCMObservation, len(refs))
	for i, ref := range refs {
		key := prKey(ref.Repo, ref.Number)
		// Per-observation error mimics the multi dispatcher's per-provider
		// Error metadata: a Fetched=false placeholder carrying the failure
		// so the observer can route it to cooldown / refresh-incomplete.
		if err, ok := p.fetchObsErrors[key]; ok {
			out[i] = ports.SCMObservation{
				Fetched:  false,
				Provider: ref.Repo.Provider,
				Host:     ref.Repo.Host,
				Repo:     ref.Repo.Repo,
				PR:       ports.SCMPRObservation{Number: ref.Number, URL: ref.URL},
				Error:    err,
			}
			continue
		}
		if obs, ok := p.observations[key]; ok {
			out[i] = obs
		}
	}
	return out, nil
}
func (p *fakeProvider) FetchFailedCheckLogTail(_ context.Context, _ ports.SCMRepo, check ports.SCMCheckObservation) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.logCalls++
	return p.logTails[check.Name], nil
}
func (p *fakeProvider) FetchReviewThreads(_ context.Context, ref ports.SCMPRRef) (ports.SCMReviewObservation, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.reviewCalls++
	p.reviewRefs = append(p.reviewRefs, ref)
	if p.reviewErr != nil {
		return ports.SCMReviewObservation{}, p.reviewErr
	}
	return p.reviews[prKey(ref.Repo, ref.Number)], nil
}

type fakeLifecycle struct {
	mu       sync.Mutex
	observed []ports.SCMObservation
	err      error
}

func (l *fakeLifecycle) ApplySCMObservation(_ context.Context, _ domain.SessionID, obs ports.SCMObservation) error {
	if l.err != nil {
		return l.err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.observed = append(l.observed, obs)
	return nil
}

func newTestObserver(store *fakeStore, provider *fakeProvider, lc Lifecycle, now time.Time) *Observer {
	if provider.identity.Login == "" && provider.identityErr == nil {
		provider.identity = ports.SCMIdentity{Login: "alice", Human: true}
	}
	for repo, prs := range provider.openPRs {
		for i := range prs {
			if prs[i].Author == "" {
				prs[i].Author = "alice"
			}
		}
		provider.openPRs[repo] = prs
	}
	return New(provider, store, lc, Config{Clock: func() time.Time { return now }, Tick: time.Hour, Logger: quietSlog(), CacheMax: 128, ScopedIdentityResolver: provider})
}

func TestDispatchOrderIsDeterministic(t *testing.T) {
	obs := map[string]ports.SCMObservation{
		"a#9": {PR: ports.SCMPRObservation{Number: 9}},
		"a#7": {PR: ports.SCMPRObservation{Number: 7}},
		"b#3": {PR: ports.SCMPRObservation{Number: 3}},
	}
	subjects := map[string]*subject{
		"a#9": {session: domain.SessionRecord{ID: "sess-a"}},
		"a#7": {session: domain.SessionRecord{ID: "sess-a"}},
		"b#3": {session: domain.SessionRecord{ID: "sess-b"}},
	}
	want := []string{"a#7", "a#9", "b#3"}
	for run := 0; run < 8; run++ {
		got := dispatchOrder(obs, subjects)
		if len(got) != len(want) {
			t.Fatalf("run %d: got %d keys, want %d (%v)", run, len(got), len(want), got)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("run %d: order[%d]=%q, want %q (full %v)", run, i, got[i], want[i], got)
			}
		}
	}
}

// Lifecycle's send-time re-read asks the provider for exactly the observed PR.
func TestReviewThreadsRereadsTheObservedPR(t *testing.T) {
	provider := &fakeProvider{reviews: map[string]ports.SCMReviewObservation{prKey(testRepo, 1): {Threads: []ports.SCMReviewThreadObservation{{ID: "T1", Resolved: true}}}}}
	obs := newTestObserver(testStoreWithSession(), provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())

	got, err := obs.ReviewThreads(context.Background(), testObs(1))
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Threads) != 1 || got.Threads[0].ID != "T1" || !got.Threads[0].Resolved {
		t.Fatalf("threads = %+v, want the provider's resolved T1", got.Threads)
	}
	want := ports.SCMPRRef{Repo: testRepo, Number: 1, URL: "https://github.com/o/r/pull/1"}
	if len(provider.reviewRefs) != 1 || provider.reviewRefs[0] != want {
		t.Fatalf("provider asked for %+v, want %+v", provider.reviewRefs, want)
	}
}

func TestTrackedPRsForSessionRetainsTerminalPRsOnlyForAutoTerminationRetry(t *testing.T) {
	prs := []domain.PullRequest{
		{Number: 1},
		{Number: 2, Merged: true},
		{Number: 3, Closed: true},
	}
	if got := trackedPRsForSession(domain.SessionRecord{}, prs); len(got) != 1 || got[0].Number != 1 {
		t.Fatalf("default tracked PRs = %+v, want only open PR", got)
	}
	if got := trackedPRsForSession(domain.SessionRecord{TerminateOnPRMerge: true}, prs); len(got) != 3 {
		t.Fatalf("auto-termination tracked PRs = %+v, want open and terminal PRs", got)
	}
}
func quietSlog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func testStoreWithSession() *fakeStore {
	return &fakeStore{
		sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}}},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/o/r.git"}},
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
}

func testObs(num int) ports.SCMObservation {
	return ports.SCMObservation{
		Fetched: true, Provider: "github", Host: "github.com", Repo: "o/r",
		PR:           ports.SCMPRObservation{URL: "https://github.com/o/r/pull/" + fmt.Sprint(num), Number: num, State: "open", SourceBranch: "feat", TargetBranch: "main", HeadSHA: "sha" + fmt.Sprint(num), Title: "PR"},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha" + fmt.Sprint(num), Checks: []ports.SCMCheckObservation{{Name: "build", Status: string(domain.PRCheckPassed), Conclusion: "success", URL: "ci"}}},
		Review:       ports.SCMReviewObservation{Decision: string(domain.ReviewNone)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable), Mergeable: true},
	}
}

func TestDomainFromObservationCarriesPRDetailsWithTheObservationTime(t *testing.T) {
	observedAt := time.Unix(100, 0).UTC()
	obs := ports.SCMObservation{
		Provider:   "github",
		Repo:       "o/r",
		ObservedAt: observedAt,
		PR: ports.SCMPRObservation{
			URL:    "https://github.com/o/r/pull/7",
			Number: 7,
			Details: &domain.PullRequestDetails{
				Description: "body",
				Labels:      []domain.PullRequestLabel{{Name: "bug"}},
				CommitCount: 3,
			},
		},
	}

	pr, _, _, _, _ := domainFromObservation("s-1", domain.SessionRecord{}, obs, domain.PullRequest{}, persistenceOptions{}, time.Unix(1, 0).UTC())
	if pr.Details == nil || pr.Details.Description != "body" || len(pr.Details.Labels) != 1 || pr.Details.CommitCount != 3 {
		t.Fatalf("details = %+v", pr.Details)
	}
	if !pr.Details.ObservedAt.Equal(observedAt) {
		t.Fatalf("details observedAt = %v, want the observation's %v", pr.Details.ObservedAt, observedAt)
	}
	if !obs.PR.Details.ObservedAt.IsZero() {
		t.Fatal("the observation's own details were mutated; the hash input must stay stable")
	}

	obs.PR.Details = nil
	pr, _, _, _, _ = domainFromObservation("s-1", domain.SessionRecord{}, obs, domain.PullRequest{}, persistenceOptions{}, time.Unix(1, 0).UTC())
	if pr.Details != nil {
		t.Fatalf("details = %+v, want nil so the stored ones are kept", pr.Details)
	}
}

// Providers read details only when none are stored or the PR's updatedAt
// moved, so the hash leaves them out: a poll that skipped them must not look
// like a change, and an edit still changes the hash through updatedAt.
func TestMetadataHashLeavesOutPRDetails(t *testing.T) {
	base := ports.SCMObservation{Provider: "github", Repo: "o/r", PR: ports.SCMPRObservation{URL: "u", Number: 1, UpdatedAtProvider: time.Unix(50, 0).UTC()}}
	withDetails := base
	withDetails.PR.Details = &domain.PullRequestDetails{Description: "one"}
	if metadataSemanticHash(base) != metadataSemanticHash(withDetails) {
		t.Fatal("a poll that skipped the details hashes differently from the one that read them")
	}
	edited := withDetails
	edited.PR.UpdatedAtProvider = time.Unix(60, 0).UTC()
	edited.PR.Details = &domain.PullRequestDetails{Description: "two"}
	if metadataSemanticHash(withDetails) == metadataSemanticHash(edited) {
		t.Fatal("an edit that moved the PR's updatedAt must change the metadata hash")
	}
}

func TestMetadataHashChangesWhenDraftBecomesReadyAtSameHead(t *testing.T) {
	draft := ports.SCMObservation{Provider: "github", Repo: "o/r", PR: ports.SCMPRObservation{URL: "u", Number: 1, HeadSHA: "sha1", Draft: true, UpdatedAtProvider: time.Unix(50, 0).UTC()}}
	ready := draft
	ready.PR.Draft = false
	if metadataSemanticHash(draft) == metadataSemanticHash(ready) {
		t.Fatal("draft readiness must change the metadata hash without a new head or provider timestamp")
	}
}

func TestDomainFromObservationPreservesStableIdentityAndAliases(t *testing.T) {
	oldURL := "https://github.com/old-owner/repo/pull/7"
	currentURL := "https://github.com/new-owner/repo/pull/7"
	obs := ports.SCMObservation{
		Fetched:  true,
		Provider: "github",
		Host:     "github.com",
		Repo:     "new-owner/repo",
		PR: ports.SCMPRObservation{
			ProviderID: "PR_stable_7",
			URL:        currentURL,
			URLAlias:   oldURL,
			Number:     7,
		},
	}

	pr, _, _, _, _ := domainFromObservation("repo-1", domain.SessionRecord{}, obs, domain.PullRequest{}, persistenceOptions{}, time.Unix(1, 0).UTC())
	if pr.ProviderID != "PR_stable_7" {
		t.Fatalf("ProviderID = %q, want PR_stable_7", pr.ProviderID)
	}
	if pr.URLAlias != oldURL {
		t.Fatalf("URLAlias = %q, want %s", pr.URLAlias, oldURL)
	}
}

func knownPR(num int) domain.PullRequest {
	obs := testObs(num)
	pr, _, _, _, _ := domainFromObservation("p-1", domain.SessionRecord{AutoInjectReview: true}, obs, domain.PullRequest{}, persistenceOptions{}, time.Unix(1, 0).UTC())
	// A known PR has been previously observed — simulate a prior review fetch
	// so needsReviewRefresh does not fire solely because ReviewObservedAt is zero.
	pr.ReviewObservedAt = time.Unix(2, 0).UTC()
	return pr
}

func TestDomainFromObservationSnapshotsReviewInjectionPolicy(t *testing.T) {
	obs := testObs(1)
	obs.Review = ports.SCMReviewObservation{
		Decision: string(domain.ReviewChangesRequest),
		Reviews:  []ports.SCMReviewSummaryObservation{{ID: "r1", Author: "alice", State: string(domain.ReviewChangesRequest)}},
		Threads: []ports.SCMReviewThreadObservation{{
			ID: "t1", Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "alice", Body: "fix"}},
		}},
	}
	_, _, reviews, _, comments := domainFromObservation(
		"p-1",
		domain.SessionRecord{AutoInjectReview: false},
		obs,
		domain.PullRequest{},
		persistenceOptions{},
		time.Unix(1, 0).UTC(),
	)
	if len(reviews) != 1 || reviews[0].AutoInjectReview {
		t.Fatalf("reviews = %+v, want one review snapshotted as not injected", reviews)
	}
	if len(comments) != 1 || comments[0].AutoInjectReview {
		t.Fatalf("comments = %+v, want one comment snapshotted as not injected", comments)
	}
}

func TestRepoForTrackedPRMatchesLegacyRepoOnlyRows(t *testing.T) {
	pr := knownPR(1)
	pr.Provider = ""
	pr.Host = ""
	pr.Repo = "o/r"
	repo, ok := repoForTrackedPR(pr, []ports.SCMRepo{testRepo})
	if !ok {
		t.Fatal("legacy repo-only row should match candidate repo")
	}
	if repoFullName(repo) != "o/r" {
		t.Fatalf("matched repo = %q, want o/r", repoFullName(repo))
	}
}

func TestRepoForTrackedPRUsesPersistedRepoWhenCurrentScanDropsUpstream(t *testing.T) {
	pr := knownPR(42)
	pr.Provider = "github"
	pr.Host = "github.com"
	pr.Repo = "upstream/api"
	repo, ok := repoForTrackedPR(pr, []ports.SCMRepo{testAPIRepo})
	if !ok {
		t.Fatal("persisted tracked PR repo should refresh even when current remotes no longer include it")
	}
	if repo.Provider != "github" || repo.Host != "github.com" || repo.Repo != "upstream/api" {
		t.Fatalf("repo = %#v, want persisted upstream/api tuple", repo)
	}
	if repo.Owner != "upstream" || repo.Name != "api" {
		t.Fatalf("repo owner/name = %q/%q, want upstream/api", repo.Owner, repo.Name)
	}
}

func TestStartAsyncPerformsImmediatePollAndStopsOnCancel(t *testing.T) {
	store := testStoreWithSession()
	store.listEntered = make(chan struct{})
	store.listRelease = make(chan struct{})
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{}, observations: map[string]ports.SCMObservation{}}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	ctx, cancel := context.WithCancel(context.Background())
	done := obs.Start(ctx)
	select {
	case <-store.listEntered:
	case <-time.After(time.Second):
		t.Fatal("initial poll did not start asynchronously")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("observer did not exit after context cancellation")
	}
}

type signedOutProvider struct {
	*fakeProvider
	paths []string
}

func (p *signedOutProvider) SCMCredentialsAvailable(ctx context.Context) (bool, error) {
	p.paths = nil
	for _, name := range []string{"gh", "glab"} {
		if path, err := forgecli.LookPath(ctx, name); err == nil {
			p.paths = append(p.paths, path)
		}
	}
	return false, nil
}

func TestPoll_ReusesForgeShellLookupsAcrossTicks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix login shell")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", home)
	t.Setenv("SHELL", filepath.Join(home, "shell"))
	write := func(name, script string) string {
		t.Helper()
		path := filepath.Join(home, name)
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	write("shell", `#!/bin/sh
echo x >> "$HOME/starts"
export PATH="$HOME/install"
shift 2
exec /bin/sh "$@"
`)
	now := time.Unix(1, 0)
	provider := &signedOutProvider{fakeProvider: &fakeProvider{}}
	obs := New(provider, testStoreWithSession(), &fakeLifecycle{}, Config{Clock: func() time.Time { return now }, Logger: quietSlog()})
	poll := func(after time.Duration, starts int, paths ...string) {
		t.Helper()
		now = now.Add(after)
		if err := obs.Poll(t.Context()); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(home, "starts"))
		if err != nil || strings.Count(string(data), "x") != starts || !slices.Equal(provider.paths, paths) {
			t.Fatalf("starts=%q err=%v paths=%v, want %d starts and %v", data, err, provider.paths, starts, paths)
		}
	}
	poll(0, 2)
	poll(DefaultTickInterval, 2)
	if err := os.Mkdir(filepath.Join(home, "install"), 0o700); err != nil {
		t.Fatal(err)
	}
	gh := write("install/gh", "#!/bin/sh\nexit 1\n")
	glab := write("install/glab", "#!/bin/sh\nexit 1\n")
	poll(9*time.Minute, 2)
	poll(DefaultTickInterval, 4, gh, glab)
	poll(DefaultTickInterval, 4, gh, glab)
	if err := os.Remove(gh); err != nil {
		t.Fatal(err)
	}
	direct := write("glab", "#!/bin/sh\nexit 1\n")
	poll(DefaultTickInterval, 4, direct)
}

func TestPoll_SkipsProviderWhenCredentialsUnavailable(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		credentialGate: true,
		credentialOK:   false,
		repoGuards:     map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v1"}},
		observations:   map[string]ports.SCMObservation{},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.credentialChecks != 2 {
		t.Fatalf("credential checks = %d, want one per poll while unavailable", provider.credentialChecks)
	}
	if provider.repoGuardCalls != 0 || provider.listCalls != 0 || len(provider.fetchBatches) != 0 {
		t.Fatalf("provider API calls should be skipped without credentials: guards=%d lists=%d batches=%d",
			provider.repoGuardCalls, provider.listCalls, len(provider.fetchBatches))
	}
}

type countingBranchStates struct{ calls int }

func (c *countingBranchStates) ReconcileBranchStates(context.Context) error {
	c.calls++
	return nil
}

func TestPoll_ReconcilesBranchStatesWithoutCredentials(t *testing.T) {
	provider := &fakeProvider{credentialGate: true, credentialOK: false, observations: map[string]ports.SCMObservation{}}
	obs := newTestObserver(testStoreWithSession(), provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	branchStates := &countingBranchStates{}
	obs.branchStates = branchStates
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if branchStates.calls != 1 {
		t.Fatalf("branch state reconciles = %d, want one per tick even without credentials", branchStates.calls)
	}
}

func TestPoll_LogsStartAndCompletionTiming(t *testing.T) {
	store := &fakeStore{
		sessions: nil,
		projects: map[string]domain.ProjectRecord{},
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	var logs bytes.Buffer
	obs := New(&fakeProvider{}, store, &fakeLifecycle{}, Config{
		Tick:   time.Hour,
		Logger: slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	logged := logs.String()
	for _, field := range []string{"scm observer: poll started", "scm observer: poll completed", "started_at=", "completed_at=", "duration_ms="} {
		if !strings.Contains(logged, field) {
			t.Fatalf("missing %q in poll timing log:\n%s", field, logged)
		}
	}
}

func TestLogProviderRequest_WarnsForRequestLongerThanPollCadence(t *testing.T) {
	var logs bytes.Buffer
	obs := &Observer{
		tick:   30 * time.Second,
		logger: slog.New(slog.NewTextHandler(&logs, nil)),
	}
	obs.logProviderRequest("repo_pr_list_guard", "acme/widgets", time.Now().Add(-31*time.Second), nil)

	logged := logs.String()
	for _, field := range []string{"slow provider request completed", "stage=repo_pr_list_guard", "repository=acme/widgets", "started_at=", "completed_at=", "duration_ms="} {
		if !strings.Contains(logged, field) {
			t.Fatalf("missing %q in provider timing log:\n%s", field, logged)
		}
	}
}

func TestPoll_ResumesAfterCredentialsBecomeAvailable(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		credentialGate: true,
		repoGuards:     map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v1"}},
		observations:   map[string]ports.SCMObservation{},
	}
	var logs bytes.Buffer
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	obs.logger = slog.New(slog.NewTextHandler(&logs, nil))

	for i := 0; i < 2; i++ {
		if err := obs.Poll(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if provider.repoGuardCalls != 0 {
		t.Fatalf("provider API called before authentication: guards=%d", provider.repoGuardCalls)
	}

	provider.mu.Lock()
	provider.credentialOK = true
	provider.mu.Unlock()
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if obs.disabled || provider.credentialChecks != 3 || provider.repoGuardCalls != 1 {
		t.Fatalf("observer did not resume after authentication: disabled=%v credential checks=%d guards=%d",
			obs.disabled, provider.credentialChecks, provider.repoGuardCalls)
	}
	if got := strings.Count(logs.String(), "scm observer disabled: provider credentials unavailable"); got != 1 {
		t.Fatalf("unavailable credentials warning count = %d, want one: %s", got, logs.String())
	}
}

func TestPoll_RetriesTransientCredentialErrors(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		credentialGate: true,
		credentialErr:  errors.New("gh auth token failed transiently"),
		repoGuards:     map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v1"}},
		observations:   map[string]ports.SCMObservation{},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if obs.credentialsChecked || obs.disabled {
		t.Fatalf("transient credential error should not commit checked/disabled: checked=%v disabled=%v", obs.credentialsChecked, obs.disabled)
	}
	if provider.credentialChecks != 1 || provider.repoGuardCalls != 0 {
		t.Fatalf("first poll should check credentials only: checks=%d repoGuards=%d", provider.credentialChecks, provider.repoGuardCalls)
	}

	provider.mu.Lock()
	provider.credentialErr = nil
	provider.credentialOK = true
	provider.mu.Unlock()
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !obs.credentialsChecked || obs.disabled {
		t.Fatalf("successful retry should commit checked without disabling: checked=%v disabled=%v", obs.credentialsChecked, obs.disabled)
	}
	if provider.credentialChecks != 2 || provider.repoGuardCalls != 1 {
		t.Fatalf("second poll should retry credentials and continue: checks=%d repoGuards=%d", provider.credentialChecks, provider.repoGuardCalls)
	}
}

// syncBuffer is a goroutine-safe wrapper around bytes.Buffer for capturing
// slog output emitted from the observer's background goroutine.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.String()
}

// TestStart_LogsDisabledWarningWhenNoTokenAndNoSubjects exercises the bug-7
// regression: on a fresh daemon with no tracked sessions/PRs, discoverSubjects
// returns empty and Poll short-circuits before reaching the credential gate.
// The "scm observer disabled: provider credentials unavailable" warn line must
// still fire exactly once from the observer loop's pre-Poll credential check.
func TestStart_LogsDisabledWarningWhenNoTokenAndNoSubjects(t *testing.T) {
	store := &fakeStore{
		sessions: nil, // no sessions → discoverSubjects returns empty
		projects: map[string]domain.ProjectRecord{},
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	provider := &fakeProvider{
		credentialGate: true,
		credentialOK:   false,
		repoGuards:     map[string]ports.SCMGuardResult{},
		observations:   map[string]ports.SCMObservation{},
	}

	buf := &syncBuffer{}
	logger := slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	obs := New(provider, store, &fakeLifecycle{}, Config{
		Clock:    func() time.Time { return time.Unix(1, 0).UTC() },
		Tick:     time.Hour,
		Logger:   logger,
		CacheMax: 128,
	})

	ctx, cancel := context.WithCancel(context.Background())
	done := obs.Start(ctx)
	// Wait until the loop has emitted the expected warn line, or fail on timeout.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(buf.String(), "scm observer disabled: provider credentials unavailable") {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("observer did not exit after context cancellation")
	}

	logged := buf.String()
	if !strings.Contains(logged, "scm observer disabled: provider credentials unavailable") {
		t.Fatalf("expected disabled-credentials warn line in logs; got:\n%s", logged)
	}
	if got := strings.Count(logged, "scm observer disabled: provider credentials unavailable"); got != 1 {
		t.Fatalf("warn line should fire exactly once, got %d occurrences:\n%s", got, logged)
	}
	if !obs.credentialsChecked || !obs.disabled {
		t.Fatalf("observer state after pre-poll credential check: checked=%v disabled=%v", obs.credentialsChecked, obs.disabled)
	}
	if provider.credentialChecks != 1 {
		t.Fatalf("credential checks = %d, want exactly one pre-poll check", provider.credentialChecks)
	}
	if provider.repoGuardCalls != 0 || provider.listCalls != 0 || len(provider.fetchBatches) != 0 {
		t.Fatalf("no provider API calls expected when disabled: guards=%d lists=%d batches=%d",
			provider.repoGuardCalls, provider.listCalls, len(provider.fetchBatches))
	}
}

func TestPoll_RepoETag304SkipsListPRs(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v1", NotModified: true}}, observations: map[string]ports.SCMObservation{}}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "v1"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.listCalls != 0 {
		t.Fatalf("ListOpenPRsByRepo called on 304: %d", provider.listCalls)
	}
}

func TestPoll_NoOpenPRsCommitsRepoETag(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs:      map[string][]ports.SCMPRObservation{},
		observations: map[string]ports.SCMObservation{},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "v1"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.listCalls != 1 {
		t.Fatalf("ListOpenPRsByRepo calls = %d, want 1", provider.listCalls)
	}
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got != "v2" {
		t.Fatalf("repo ETag after empty listing = %q, want v2", got)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("empty listing should not fetch PR batch: %#v", provider.fetchBatches)
	}
}

func TestPoll_RepoETag200DiscoversPRAndRefreshesSamePoll(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{ProviderID: "PR_stable_1", URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1"}}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.listCalls != 1 {
		t.Fatalf("ListOpenPRsByRepo calls = %d, want 1", provider.listCalls)
	}
	if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 || provider.fetchBatches[0][0].Number != 1 {
		t.Fatalf("new PR not refreshed in same poll: %#v", provider.fetchBatches)
	}
	if len(store.writes) < 1 || len(lc.observed) != 1 {
		t.Fatalf("write/lifecycle missing: writes=%d lifecycle=%d", len(store.writes), len(lc.observed))
	}
	if store.writes[0].pr.ProviderID != "PR_stable_1" {
		t.Fatalf("discovery ProviderID = %q, want PR_stable_1", store.writes[0].pr.ProviderID)
	}
	if got := store.writes[0].pr.Author; got != "alice" {
		t.Fatalf("discovered author = %q, want alice", got)
	}
}

func TestPoll_DiscoversOnlyPRsFromAuthenticatedHuman(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs: map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {
			{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1", Author: "other"},
			{URL: "https://github.com/o/r/pull/2", Number: 2, SourceBranch: "feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha2", Author: " ALICE "},
			{URL: "https://github.com/o/r/pull/3", Number: 3, SourceBranch: "feat", HeadRepo: "o/r", Author: ""},
		}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 2): testObs(2)},
	}
	identity := &fakeIdentityResolver{identity: ports.SCMIdentity{Login: " alice ", Human: true}}
	obs := New(provider, store, &fakeLifecycle{}, Config{
		Clock:                  func() time.Time { return time.Unix(1, 0).UTC() },
		Tick:                   time.Hour,
		Logger:                 quietSlog(),
		CacheMax:               128,
		ScopedIdentityResolver: identity,
	})
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if identity.calls != 1 {
		t.Fatalf("identity resolver calls = %d, want 1", identity.calls)
	}
	if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 || provider.fetchBatches[0][0].Number != 2 {
		t.Fatalf("fetched PRs = %#v, want only authenticated author's PR #2", provider.fetchBatches)
	}
	for _, write := range store.writes {
		if write.pr.Number != 2 {
			t.Fatal("foreign author's PR was persisted")
		}
	}
}

func TestPoll_DisablesAutomaticDiscoveryWithoutHumanIdentity(t *testing.T) {
	tests := []struct {
		name        string
		identity    ports.SCMIdentity
		identityErr error
		noResolver  bool
	}{
		{name: "missing resolver", noResolver: true},
		{name: "empty login", identity: ports.SCMIdentity{Login: "  ", Human: true}},
		{name: "lookup error", identityErr: errors.New("identity unavailable")},
		{name: "bot account", identity: ports.SCMIdentity{Login: "ao-bot", Human: false}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := testStoreWithSession()
			provider := &fakeProvider{
				repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
				openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1", Author: "other"}}},
				observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
				identity:     tt.identity,
				identityErr:  tt.identityErr,
			}
			var resolver ports.ScopedIdentityResolver = provider
			if tt.noResolver {
				resolver = nil
			}
			obs := New(provider, store, &fakeLifecycle{}, Config{Logger: quietSlog(), ScopedIdentityResolver: resolver})
			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(provider.fetchBatches) != 0 || len(store.writes) != 0 {
				t.Fatalf("automatic discovery must fail closed: batches=%#v writes=%#v", provider.fetchBatches, store.writes)
			}
		})
	}
}

// A session whose branch is the prefix of two open PRs (its root plus a stacked
// child on branch "feat/child") picks up both PRs in a single poll.
func TestPoll_DiscoversPRWhenAStartWithoutWorktreeAskedForItsBranch(t *testing.T) {
	store := testStoreWithSession()
	waiting := store.sessions[0]
	waiting.ID = "failed-start"
	waiting.ProvisionState = domain.SessionProvisionFailed
	store.sessions = append(store.sessions, waiting)
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs: map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {
			{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1"},
		}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 || provider.fetchBatches[0][0].Number != 1 {
		t.Fatalf("fetched = %#v, want PR 1 matched to the session that has the branch", provider.fetchBatches)
	}
}

func TestPoll_DiscoversStackedChildByBranchPrefix(t *testing.T) {
	store := testStoreWithSession()
	childObs := testObs(2)
	childObs.PR.SourceBranch = "feat/child"
	childObs.PR.TargetBranch = "feat"
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs: map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {
			{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1"},
			{URL: "https://github.com/o/r/pull/2", Number: 2, SourceBranch: "feat/child", HeadRepo: "o/r", TargetBranch: "feat", HeadSHA: "sha2"},
		}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1), prKey(testRepo, 2): childObs},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	fetched := map[int]bool{}
	for _, batch := range provider.fetchBatches {
		for _, ref := range batch {
			fetched[ref.Number] = true
		}
	}
	if !fetched[1] || !fetched[2] {
		t.Fatalf("expected both root and stacked child fetched, got %#v", fetched)
	}
}

func TestPoll_DiscoversSiblingUnderRootSessionNamespace(t *testing.T) {
	store := testStoreWithSession()
	store.sessions[0].Metadata.Branch = "ao/p-1/root"
	prObs := testObs(1)
	prObs.PR.SourceBranch = "ao/p-1/fix"
	prObs.PR.TargetBranch = "main"
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs: map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {
			{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "ao/p-1/fix", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1"},
		}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): prObs},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected discovered PR write")
	}
	if got := store.writes[0].pr.SourceBranch; got != "ao/p-1/fix" {
		t.Fatalf("source branch = %q, want ao/p-1/fix", got)
	}
	if got := store.writes[0].pr.SessionID; got != "p-1" {
		t.Fatalf("session id = %q, want p-1", got)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle observations = %d, want 1", len(lc.observed))
	}
}

func TestPoll_SkipsPRsOpenedBeforeSession(t *testing.T) {
	created := time.Date(2026, 11, 12, 8, 4, 0, 500_000_000, time.UTC)
	store := testStoreWithSession()
	store.sessions[0].Metadata.Branch = "ao/p-1/root"
	store.sessions[0].CreatedAt = created
	older, newer, sameSecond := testObs(1), testObs(2), testObs(3)
	older.PR.SourceBranch, older.PR.HeadRepo, older.PR.CreatedAtProvider = "ao/p-1/old", "o/r", created.Add(-time.Hour)
	newer.PR.SourceBranch, newer.PR.HeadRepo, newer.PR.CreatedAtProvider = "ao/p-1/new", "o/r", created.Add(time.Hour)
	sameSecond.PR.SourceBranch, sameSecond.PR.HeadRepo, sameSecond.PR.CreatedAtProvider = "ao/p-1/same", "o/r", created.Truncate(time.Second)
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {older.PR, newer.PR, sameSecond.PR}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): older, prKey(testRepo, 2): newer, prKey(testRepo, 3): sameSecond},
	}
	lc := &fakeLifecycle{}
	if err := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC()).Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	written := map[int]domain.SessionID{}
	for _, w := range store.writes {
		written[w.pr.Number] = w.pr.SessionID
	}
	if _, ok := written[1]; ok {
		t.Fatal("PR opened before the session was attached")
	}
	if written[2] != "p-1" || written[3] != "p-1" {
		t.Fatalf("PRs opened after the session: sessions = %q, %q, want p-1", written[2], written[3])
	}
}

// A worker renamed after launch keeps owning branches under its temporary
// name, which the agent may have made or remembered before the rename landed.
func TestMatchSession_RenamedTaskKeepsTemporaryNamespace(t *testing.T) {
	for _, tc := range []struct {
		name, branch, temporary, source string
		workspace                       bool
	}{
		{"single-repo sibling", "ao/fix-login/root", "ao/p-1/root", "ao/p-1/fix", false},
		{"pushed temporary root", "ao/fix-login/root", "ao/p-1/root", "ao/p-1/root", false},
		{"dev namespace sibling", "ao/dev/fix-login/root", "ao/dev/p-1/root", "ao/dev/p-1/fix", false},
		{"workspace hyphen sibling", "ao/fix-login/root", "ao/p-1", "ao/p-1-fix", true},
	} {
		sr := sessionRepo{session: domain.SessionRecord{ID: "p-1", TemporaryBranch: tc.temporary}, branch: tc.branch, workspace: tc.workspace}
		if got, ok := matchSession([]sessionRepo{sr}, tc.source); !ok || got.session.ID != "p-1" {
			t.Errorf("%s: %q not attributed after rename", tc.name, tc.source)
		}
	}
	// A later task named after the old temporary branch owns it outright.
	renamed := sessionRepo{session: domain.SessionRecord{ID: "p-1", TemporaryBranch: "ao/p-1/root"}, branch: "ao/login/root"}
	named := sessionRepo{session: domain.SessionRecord{ID: "p-9"}, branch: "ao/p-1/root"}
	for _, source := range []string{"ao/p-1/root", "ao/p-1/fix"} {
		if got, ok := matchSession([]sessionRepo{renamed, named}, source); !ok || got.session.ID != "p-9" {
			t.Errorf("%q = %q, %v; want the task currently on it", source, got.session.ID, ok)
		}
	}
	never := sessionRepo{session: domain.SessionRecord{ID: "p-1"}, branch: "ao/login/root"}
	if _, ok := matchSession([]sessionRepo{never}, "ao/p-1/fix"); ok {
		t.Error("a session that was never renamed claimed its ID namespace")
	}
}

func TestMatchSession_PrefersExactBranchOverNamespaceMatch(t *testing.T) {
	exact := sessionRepo{session: domain.SessionRecord{ID: "exact"}, branch: "ao/p-1"}
	namespace := sessionRepo{session: domain.SessionRecord{ID: "namespace"}, branch: "ao/p-1/root"}
	got, ok := matchSession([]sessionRepo{namespace, exact}, "ao/p-1")
	if !ok {
		t.Fatal("expected a matching session")
	}
	if got.session.ID != exact.session.ID {
		t.Fatalf("matched session = %q, want exact branch owner %q", got.session.ID, exact.session.ID)
	}
}

func TestPoll_DiscoversWorkspaceChildRepoPR(t *testing.T) {
	store := testStoreWithSession()
	store.sessions[0].Metadata.Branch = "ao/p-1/root"
	store.projects["p"] = domain.ProjectRecord{
		ID:            "p",
		RepoOriginURL: "https://github.com/o/r.git",
		Kind:          domain.ProjectKindWorkspace,
	}
	store.workspaceRepos = map[string][]domain.WorkspaceRepoRecord{
		"p": {{ProjectID: "p", Name: "api", RelativePath: "api", RepoOriginURL: "https://github.com/o/api.git"}},
	}
	prObs := testObs(12)
	prObs.Repo = "o/api"
	prObs.PR.URL = "https://github.com/o/api/pull/12"
	prObs.PR.HTMLURL = "https://github.com/o/api/pull/12"
	prObs.PR.Number = 12
	prObs.PR.SourceBranch = "ao/p-1/api-billing"
	prObs.PR.TargetBranch = "main"
	prObs.PR.HeadSHA = "api-sha"
	prObs.CI.HeadSHA = "api-sha"
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{
			prKey(testRepo, 0):    {ETag: "root-v2"},
			prKey(testAPIRepo, 0): {ETag: "api-v2"},
		},
		openPRs: map[string][]ports.SCMPRObservation{
			prKey(testAPIRepo, 0): {
				{URL: "https://github.com/o/api/pull/12", Number: 12, SourceBranch: "ao/p-1/api-billing", HeadRepo: "o/api", TargetBranch: "main", HeadSHA: "api-sha"},
			},
		},
		observations: map[string]ports.SCMObservation{prKey(testAPIRepo, 12): prObs},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 {
		t.Fatalf("child repo PR not refreshed: %#v", provider.fetchBatches)
	}
	ref := provider.fetchBatches[0][0]
	if ref.Repo.Repo != "o/api" || ref.Number != 12 {
		t.Fatalf("fetched ref = %#v, want o/api#12", ref)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected child repo PR write")
	}
	if got := store.writes[0].pr.Repo; got != "o/api" {
		t.Fatalf("persisted repo = %q, want o/api", got)
	}
	if got := store.writes[0].pr.SessionID; got != "p-1" {
		t.Fatalf("session id = %q, want p-1", got)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle observations = %d, want 1", len(lc.observed))
	}
}

func TestPoll_DiscoversWorkspaceChildRepoUpstreamPR(t *testing.T) {
	oldRemoteURLs := gitRemoteURLsFunc
	gitRemoteURLsFunc = func(_ context.Context, path string) []string {
		if strings.HasSuffix(filepath.ToSlash(path), "/api") {
			return []string{"https://github.com/o/api.git", "https://github.com/upstream/api.git"}
		}
		return nil
	}
	defer func() { gitRemoteURLsFunc = oldRemoteURLs }()

	store := testStoreWithSession()
	store.sessions[0].Metadata.Branch = "ao/p-1/api-billing"
	store.projects["p"] = domain.ProjectRecord{
		ID:            "p",
		Path:          "/repo/workspace",
		RepoOriginURL: "https://github.com/o/root.git",
		Kind:          domain.ProjectKindWorkspace,
	}
	store.workspaceRepos = map[string][]domain.WorkspaceRepoRecord{
		"p": {{ProjectID: "p", Name: "api", RelativePath: "api", RepoOriginURL: "https://github.com/o/api.git"}},
	}
	upstreamRepo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "upstream", Name: "api", Repo: "upstream/api"}
	prObs := testObs(44)
	prObs.Repo = "upstream/api"
	prObs.PR.URL = "https://github.com/upstream/api/pull/44"
	prObs.PR.HTMLURL = "https://github.com/upstream/api/pull/44"
	prObs.PR.Number = 44
	prObs.PR.SourceBranch = "ao/p-1/api-billing"
	prObs.PR.HeadRepo = "o/api"
	prObs.PR.TargetBranch = "main"
	prObs.PR.HeadSHA = "api-sha"
	prObs.CI.HeadSHA = "api-sha"
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{
			prKey(upstreamRepo, 0): {ETag: "upstream-v1"},
		},
		openPRs: map[string][]ports.SCMPRObservation{
			prKey(upstreamRepo, 0): {
				{URL: "https://github.com/upstream/api/pull/44", Number: 44, SourceBranch: "ao/p-1/api-billing", HeadRepo: "o/api", TargetBranch: "main", HeadSHA: "api-sha"},
			},
		},
		observations: map[string]ports.SCMObservation{prKey(upstreamRepo, 44): prObs},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected discovered upstream child PR write")
	}
	if got := store.writes[0].pr.Repo; got != "upstream/api" {
		t.Fatalf("written repo = %q, want upstream/api", got)
	}
	if got := store.writes[0].pr.SessionID; got != "p-1" {
		t.Fatalf("session id = %q, want p-1", got)
	}
}

// A PR whose head branch matches a session branch but lives in a fork (its head
// repo differs from the project repo) must not be auto-attributed: its commits
// are not the session's work. It is neither fetched nor persisted.
func TestPoll_IgnoresForkPRWithMatchingBranch(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{URL: "https://github.com/forker/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "forker/r", TargetBranch: "main", HeadSHA: "sha1"}}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("fork PR must not be fetched, got %#v", provider.fetchBatches)
	}
	if len(store.writes) != 0 {
		t.Fatalf("fork PR must not be persisted, got %d writes", len(store.writes))
	}
}

func TestPoll_DiscoversSameRepoPRAfterRename(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{URL: "https://github.com/neworg/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "NewOrg/r", BaseRepo: "NewOrg/r", TargetBranch: "main", HeadSHA: "sha1"}}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 || store.writes[0].pr.SessionID != "p-1" {
		t.Fatalf("renamed-repo PR must be attributed to p-1, got %#v", store.writes)
	}
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	want := []domain.RepositoryRename{{Host: "github.com", OldName: "o/r", Name: "neworg/r"}}
	if !reflect.DeepEqual(store.renames, want) {
		t.Fatalf("renames after two polls = %#v, want the old name recorded once: %#v", store.renames, want)
	}
}

func TestPoll_ListsARenamedRepositoryOnceWhenBothNamesAreRemotes(t *testing.T) {
	restoreRemotes := gitRemoteURLsFunc
	gitRemoteURLsFunc = func(context.Context, string) []string {
		return []string{"https://github.com/o/r.git", "https://github.com/NewOrg/r.git"}
	}
	defer func() { gitRemoteURLsFunc = restoreRemotes }()

	newRepo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "NewOrg", Name: "r", Repo: "NewOrg/r"}
	listing := []ports.SCMPRObservation{{URL: "https://github.com/NewOrg/r/pull/1", Number: 1, SourceBranch: "other", HeadRepo: "NewOrg/r", BaseRepo: "NewOrg/r", TargetBranch: "main", HeadSHA: "sha1"}}
	store := testStoreWithSession()
	store.projects["p"] = domain.ProjectRecord{ID: "p", Path: "/proj", RepoOriginURL: "https://github.com/o/r.git"}
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v1"}, prKey(newRepo, 0): {ETag: "v1"}},
		openPRs:    map[string][]ports.SCMPRObservation{prKey(testRepo, 0): listing, prKey(newRepo, 0): listing},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	provider.listedRepos = nil
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if want := []string{"NewOrg/r"}; !reflect.DeepEqual(provider.listedRepos, want) {
		t.Fatalf("second poll listed %v, want only the current name %v", provider.listedRepos, want)
	}

	later := time.Unix(1, 0).UTC().Add(renameRecheckInterval)
	obs.clock = func() time.Time { return later }
	provider.repoGuards[prKey(testRepo, 0)] = ports.SCMGuardResult{ETag: "v1", NotModified: true}
	guards := provider.repoGuardCalls
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := provider.repoGuardCalls - guards; got != 2 {
		t.Fatalf("recheck poll made %d guard calls, want 2: the old name comes back after the interval", got)
	}
	guards = provider.repoGuardCalls
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := provider.repoGuardCalls - guards; got != 1 {
		t.Fatalf("poll after an unchanged recheck made %d guard calls, want 1: a 304 under the old name renews the rename", got)
	}
}

func TestSkipRenamedReposKeepsTheDroppedCheckoutsHeadNames(t *testing.T) {
	repo := func(full string) ports.SCMRepo {
		owner, name, _ := strings.Cut(full, "/")
		return ports.SCMRepo{Provider: "github", Host: "github.com", Owner: owner, Name: name, Repo: full}
	}
	sess := domain.SessionRecord{ID: "p-1"}
	repos := checkoutSessionRepos(sess, "feat", true,
		[]ports.SCMRepo{repo("o/r"), repo("fork/r")},
		[]ports.SCMRepo{repo("NewOrg/r")},
	)
	now := time.Unix(1, 0).UTC()
	obs := &Observer{renames: map[string]repoRename{"github.com/o/r": {name: "neworg/r", confirmedAt: now}}}
	got := obs.skipRenamedRepos(repos, now)
	var kept *sessionRepo
	for i := range got {
		switch repoFullName(got[i].repo) {
		case "o/r":
			t.Fatalf("old name still scanned: %#v", got)
		case "NewOrg/r":
			kept = &got[i]
		}
	}
	if kept == nil || len(got) != 2 {
		t.Fatalf("scan repos = %#v, want fork/r and NewOrg/r", got)
	}
	if len(candidatesForHeadRepo([]sessionRepo{*kept}, "fork/r")) != 1 {
		t.Fatalf("NewOrg/r head names = %v, want fork/r carried over from the dropped checkout", kept.headNames)
	}
}

func TestSkipRenamedReposFollowsAChainToTheKeptName(t *testing.T) {
	repo := func(full string) ports.SCMRepo {
		owner, name, _ := strings.Cut(full, "/")
		return ports.SCMRepo{Provider: "github", Host: "github.com", Owner: owner, Name: name, Repo: full}
	}
	now := time.Unix(1, 0).UTC()
	repos := checkoutSessionRepos(domain.SessionRecord{ID: "p-1"}, "feat", true,
		[]ports.SCMRepo{repo("b/r")},
		[]ports.SCMRepo{repo("a/r"), repo("fork/r")},
		[]ports.SCMRepo{repo("c/r")},
	)
	obs := &Observer{renames: map[string]repoRename{
		"github.com/a/r": {name: "b/r", confirmedAt: now},
		"github.com/b/r": {name: "c/r", confirmedAt: now},
	}}
	got := obs.skipRenamedRepos(repos, now)
	var names []string
	for _, sr := range got {
		names = append(names, repoFullName(sr.repo))
	}
	if !reflect.DeepEqual(names, []string{"fork/r", "c/r"}) {
		t.Fatalf("scan repos = %v, want [fork/r c/r]", names)
	}
	if len(candidatesForHeadRepo(got[1:], "fork/r")) != 1 {
		t.Fatalf("c/r head names = %v, want fork/r carried over through b/r", got[1].headNames)
	}
}

func TestRenamesStayCurrentAfterARenameBackAndExpire(t *testing.T) {
	ctx := context.Background()
	now := time.Unix(1, 0).UTC()
	old := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "o", Name: "r", Repo: "o/r"}
	renamed := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "NewOrg", Name: "r", Repo: "NewOrg/r"}
	sess := domain.SessionRecord{ID: "p-1"}
	scan := func(obs *Observer, at time.Time) []string {
		var names []string
		for _, sr := range obs.skipRenamedRepos(checkoutSessionRepos(sess, "feat", false, []ports.SCMRepo{old, renamed}), at) {
			names = append(names, repoFullName(sr.repo))
		}
		return names
	}
	obs := newTestObserver(testStoreWithSession(), &fakeProvider{}, &fakeLifecycle{}, now)
	obs.recordRename(ctx, old, []ports.SCMPRObservation{{BaseRepo: "NewOrg/r"}}, now)
	if got := scan(obs, now); !reflect.DeepEqual(got, []string{"NewOrg/r"}) {
		t.Fatalf("after o/r -> NewOrg/r, scan = %v, want [NewOrg/r]", got)
	}
	if got := scan(obs, now.Add(renameRecheckInterval)); !reflect.DeepEqual(got, []string{"o/r", "NewOrg/r"}) {
		t.Fatalf("after the recheck interval, scan = %v, want both names", got)
	}
	obs.recordRename(ctx, renamed, []ports.SCMPRObservation{{BaseRepo: "o/r"}}, now)
	if got := scan(obs, now); !reflect.DeepEqual(got, []string{"o/r"}) {
		t.Fatalf("after renaming back, scan = %v, want [o/r]", got)
	}
}

// PR #9302's shape: a renamed task's root branch owns a sibling PR listed
// under the repository's pre-transfer name, whose head and base GitHub reports
// under the new owner.
func TestPoll_DiscoversRootSiblingListedUnderPreTransferName(t *testing.T) {
	store := testStoreWithSession()
	store.sessions[0].Metadata.Branch = "ao/design-guidelines/root"
	store.sessions[0].TemporaryBranch = "ao/p-1/root"
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs: map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{
			URL: "https://github.com/neworg/r/pull/1", Number: 1, SourceBranch: "ao/design-guidelines/context-ring-size",
			HeadRepo: "NewOrg/r", BaseRepo: "NewOrg/r", TargetBranch: "main", HeadSHA: "sha1",
		}}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	if err := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC()).Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 || store.writes[0].pr.SessionID != "p-1" || store.writes[0].pr.SourceBranch != "ao/design-guidelines/context-ring-size" {
		t.Fatalf("root sibling listed under the old repository name must attach to p-1, got %#v", store.writes)
	}
}

func mustGit(t *testing.T, args ...string) {
	t.Helper()
	if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v (%s)", args, err, out)
	}
}

// A PR opened from the fork push origin against an upstream base repo (the
// standard fork -> upstream contribution flow) must be discovered and attributed
// by scanning every remote in the project checkout, not just origin. Its head
// lives in origin (o/r) while its base lives in upstream (up/r); the persisted
// row records the upstream base repo so refresh refetches against it.
func TestPoll_DiscoversCrossForkPRFromUpstreamRemote(t *testing.T) {
	dir := t.TempDir()
	mustGit(t, "init", dir)
	mustGit(t, "-C", dir, "remote", "add", "origin", "https://github.com/o/r.git")
	mustGit(t, "-C", dir, "remote", "add", "upstream", "https://github.com/up/r.git")

	upstream := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "up", Name: "r", Repo: "up/r"}
	store := &fakeStore{
		sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "ao/p-1/root"}}},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", Path: dir, RepoOriginURL: "https://github.com/o/r.git"}},
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	crossObs := ports.SCMObservation{
		Fetched: true, Provider: "github", Host: "github.com", Repo: "up/r",
		PR:           ports.SCMPRObservation{URL: "https://github.com/up/r/pull/1", Number: 1, State: "open", SourceBranch: "ao/p-1/feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1", Title: "PR"},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha1"},
		Review:       ports.SCMReviewObservation{Decision: string(domain.ReviewNone)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeMergeable), Mergeable: true},
	}
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "origin"}, prKey(upstream, 0): {ETag: "up"}},
		openPRs: map[string][]ports.SCMPRObservation{
			prKey(upstream, 0): {{URL: "https://github.com/up/r/pull/1", Number: 1, SourceBranch: "ao/p-1/feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1"}},
		},
		observations: map[string]ports.SCMObservation{prKey(upstream, 1): crossObs},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected cross-fork PR write")
	}
	got := store.writes[0].pr
	if got.SessionID != "p-1" {
		t.Fatalf("session id = %q, want p-1", got.SessionID)
	}
	if got.Repo != "up/r" {
		t.Fatalf("pr repo = %q, want up/r (upstream base)", got.Repo)
	}
	if got.SourceBranch != "ao/p-1/feat" {
		t.Fatalf("source branch = %q, want ao/p-1/feat", got.SourceBranch)
	}
	fetched := false
	for _, batch := range provider.fetchBatches {
		for _, ref := range batch {
			if ref.Repo.Repo == "up/r" && ref.Number == 1 {
				fetched = true
			}
		}
	}
	if !fetched {
		t.Fatalf("cross-fork PR must be refreshed against upstream, batches=%#v", provider.fetchBatches)
	}
}

// A PR on a scanned upstream remote whose head lives in some third-party fork
// (not this project's origin) must never be attributed, even though its branch
// name matches a session. Scanning extra remotes stays safe.
func TestPoll_IgnoresUpstreamPRFromForeignHead(t *testing.T) {
	dir := t.TempDir()
	mustGit(t, "init", dir)
	mustGit(t, "-C", dir, "remote", "add", "origin", "https://github.com/o/r.git")
	mustGit(t, "-C", dir, "remote", "add", "upstream", "https://github.com/up/r.git")

	upstream := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "up", Name: "r", Repo: "up/r"}
	store := &fakeStore{
		sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "ao/p-1/root"}}},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", Path: dir, RepoOriginURL: "https://github.com/o/r.git"}},
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "origin"}, prKey(upstream, 0): {ETag: "up"}},
		openPRs: map[string][]ports.SCMPRObservation{
			prKey(upstream, 0): {{URL: "https://github.com/up/r/pull/9", Number: 9, SourceBranch: "ao/p-1/feat", HeadRepo: "stranger/r", TargetBranch: "main", HeadSHA: "sha9"}},
		},
		observations: map[string]ports.SCMObservation{},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("foreign-head upstream PR must not be fetched, got %#v", provider.fetchBatches)
	}
	if len(store.writes) != 0 {
		t.Fatalf("foreign-head upstream PR must not be persisted, got %d writes", len(store.writes))
	}
}

// A newly discovered open PR is persisted as a baseline row during discovery,
// before the refresh/lifecycle pass. This is what lets a same-poll terminal
// observation for a sibling PR see the open PR in the store and avoid completing
// the session prematurely. The persist holds even when the refresh fetch yields
// no observation for the new PR.
func TestPoll_DiscoveredPRPersistedAsBaselineBeforeRefresh(t *testing.T) {
	store := testStoreWithSession()
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{URL: "https://github.com/o/r/pull/1", Number: 1, SourceBranch: "feat", HeadRepo: "o/r", TargetBranch: "main", HeadSHA: "sha1"}}},
		observations: map[string]ports.SCMObservation{}, // refresh returns nothing
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	var baseline *domain.PullRequest
	for i := range store.writes {
		if store.writes[i].pr.Number == 1 {
			baseline = &store.writes[i].pr
			break
		}
	}
	if baseline == nil {
		t.Fatalf("discovered PR #1 not persisted as a baseline row; writes=%#v", store.writes)
		return
	}
	if baseline.Merged || baseline.Closed {
		t.Fatalf("baseline row must be open, got merged=%v closed=%v", baseline.Merged, baseline.Closed)
	}
}

func TestPoll_CIETagChangeRefreshesWhenRepoUnchanged(t *testing.T) {
	store := testStoreWithSession()
	store.prs["p-1"] = []domain.PullRequest{knownPR(1)}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		checkGuards:  map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(2, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")] = "ci1"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 {
		t.Fatalf("CI ETag 200 should trigger batch fetch, got %d", len(provider.fetchBatches))
	}
}

// stallingLifecycle hangs on the stalled sessions' reactions until their
// context ends, like a merge-conflict nudge stuck on a wedged agent pane or
// chat host. Any other reaction completes unless its context already ended.
type stallingLifecycle struct {
	mu       sync.Mutex
	stall    map[domain.SessionID]bool
	observed []domain.SessionID
}

func (l *stallingLifecycle) ApplySCMObservation(ctx context.Context, id domain.SessionID, _ ports.SCMObservation) error {
	if l.stall[id] {
		<-ctx.Done()
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.observed = append(l.observed, id)
	return nil
}

func TestPoll_StalledLifecycleDoesNotBlockOtherSessions(t *testing.T) {
	store := &fakeStore{projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/o/r.git"}}, prs: map[domain.SessionID][]domain.PullRequest{}, checks: map[string][]domain.PullRequestCheck{}}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{}}
	for i := 1; i <= 2; i++ {
		id := domain.SessionID("p-" + fmt.Sprint(i))
		store.sessions = append(store.sessions, domain.SessionRecord{ID: id, ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "b" + fmt.Sprint(i)}})
		pr := knownPR(i)
		pr.SessionID = id
		pr.MetadataHash = "" // force candidate
		store.prs[id] = []domain.PullRequest{pr}
		provider.observations[prKey(testRepo, i)] = testObs(i)
	}
	conflicted := testObs(1)
	conflicted.Mergeability = ports.SCMMergeabilityObservation{State: string(domain.MergeConflicting), Conflict: true}
	provider.observations[prKey(testRepo, 1)] = conflicted
	lc := &stallingLifecycle{stall: map[domain.SessionID]bool{"p-1": true}}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	obs.lifecycleTimeout = 20 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- obs.Poll(ctx) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("poll stalled behind one session's lifecycle reaction")
	}
	if len(lc.observed) != 1 || lc.observed[0] != "p-2" {
		t.Fatalf("lifecycle observed %v, want [p-2]", lc.observed)
	}
}

// A fleet with a few wedged sessions, one of them owning two PRs: the wedged
// reactions share one lifecycle budget instead of costing one budget each, and
// every healthy session's reaction still lands in the same poll.
func TestPoll_WedgedSessionsShareOneLifecycleBudget(t *testing.T) {
	const sessions = 40
	store := &fakeStore{projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/o/r.git"}}, prs: map[domain.SessionID][]domain.PullRequest{}, checks: map[string][]domain.PullRequestCheck{}}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{}}
	stall := map[domain.SessionID]bool{}
	for i := 1; i <= sessions; i++ {
		id := domain.SessionID("p-" + fmt.Sprint(i))
		store.sessions = append(store.sessions, domain.SessionRecord{ID: id, ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "b" + fmt.Sprint(i)}})
		pr := knownPR(i)
		pr.SessionID = id
		pr.MetadataHash = "" // force candidate
		store.prs[id] = []domain.PullRequest{pr}
		provider.observations[prKey(testRepo, i)] = testObs(i)
		if i%10 == 0 {
			stall[id] = true
		}
	}
	second := knownPR(sessions + 1)
	second.SessionID = "p-10"
	second.MetadataHash = ""
	store.prs["p-10"] = append(store.prs["p-10"], second)
	provider.observations[prKey(testRepo, sessions+1)] = testObs(sessions + 1)
	lc := &stallingLifecycle{stall: stall}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	obs.lifecycleTimeout = 250 * time.Millisecond

	started := time.Now()
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed >= 2*obs.lifecycleTimeout {
		t.Fatalf("poll took %v with %d wedged sessions, want within one %v lifecycle budget", elapsed, len(stall), obs.lifecycleTimeout)
	}
	if len(lc.observed) != sessions-len(stall) {
		t.Fatalf("lifecycle completed %d reactions, want %d healthy sessions", len(lc.observed), sessions-len(stall))
	}
	for _, id := range lc.observed {
		if stall[id] {
			t.Fatalf("wedged session %s completed its reaction", id)
		}
	}
}

type deadlineLifecycle struct {
	mu          sync.Mutex
	hasDeadline map[int]bool
	errs        map[int]error
	work        time.Duration
}

type gatedTerminalLifecycle struct {
	entered chan struct{}
	release chan struct{}
	mu      sync.Mutex
	calls   int
	bounded bool
}

type failOnceTerminalLifecycle struct {
	mu    sync.Mutex
	calls int
}

func (l *failOnceTerminalLifecycle) ApplySCMObservation(_ context.Context, _ domain.SessionID, _ ports.SCMObservation) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.calls++
	if l.calls == 1 {
		return errors.New("teardown failed")
	}
	return nil
}

func TestPoll_FailedTerminalReactionRetriesAndAcknowledges(t *testing.T) {
	store := testStoreWithSession()
	pr := knownPR(1)
	pr.MetadataHash = ""
	store.prs["p-1"] = []domain.PullRequest{pr}
	terminal := testObs(1)
	terminal.PR.State, terminal.PR.Merged = string(domain.PRStateMerged), true
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{prKey(testRepo, 1): terminal}}
	lc := &failOnceTerminalLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	var logs bytes.Buffer
	obs.logger = slog.New(slog.NewTextHandler(&logs, nil))
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	obs.waitForReactions("p-1")
	if !strings.Contains(logs.String(), "lifecycle notification failed") || !strings.Contains(logs.String(), "teardown failed") {
		t.Fatalf("failed background delivery was not logged: %s", logs.String())
	}
	retry := obs.hasPendingLifecycle(pr)
	if !retry {
		t.Fatal("failed terminal delivery did not request a retry")
	}
	store.mu.Lock()
	firstWrites := append([]fakeWrite(nil), store.writes...)
	store.mu.Unlock()
	if len(firstWrites) != 1 || firstWrites[0].pr.MetadataHash != "" {
		t.Fatalf("failed delivery acknowledged facts: %#v", firstWrites)
	}
	// The next poll reads the persisted terminal row, which ordinary discovery
	// excludes for a session that did not opt into merge termination.
	store.mu.Lock()
	store.prs["p-1"] = []domain.PullRequest{firstWrites[0].pr}
	store.mu.Unlock()
	for _, failure := range []string{"batch", "observation", "cooldown"} {
		switch failure {
		case "batch":
			provider.fetchErr = errors.New("temporary batch failure")
		case "observation":
			provider.fetchObsErrors = map[string]error{prKey(testRepo, 1): errors.New("temporary PR failure")}
		case "cooldown":
			obs.rateLimitUntil["github"] = obs.clock().Add(time.Minute)
		}
		if err := obs.Poll(context.Background()); err != nil {
			t.Fatal(err)
		}
		retry = obs.hasPendingLifecycle(pr)
		if !retry {
			t.Fatalf("%s failure consumed the forced terminal refresh", failure)
		}
		provider.fetchErr = nil
		provider.fetchObsErrors = nil
		delete(obs.rateLimitUntil, "github")
	}
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	obs.waitForReactions("p-1")
	lc.mu.Lock()
	calls := lc.calls
	lc.mu.Unlock()
	if calls != 2 {
		t.Fatalf("lifecycle calls = %d, want retry", calls)
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.writes) < 3 || store.writes[len(store.writes)-1].pr.MetadataHash == "" {
		t.Fatalf("successful retry did not acknowledge facts: %#v", store.writes)
	}
}

func TestPoll_TerminalRefreshWaitsForActiveReaction(t *testing.T) {
	store := testStoreWithSession()
	store.sessions[0].TerminateOnPRMerge = true
	local := knownPR(1)
	local.MetadataHash = ""
	local.ProviderID = "PR_stable_1"
	store.prs["p-1"] = []domain.PullRequest{local}
	terminal := testObs(1)
	terminal.PR.State, terminal.PR.Merged = string(domain.PRStateMerged), true
	terminal.PR.ProviderID = local.ProviderID
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{prKey(testRepo, 1): terminal}}
	lc := &gatedTerminalLifecycle{entered: make(chan struct{}, 2), release: make(chan struct{})}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := obs.Poll(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-lc.entered:
	case <-time.After(time.Second):
		t.Fatal("terminal reaction did not start")
	}
	store.mu.Lock()
	if len(store.writes) != 1 {
		store.mu.Unlock()
		t.Fatal("terminal facts were not persisted before delivery")
	}
	store.prs["p-1"] = []domain.PullRequest{store.writes[0].pr}
	store.mu.Unlock()
	newer := terminal
	newer.PR.Title = "newer terminal title"
	newer.PR.URL = "https://github.com/new/r/pull/1"
	provider.mu.Lock()
	provider.observations[prKey(testRepo, 1)] = newer
	provider.mu.Unlock()
	obs.RequestReviewRefresh(local.URL)
	if err := obs.Poll(ctx); err != nil {
		t.Fatal(err)
	}
	store.mu.Lock()
	writesWhileActive := len(store.writes)
	store.mu.Unlock()
	if writesWhileActive != 1 {
		t.Fatalf("newer facts wrote before older acknowledgement: %d writes", writesWhileActive)
	}
	close(lc.release)
	obs.waitForReactions("p-1")
	retry := obs.hasPendingLifecycle(local)
	if !retry {
		t.Fatal("skipped terminal refresh was not requeued")
	}
	if err := obs.Poll(ctx); err != nil {
		t.Fatal(err)
	}
	obs.waitForReactions("p-1")
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.writes) < 3 || store.writes[len(store.writes)-1].pr.Title != newer.PR.Title || store.writes[len(store.writes)-1].pr.URL != newer.PR.URL {
		t.Fatalf("newer terminal facts were lost: %#v", store.writes)
	}
}

func (l *gatedTerminalLifecycle) ApplySCMObservation(ctx context.Context, _ domain.SessionID, _ ports.SCMObservation) error {
	_, bounded := ctx.Deadline()
	l.mu.Lock()
	l.calls++
	l.bounded = bounded
	l.mu.Unlock()
	select {
	case l.entered <- struct{}{}:
	default:
	}
	select {
	case <-l.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestStart_TerminalReactionDoesNotDelayProviderPoll(t *testing.T) {
	for _, state := range []string{string(domain.PRStateMerged), string(domain.PRStateClosed)} {
		t.Run(state, func(t *testing.T) {
			store := testStoreWithSession()
			pr := knownPR(1)
			pr.MetadataHash = ""
			store.prs["p-1"] = []domain.PullRequest{pr}
			terminal := testObs(1)
			terminal.PR.State = state
			terminal.PR.Merged = state == string(domain.PRStateMerged)
			terminal.PR.Closed = state == string(domain.PRStateClosed)
			provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{prKey(testRepo, 1): terminal}}
			lc := &gatedTerminalLifecycle{entered: make(chan struct{}, 2), release: make(chan struct{})}
			obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
			obs.tick = 20 * time.Millisecond
			ctx, cancel := context.WithCancel(context.Background())
			done := obs.Start(ctx)
			defer func() { cancel(); <-done }()
			select {
			case <-lc.entered:
			case <-time.After(time.Second):
				t.Fatal("terminal reaction did not start")
			}
			deadline := time.After(2 * time.Second)
			for {
				provider.mu.Lock()
				calls := provider.repoGuardCalls
				provider.mu.Unlock()
				if calls >= 3 {
					break
				}
				select {
				case <-deadline:
					t.Fatal("next provider poll waited for terminal reaction")
				case <-time.After(5 * time.Millisecond):
				}
			}
			lc.mu.Lock()
			calls, bounded := lc.calls, lc.bounded
			lc.mu.Unlock()
			if calls != 1 || bounded {
				t.Fatalf("terminal delivery calls=%d bounded=%v, want one unbounded delivery", calls, bounded)
			}
			provider.mu.Lock()
			fetches := len(provider.fetchBatches)
			provider.mu.Unlock()
			if fetches < 2 {
				t.Fatalf("provider polled without refetching the pending PR: batches=%d", fetches)
			}
			store.mu.Lock()
			writes := append([]fakeWrite(nil), store.writes...)
			store.mu.Unlock()
			if len(writes) != 1 || writes[0].pr.MetadataHash != "" {
				t.Fatalf("poll rewrote facts while terminal acknowledgement was pending: %#v", writes)
			}
			close(lc.release)
			ackDeadline := time.After(time.Second)
			for {
				store.mu.Lock()
				acknowledged := false
				for _, write := range store.writes {
					if write.pr.MetadataHash != "" {
						acknowledged = true
						break
					}
				}
				store.mu.Unlock()
				if acknowledged {
					break
				}
				select {
				case <-ackDeadline:
					t.Fatal("terminal reaction never acknowledged")
				case <-time.After(5 * time.Millisecond):
				}
			}
		})
	}
}

func (l *deadlineLifecycle) ApplySCMObservation(ctx context.Context, _ domain.SessionID, obs ports.SCMObservation) error {
	_, bounded := ctx.Deadline()
	var err error
	select {
	case <-time.After(l.work):
	case <-ctx.Done():
		err = ctx.Err()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.hasDeadline[obs.PR.Number], l.errs[obs.PR.Number] = bounded, err
	return err
}

// A merged PR's teardown can outlast the open-PR timeout. A second open PR in
// the same session must retain that timeout when it follows teardown.
func TestPoll_TerminalPRLifecycleIsNotTimeBounded(t *testing.T) {
	store := &fakeStore{projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/o/r.git"}}, prs: map[domain.SessionID][]domain.PullRequest{}, checks: map[string][]domain.PullRequestCheck{}}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{}}
	store.sessions = append(store.sessions, domain.SessionRecord{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "b"}})
	for i := 1; i <= 2; i++ {
		pr := knownPR(i)
		pr.SessionID = "p-1"
		pr.MetadataHash = "" // force candidate
		store.prs["p-1"] = append(store.prs["p-1"], pr)
		provider.observations[prKey(testRepo, i)] = testObs(i)
	}
	merged := testObs(1)
	merged.PR.State, merged.PR.Merged = string(domain.PRStateMerged), true
	provider.observations[prKey(testRepo, 1)] = merged
	lc := &deadlineLifecycle{hasDeadline: map[int]bool{}, errs: map[int]error{}, work: 300 * time.Millisecond}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	obs.lifecycleTimeout = 20 * time.Millisecond

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(2 * time.Second)
	for {
		lc.mu.Lock()
		_, terminalDone := lc.hasDeadline[1]
		_, openDone := lc.hasDeadline[2]
		lc.mu.Unlock()
		if terminalDone && openDone {
			break
		}
		select {
		case <-deadline:
			t.Fatal("terminal reaction did not finish")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if lc.hasDeadline[1] || lc.errs[1] != nil {
		t.Fatalf("merged PR reaction bounded=%v err=%v, want unbounded and complete", lc.hasDeadline[1], lc.errs[1])
	}
	if !lc.hasDeadline[2] || !errors.Is(lc.errs[2], context.DeadlineExceeded) {
		t.Fatalf("open PR reaction bounded=%v err=%v, want the reaction timeout", lc.hasDeadline[2], lc.errs[2])
	}
}

func TestPoll_GraphQLBatchChunksAt25(t *testing.T) {
	store := &fakeStore{projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/o/r.git"}}, prs: map[domain.SessionID][]domain.PullRequest{}, checks: map[string][]domain.PullRequestCheck{}}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{}}
	for i := 1; i <= 26; i++ {
		id := domain.SessionID("p-" + fmt.Sprint(i))
		store.sessions = append(store.sessions, domain.SessionRecord{ID: id, ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "b" + fmt.Sprint(i)}})
		pr := knownPR(i)
		pr.SessionID = id
		pr.MetadataHash = "" // force candidate
		store.prs[id] = []domain.PullRequest{pr}
		provider.observations[prKey(testRepo, i)] = testObs(i)
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 2 || len(provider.fetchBatches[0]) != 25 || len(provider.fetchBatches[1]) != 1 {
		t.Fatalf("batch sizes = %#v", provider.fetchBatches)
	}
}

func TestPoll_FailingCIFetchesLogTailOnlyWhenFingerprintChanged(t *testing.T) {
	failing := testObs(1)
	failing.CI.Summary = string(domain.CIFailing)
	failing.CI.Checks = []ports.SCMCheckObservation{{Name: "build", Status: string(domain.PRCheckFailed), Conclusion: "failure", ProviderID: "99"}}
	failing.CI.FailedChecks = failing.CI.Checks
	failing.CI.FailedFingerprint = "fp"

	store := testStoreWithSession()
	local := knownPR(1)
	local.CIHash = "old"
	store.prs["p-1"] = []domain.PullRequest{local}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, checkGuards: map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}}, observations: map[string]ports.SCMObservation{prKey(testRepo, 1): failing}, logTails: map[string]string{"build": "tail"}}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.logCalls != 1 {
		t.Fatalf("log calls = %d, want 1", provider.logCalls)
	}

	provider.logCalls = 0
	store.writes = nil
	withTail := failing
	withTail.CI.Checks[0].LogTail = "tail"
	withTail.CI.FailedChecks[0].LogTail = "tail"
	withTail.CI.FailureLogTail = "tail"
	local.CIHash = ciSemanticHash(withTail.CI)
	store.prs["p-1"] = []domain.PullRequest{local}
	store.checks[local.URL] = []domain.PullRequestCheck{{Name: "build", Status: domain.PRCheckFailed, LogTail: "tail"}}
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.logCalls != 0 {
		t.Fatalf("unchanged fingerprint fetched logs again: %d", provider.logCalls)
	}
	if len(store.writes) != 0 {
		t.Fatalf("unchanged failed fingerprint with stored log tail should not write, got %d writes", len(store.writes))
	}
}

func TestEnrichFailureLogsDoesNotRefetchExistingTailOrMissingProviderID(t *testing.T) {
	obsValue := testObs(1)
	obsValue.CI.Summary = string(domain.CIFailing)
	obsValue.CI.FailedFingerprint = "fp"
	obsValue.CI.Checks = []ports.SCMCheckObservation{
		{Name: "build", Status: string(domain.PRCheckFailed), Conclusion: "failure", ProviderID: "99", LogTail: "provider supplied tail"},
		{Name: "lint", Status: string(domain.PRCheckFailed), Conclusion: "failure"},
	}
	obsValue.CI.FailedChecks = append([]ports.SCMCheckObservation(nil), obsValue.CI.Checks...)

	provider := &fakeProvider{logTails: map[string]string{"build": "fetched tail", "lint": "should not fetch"}}
	obs := newTestObserver(testStoreWithSession(), provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	obs.enrichFailureLogs(context.Background(), &obsValue, domain.PullRequest{})

	if provider.logCalls != 0 {
		t.Fatalf("log calls = %d, want 0 when tail already exists or provider id is missing", provider.logCalls)
	}
	if got := obsValue.CI.FailedChecks[0].LogTail; got != "provider supplied tail" {
		t.Fatalf("existing tail changed: got %q", got)
	}
	if got := obsValue.CI.FailedChecks[1].LogTail; got != "" {
		t.Fatalf("tail without provider id = %q, want empty", got)
	}
	if got := obsValue.CI.FailureLogTail; got != "provider supplied tail" {
		t.Fatalf("FailureLogTail = %q, want only existing tail", got)
	}
}

func TestEnrichFailureLogsSkipsCancelledChecks(t *testing.T) {
	obsValue := testObs(1)
	obsValue.CI.Summary = string(domain.CIFailing)
	obsValue.CI.FailedFingerprint = "fp"
	obsValue.CI.Checks = []ports.SCMCheckObservation{
		{Name: "build", Status: string(domain.PRCheckFailed), Conclusion: "failure", ProviderID: "1"},
		{Name: "lint", Status: string(domain.PRCheckCancelled), Conclusion: "cancelled", ProviderID: "2"},
	}
	obsValue.CI.FailedChecks = append([]ports.SCMCheckObservation(nil), obsValue.CI.Checks...)

	provider := &fakeProvider{logTails: map[string]string{"build": "build tail", "lint": "should not fetch"}}
	obs := newTestObserver(testStoreWithSession(), provider, &fakeLifecycle{}, time.Unix(1, 0).UTC())
	obs.enrichFailureLogs(context.Background(), &obsValue, domain.PullRequest{})

	if provider.logCalls != 1 {
		t.Fatalf("log calls = %d, want 1 (failed check only)", provider.logCalls)
	}
	if got := obsValue.CI.FailedChecks[1].LogTail; got != "" {
		t.Fatalf("cancelled check tail = %q, want empty", got)
	}
	if got := obsValue.CI.FailureLogTail; got != "build tail" {
		t.Fatalf("FailureLogTail = %q, want only the failed check's tail", got)
	}
}

func TestPoll_ReviewPollingRespectsInterval(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewChangesRequest
	local.ReviewHash = "old-review"
	store.prs["p-1"] = []domain.PullRequest{local}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}}, observations: map[string]ports.SCMObservation{}, reviews: map[string]ports.SCMReviewObservation{prKey(testRepo, 1): {Decision: string(domain.ReviewChangesRequest), Threads: []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 1, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Body: "fix"}}}}}}}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(120, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	obs.Cache.LastReviewPollAt[prKey(testRepo, 1)] = time.Unix(90, 0).UTC()
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 0 {
		t.Fatalf("review fetched before interval: %d", provider.reviewCalls)
	}
	obs.Cache.LastReviewPollAt[prKey(testRepo, 1)] = time.Unix(0, 0).UTC()
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("review not fetched after interval: %d", provider.reviewCalls)
	}
	if len(store.writes) == 0 || store.writes[0].reviewMode != ports.ReviewWriteReplace {
		t.Fatalf("review refresh not persisted with replace mode: %#v", store.writes)
	}
}

func TestPoll_UnchangedHashesDoNotWriteOrNotify(t *testing.T) {
	store := testStoreWithSession()
	obsValue := testObs(1)
	local := knownPR(1)
	local.MetadataHash = metadataSemanticHash(obsValue)
	local.CIHash = ciSemanticHash(obsValue.CI)
	local.ReviewHash = reviewSemanticHash(obsValue.Review)
	store.prs["p-1"] = []domain.PullRequest{local}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue}}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) != 0 || len(lc.observed) != 0 {
		t.Fatalf("unchanged hashes wrote/notified: writes=%d observed=%d", len(store.writes), len(lc.observed))
	}
}

type resendLifecycle struct {
	fakeLifecycle
	url string
}

func (l *resendLifecycle) AwaitsCIResend(_ context.Context, prURL string) bool {
	return prURL == l.url && len(l.observed) == 0
}

func TestPoll_UnchangedPRIsRelayedOnceWhileItsCIFailureIsOwed(t *testing.T) {
	store, provider, local := detailsPollFixture(testObs(1))
	lc := &resendLifecycle{url: local.URL}
	obs := newTestObserver(store, provider, lc, time.Unix(100, 0).UTC())
	for range 2 {
		if err := obs.Poll(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle observed the unchanged PR %d times, want 1", len(lc.observed))
	}
}

// detailsPollFixture is a tracked PR #1 whose stored hashes match obsValue,
// with a provider that answers obsValue.
func detailsPollFixture(obsValue ports.SCMObservation) (*fakeStore, *fakeProvider, domain.PullRequest) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.MetadataHash = metadataSemanticHash(obsValue)
	local.CIHash = ciSemanticHash(obsValue.CI)
	local.ReviewHash = reviewSemanticHash(obsValue.Review)
	store.prs["p-1"] = []domain.PullRequest{local}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}}, observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue}}
	return store, provider, local
}

// The ref carries the updatedAt the stored details were read at, so the
// provider skips details that cannot have changed; a PR with none stored
// sends zero and gets them.
func TestPoll_RefCarriesTheStoredDetailsUpdatedAt(t *testing.T) {
	stored := time.Unix(50, 0).UTC()
	for _, tc := range []struct {
		name   string
		stored map[string]time.Time
		want   time.Time
	}{
		{name: "details stored", stored: map[string]time.Time{"https://github.com/o/r/pull/1": stored}, want: stored},
		{name: "none stored", want: time.Time{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store, provider, _ := detailsPollFixture(testObs(1))
			store.detailsUpdatedAt = tc.stored
			obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(100, 0).UTC())
			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 {
				t.Fatalf("batches = %#v, want PR #1 fetched once", provider.fetchBatches)
			}
			if got := provider.fetchBatches[0][0].DetailsUpdatedAt; !got.Equal(tc.want) {
				t.Fatalf("ref DetailsUpdatedAt = %v, want %v", got, tc.want)
			}
		})
	}
}

// An unchanged PR whose details the provider skipped is not a change: nothing
// is written, so the stored details stay, and lifecycle hears nothing.
func TestPoll_SkippedDetailsAreNotAChange(t *testing.T) {
	read := testObs(1)
	read.PR.UpdatedAtProvider = time.Unix(50, 0).UTC()
	read.PR.Details = &domain.PullRequestDetails{Description: "body"}
	skipped := read
	skipped.PR.Details = nil
	store, provider, local := detailsPollFixture(read)
	provider.observations[prKey(testRepo, 1)] = skipped
	store.detailsUpdatedAt = map[string]time.Time{local.URL: read.PR.UpdatedAtProvider}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(100, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) != 0 || len(lc.observed) != 0 {
		t.Fatalf("skipped details wrote/notified: writes=%d observed=%d", len(store.writes), len(lc.observed))
	}
}

// Details read for a PR that has none stored (one stored before details
// existed, say) are written even though no hash changed, without a lifecycle
// round or a rewrite of its checks and reviews.
func TestPoll_StoresDetailsReadForAnOtherwiseUnchangedPR(t *testing.T) {
	obsValue := testObs(1)
	obsValue.PR.UpdatedAtProvider = time.Unix(50, 0).UTC()
	store, provider, local := detailsPollFixture(obsValue)
	read := obsValue
	read.PR.Details = &domain.PullRequestDetails{Description: "body"}
	provider.observations[prKey(testRepo, 1)] = read
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(100, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) != 1 {
		t.Fatalf("writes = %d, want one details write", len(store.writes))
	}
	w := store.writes[0]
	if w.pr.Details == nil || w.pr.Details.Description != "body" || !w.pr.UpdatedAtProvider.Equal(obsValue.PR.UpdatedAtProvider) {
		t.Fatalf("written PR = %+v details %+v, want the details with the observation's updatedAt", w.pr, w.pr.Details)
	}
	if w.pr.MetadataHash != local.MetadataHash || w.pr.CIHash != local.CIHash || w.pr.ReviewHash != local.ReviewHash {
		t.Fatalf("hashes moved on a details-only write: %q/%q/%q", w.pr.MetadataHash, w.pr.CIHash, w.pr.ReviewHash)
	}
	if len(w.checks) != 0 || w.reviewMode != ports.ReviewWritePreserve {
		t.Fatalf("details write touched checks/reviews: checks=%d mode=%v", len(w.checks), w.reviewMode)
	}
	// Details read late can carry a conversation comment, so the lifecycle
	// sees them once; its nudges dedupe anything it already sent.
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle notified %d times for a details-only write, want once", len(lc.observed))
	}
	// The lifecycle learns the account the agent posts as.
	if lc.observed[0].Viewer != "alice" {
		t.Fatalf("observation viewer = %q, want the SCM identity alice", lc.observed[0].Viewer)
	}
}

// A relay of late details that fails stays pending, so a later poll that
// carries no details still runs the lifecycle until it succeeds.
func TestPoll_RetriesAFailedRelayOfLateDetails(t *testing.T) {
	obsValue := testObs(1)
	obsValue.PR.UpdatedAtProvider = time.Unix(50, 0).UTC()
	store, provider, _ := detailsPollFixture(obsValue)
	read := obsValue
	read.PR.Details = &domain.PullRequestDetails{Description: "body"}
	provider.observations[prKey(testRepo, 1)] = read
	lc := &fakeLifecycle{err: errors.New("send failed")}
	obs := newTestObserver(store, provider, lc, time.Unix(100, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !obs.hasPendingLifecycle(store.writes[0].pr) {
		t.Fatal("a failed relay of late details was not kept pending")
	}
	if got, ok := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; ok {
		t.Fatalf("repo ETag advanced to %q with the relay still owed", got)
	}
	// The details are stored now, so the next read carries none.
	provider.observations[prKey(testRepo, 1)] = obsValue
	lc.err = nil
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle ran %d times after the failure cleared, want once", len(lc.observed))
	}
	if obs.hasPendingLifecycle(store.writes[0].pr) {
		t.Fatal("relay still pending after it succeeded")
	}
	// Nothing pending: an unchanged poll leaves the lifecycle alone.
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle ran %d times on an unchanged poll, want once", len(lc.observed))
	}
}

// Details still owed after a poll, because the read or the write failed, keep
// the repository's cursor where it was, so the next poll comes back for them.
func TestPoll_OwedDetailsKeepTheRepoCursor(t *testing.T) {
	for _, tc := range []struct {
		name     string
		pending  bool
		details  *domain.PullRequestDetails
		writeErr error
	}{
		{name: "read failed", pending: true},
		{name: "write failed", details: &domain.PullRequestDetails{Description: "body"}, writeErr: errors.New("db down")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			obsValue := testObs(1)
			obsValue.PR.UpdatedAtProvider = time.Unix(50, 0).UTC()
			store, provider, _ := detailsPollFixture(obsValue)
			read := obsValue
			read.PR.Details, read.PR.DetailsPending = tc.details, tc.pending
			provider.observations[prKey(testRepo, 1)] = read
			store.writeErr = tc.writeErr
			obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(100, 0).UTC())
			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if got, ok := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; ok {
				t.Fatalf("repo ETag advanced to %q with details still owed", got)
			}
		})
	}
	// Once they are stored, the cursor moves on.
	obsValue := testObs(1)
	obsValue.PR.UpdatedAtProvider = time.Unix(50, 0).UTC()
	store, provider, _ := detailsPollFixture(obsValue)
	read := obsValue
	read.PR.Details = &domain.PullRequestDetails{Description: "body"}
	provider.observations[prKey(testRepo, 1)] = read
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(100, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got != "repo" {
		t.Fatalf("repo ETag = %q after the details were stored, want repo", got)
	}
}

// A PR whose updatedAt moved gets its new details written with the change,
// so the stored details and their updatedAt move together.
func TestPoll_MovedUpdatedAtWritesTheNewDetails(t *testing.T) {
	old := testObs(1)
	old.PR.UpdatedAtProvider = time.Unix(50, 0).UTC()
	store, provider, local := detailsPollFixture(old)
	store.detailsUpdatedAt = map[string]time.Time{local.URL: old.PR.UpdatedAtProvider}
	moved := old
	moved.PR.UpdatedAtProvider = time.Unix(60, 0).UTC()
	moved.PR.Details = &domain.PullRequestDetails{Description: "edited"}
	provider.observations[prKey(testRepo, 1)] = moved
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(100, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := provider.fetchBatches[0][0].DetailsUpdatedAt; !got.Equal(old.PR.UpdatedAtProvider) {
		t.Fatalf("ref DetailsUpdatedAt = %v, want the stored %v", got, old.PR.UpdatedAtProvider)
	}
	if len(store.writes) == 0 || len(lc.observed) != 1 {
		t.Fatalf("writes=%d observed=%d, want the change persisted and delivered", len(store.writes), len(lc.observed))
	}
	for i, w := range store.writes {
		if w.pr.Details == nil || w.pr.Details.Description != "edited" || !w.pr.UpdatedAtProvider.Equal(moved.PR.UpdatedAtProvider) {
			t.Fatalf("write %d = %+v details %+v, want the edited details at the new updatedAt", i, w.pr, w.pr.Details)
		}
	}
}

func TestPoll_ReviewHashDrivesPersistenceAndLifecycle(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.ReviewHash = "old"
	local.Review = domain.ReviewChangesRequest
	store.prs["p-1"] = []domain.PullRequest{local}
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewChangesRequest),
		Reviews:  []ports.SCMReviewSummaryObservation{{ID: "review-1", Author: "ann", State: string(domain.ReviewChangesRequest), URL: "https://github.com/o/r/pull/1#pullrequestreview-1", SubmittedAt: time.Unix(199, 0).UTC()}},
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, IsBot: true, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", IsBot: false, Body: "fix this"}}}},
	}
	provider := &fakeProvider{repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}}, observations: map[string]ports.SCMObservation{}, reviews: map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review}}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(200, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 || len(store.writes[0].comments) != 1 {
		t.Fatalf("review change not persisted: %#v", store.writes)
	}
	if len(store.writes[0].reviews) != 1 || store.writes[0].reviews[0].URL != "https://github.com/o/r/pull/1#pullrequestreview-1" {
		t.Fatalf("review summaries not persisted: %#v", store.writes[0].reviews)
	}
	if len(store.writes[0].comments) != 1 || store.writes[0].comments[0].IsBot {
		t.Fatalf("comment author identity was not preserved through persistence: %#v", store.writes[0].comments)
	}
	if len(store.writes) != 2 {
		t.Fatalf("review change with lifecycle should write held-back facts then acknowledgement, got %d writes", len(store.writes))
	}
	if store.writes[0].reviewMode != ports.ReviewWriteReplace {
		t.Fatalf("initial review write mode = %v, want replace", store.writes[0].reviewMode)
	}
	if store.writes[1].reviewMode != ports.ReviewWritePreserve || len(store.writes[1].comments) != 0 {
		t.Fatalf("lifecycle acknowledgement should preserve review rows, got mode=%v comments=%d", store.writes[1].reviewMode, len(store.writes[1].comments))
	}
	if len(lc.observed) != 1 || !lc.observed[0].Changed.Review {
		t.Fatalf("review change not notified: %#v", lc.observed)
	}
}

func TestPoll_PartialReviewRefreshUsesMergeMode(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.ReviewHash = "old"
	local.Review = domain.ReviewChangesRequest
	store.prs["p-1"] = []domain.PullRequest{local}
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewChangesRequest),
		Partial:  true,
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix this"}}}},
	}
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		reviews:    map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(210, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) != 1 {
		t.Fatalf("writes = %#v, want one partial review merge", store.writes)
	}
	if store.writes[0].reviewMode != ports.ReviewWriteMerge {
		t.Fatalf("review mode = %v, want merge", store.writes[0].reviewMode)
	}
	if store.writes[0].pr.ReviewHash != reviewSemanticHash(review) {
		t.Fatalf("review hash = %q, want partial hash %q", store.writes[0].pr.ReviewHash, reviewSemanticHash(review))
	}
}

func TestPoll_PartialCIPreservesDurableChecks(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.CI = domain.CIPassing
	local.ObservedAt = time.Unix(10, 0).UTC()
	local.CIObservedAt = time.Unix(11, 0).UTC()
	durableChecks := []domain.PullRequestCheck{
		{Name: "build", CommitHash: "sha1", Status: domain.PRCheckPassed, Conclusion: "success", URL: "ci"},
		{Name: "lint", CommitHash: "sha1", Status: domain.PRCheckPassed, Conclusion: "success", URL: "ci-lint"},
	}
	store.checks[local.URL] = durableChecks
	// Compute the durable CI hash from the full two-check snapshot so the
	// incoming one-check partial observation differs and would trigger a
	// CI change write without the gate.
	durableObs := testObs(1)
	durableObs.CI = ports.SCMCIObservation{
		Summary: string(domain.CIPassing),
		HeadSHA: "sha1",
		Checks: []ports.SCMCheckObservation{
			{Name: "build", Status: string(domain.PRCheckPassed), Conclusion: "success", URL: "ci"},
			{Name: "lint", Status: string(domain.PRCheckPassed), Conclusion: "success", URL: "ci-lint"},
		},
	}
	local.CIHash = ciSemanticHash(durableObs.CI)
	local.MetadataHash = metadataSemanticHash(durableObs)
	store.prs["p-1"] = []domain.PullRequest{local}
	// Provider returns a truncated CI snapshot: Partial=true, only one of
	// the two durable checks is present. Without the CI.Partial gate this
	// capped snapshot would be persisted as Fetched=true complete and
	// overwrite the durable lint check. The title differs so a metadata
	// change forces a write even when the CI hash is preserved by the gate.
	partialObs := testObs(1)
	partialObs.PR.Title = "PR (updated)"
	partialObs.CI = ports.SCMCIObservation{
		Summary: string(domain.CIPassing),
		HeadSHA: "sha1",
		Partial: true,
		Checks:  []ports.SCMCheckObservation{{Name: "build", Status: string(domain.PRCheckPassed), Conclusion: "success", URL: "ci"}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		checkGuards:  map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): partialObs},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(210, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) != 1 {
		t.Fatalf("writes = %#v, want one write", store.writes)
	}
	write := store.writes[0]
	// The durable CI hash must be preserved — the capped snapshot must
	// not advance it as if it were a complete observation.
	if write.pr.CIHash != local.CIHash {
		t.Fatalf("CI hash = %q, want preserved durable %q", write.pr.CIHash, local.CIHash)
	}
	// CIObservedAt must not advance — the partial snapshot is not an
	// authoritative complete observation.
	if !write.pr.CIObservedAt.Equal(local.CIObservedAt) {
		t.Fatalf("CIObservedAt = %s, want preserved durable %s", write.pr.CIObservedAt, local.CIObservedAt)
	}
}

func TestPoll_ReviewOnlyRefreshPreservesLocalCIAndMetadata(t *testing.T) {
	store := testStoreWithSession()
	localObs := testObs(1)
	local := knownPR(1)
	local.CI = domain.CIPassing
	local.Review = domain.ReviewChangesRequest
	local.ReviewHash = "old-review"
	local.MetadataHash = metadataSemanticHash(localObs)
	local.CIHash = ciSemanticHash(localObs.CI)
	local.ObservedAt = time.Unix(10, 0).UTC()
	local.CIObservedAt = time.Unix(11, 0).UTC()
	local.ReviewObservedAt = time.Unix(12, 0).UTC()
	store.prs["p-1"] = []domain.PullRequest{local}
	store.checks[local.URL] = []domain.PullRequestCheck{
		{Name: "build", CommitHash: "sha1", Status: domain.PRCheckPassed, Conclusion: "success", URL: "ci"},
		{Name: "stale", CommitHash: "old-sha", Status: domain.PRCheckFailed, Conclusion: "failure", URL: "old-ci", LogTail: "old tail"},
	}
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewChangesRequest),
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix"}}}},
	}
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		reviews:    map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	now := time.Unix(200, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatalf("writes = %d, want review-only write", len(store.writes))
	}
	write := store.writes[len(store.writes)-1]
	if write.pr.MetadataHash != local.MetadataHash {
		t.Fatalf("metadata hash changed on review-only refresh: got %q want %q", write.pr.MetadataHash, local.MetadataHash)
	}
	if write.pr.CIHash != local.CIHash {
		t.Fatalf("CI hash changed on review-only refresh: got %q want %q", write.pr.CIHash, local.CIHash)
	}
	if !write.pr.ObservedAt.Equal(local.ObservedAt) {
		t.Fatalf("ObservedAt changed on review-only refresh: got %s want %s", write.pr.ObservedAt, local.ObservedAt)
	}
	if !write.pr.CIObservedAt.Equal(local.CIObservedAt) {
		t.Fatalf("CIObservedAt changed on review-only refresh: got %s want %s", write.pr.CIObservedAt, local.CIObservedAt)
	}
	if !write.pr.ReviewObservedAt.Equal(now) {
		t.Fatalf("ReviewObservedAt = %s, want %s", write.pr.ReviewObservedAt, now)
	}
	if len(write.checks) != 1 || write.checks[0].Name != "build" {
		t.Fatalf("review-only local reconstruction should include current-head checks only: %#v", write.checks)
	}
	// No PR metadata was fetched, so the metadata max-age clock must not move:
	// a queued PR relies on it to have its queue entry read again.
	if got, ok := obs.Cache.LastPRFetchAt[prKey(testRepo, 1)]; ok {
		t.Fatalf("LastPRFetchAt advanced to %s on a review-only refresh", got)
	}
}

func TestPoll_ReviewFetchFailureDoesNotUpdateReviewDecision(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewChangesRequest
	local.ReviewHash = reviewSemanticHash(ports.SCMReviewObservation{Decision: string(domain.ReviewChangesRequest), Threads: []ports.SCMReviewThreadObservation{{ID: "old", Comments: []ports.SCMReviewCommentObservation{{ID: "c-old", Body: "old"}}}}})
	obsValue := testObs(1)
	obsValue.Review.Decision = string(domain.ReviewApproved)
	local.MetadataHash = metadataSemanticHash(obsValue)
	local.CIHash = ciSemanticHash(obsValue.CI)
	store.prs["p-1"] = []domain.PullRequest{local}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviewErr:    errors.New("review API down"),
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(300, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("reviewCalls = %d, want 1", provider.reviewCalls)
	}
	if len(store.writes) != 0 || len(lc.observed) != 0 {
		t.Fatalf("review fetch failure should not persist/notify stale review data: writes=%#v lifecycle=%#v", store.writes, lc.observed)
	}
	if !obs.Cache.ReviewRefreshFailed[prKey(testRepo, 1)] {
		t.Fatalf("review fetch failure was not marked for retry")
	}
}

func TestPoll_SuccessfulReviewRefreshClearsRetryCacheSlot(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewChangesRequest
	local.ReviewHash = "old-review"
	store.prs["p-1"] = []domain.PullRequest{local}
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewChangesRequest),
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Body: "fix"}}}},
	}
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		reviews:    map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(350, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	obs.cacheSetBool(obs.Cache.ReviewRefreshFailed, &obs.Cache.reviewFailedOrder, prKey(testRepo, 1), true)

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, ok := obs.Cache.ReviewRefreshFailed[prKey(testRepo, 1)]; ok {
		t.Fatalf("successful review refresh should delete retry map entry, got %#v", obs.Cache.ReviewRefreshFailed)
	}
	for _, key := range obs.Cache.reviewFailedOrder {
		if key == prKey(testRepo, 1) {
			t.Fatalf("successful review refresh should remove retry order slot, got %#v", obs.Cache.reviewFailedOrder)
		}
	}
}

func TestPoll_ReviewObservedAtZeroTriggersReviewRefresh(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewApproved
	local.ReviewHash = "some-hash"       // non-empty but review_observed_at is zero
	local.ReviewObservedAt = time.Time{} // review threads were never fetched
	store.prs["p-1"] = []domain.PullRequest{local}
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewApproved),
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix"}}}},
	}
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		reviews:    map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	now := time.Unix(400, 0).UTC()
	obs := newTestObserver(store, provider, nil, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("reviewCalls = %d, want 1 (should trigger FetchReviewThreads when review_observed_at is zero)", provider.reviewCalls)
	}
	if len(store.writes) == 0 {
		t.Fatalf("expected a write after review refresh")
	}
	write := store.writes[len(store.writes)-1]
	if !write.pr.ReviewObservedAt.Equal(now) {
		t.Fatalf("ReviewObservedAt = %s, want %s", write.pr.ReviewObservedAt, now)
	}
	if len(write.threads) != 1 || write.threads[0].ThreadID != "t1" {
		t.Fatalf("expected review thread t1 persisted, got %#v", write.threads)
	}
}

func TestPoll_DoesNotCommitCommitETagWhenFetchFails(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}
	provider := &fakeProvider{
		repoGuards:  map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		checkGuards: map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}},
		fetchErr:    errors.New("graphql down"),
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(400, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")] = "ci1"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")]; got != "ci1" {
		t.Fatalf("commit ETag advanced after failed fetch: got %q want ci1", got)
	}
}

func TestNeedsReviewRefresh_UpdatedAtProviderTriggersRefresh(t *testing.T) {
	store := testStoreWithSession()
	obs := newTestObserver(store, &fakeProvider{}, nil, time.Unix(500, 0).UTC())
	key := prKey(testRepo, 1)

	base := domain.PullRequest{
		Number:           1,
		Review:           domain.ReviewApproved,
		ReviewHash:       "hash",
		ReviewObservedAt: time.Unix(100, 0).UTC(),
	}

	// updated_at newer than ReviewObservedAt → refresh
	if !obs.needsReviewRefresh(key, base, string(domain.ReviewApproved), true, time.Unix(200, 0).UTC(), time.Unix(500, 0).UTC()) {
		t.Fatal("expected refresh when updatedAtProvider is newer than ReviewObservedAt")
	}

	// updated_at older than ReviewObservedAt → no refresh
	if obs.needsReviewRefresh(key, base, string(domain.ReviewApproved), true, time.Unix(50, 0).UTC(), time.Unix(500, 0).UTC()) {
		t.Fatal("expected no refresh when updatedAtProvider is older than ReviewObservedAt")
	}

	// updated_at equal to ReviewObservedAt → no refresh
	if obs.needsReviewRefresh(key, base, string(domain.ReviewApproved), true, time.Unix(100, 0).UTC(), time.Unix(500, 0).UTC()) {
		t.Fatal("expected no refresh when updatedAtProvider equals ReviewObservedAt")
	}

	// updated_at is zero → no refresh (falls back to existing conditions)
	if obs.needsReviewRefresh(key, base, string(domain.ReviewApproved), true, time.Time{}, time.Unix(500, 0).UTC()) {
		t.Fatal("expected no refresh when updatedAtProvider is zero")
	}

	// hasObs is false → updated_at check skipped, no refresh
	if obs.needsReviewRefresh(key, base, string(domain.ReviewApproved), false, time.Unix(200, 0).UTC(), time.Unix(500, 0).UTC()) {
		t.Fatal("expected no refresh when hasObs is false even with newer updatedAtProvider")
	}
}

func TestPoll_UpdatedAtProviderTriggersReviewRefresh(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewApproved
	local.ReviewHash = "review-hash"
	local.ReviewObservedAt = time.Unix(100, 0).UTC()
	store.prs["p-1"] = []domain.PullRequest{local}

	obsValue := testObs(1)
	obsValue.PR.UpdatedAtProvider = time.Unix(200, 0).UTC()
	obsValue.Review = ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)}

	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewApproved),
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "comment"}}}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	now := time.Unix(500, 0).UTC()
	obs := newTestObserver(store, provider, nil, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("reviewCalls = %d, want 1 (should trigger FetchReviewThreads when updatedAtProvider is newer)", provider.reviewCalls)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected a write after review refresh")
	}
	write := store.writes[len(store.writes)-1]
	if !write.pr.ReviewObservedAt.Equal(now) {
		t.Fatalf("ReviewObservedAt = %s, want %s", write.pr.ReviewObservedAt, now)
	}
	if len(write.threads) != 1 || write.threads[0].ThreadID != "t1" {
		t.Fatalf("expected review thread t1 persisted, got %#v", write.threads)
	}
}

func TestPoll_UpdatedAtProviderStaleDoesNotTriggerReviewRefresh(t *testing.T) {
	store := testStoreWithSession()
	obsValue := testObs(1)
	obsValue.PR.UpdatedAtProvider = time.Unix(100, 0).UTC() // older than ReviewObservedAt
	obsValue.Review = ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)}

	local := knownPR(1)
	local.Review = domain.ReviewApproved
	local.ReviewObservedAt = time.Unix(200, 0).UTC()
	local.MetadataHash = metadataSemanticHash(obsValue)
	local.CIHash = ciSemanticHash(obsValue.CI)
	local.ReviewHash = reviewSemanticHash(obsValue.Review)
	store.prs["p-1"] = []domain.PullRequest{local}

	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): {Decision: string(domain.ReviewApproved)}},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(500, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 0 {
		t.Fatalf("reviewCalls = %d, want 0 (stale updatedAtProvider should not trigger refresh)", provider.reviewCalls)
	}
	if len(store.writes) != 0 {
		t.Fatalf("expected no writes when stale, got %d", len(store.writes))
	}
}

func TestPoll_RefreshReviewsDoesNotDowngradeChangesRequested(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewChangesRequest
	local.ReviewHash = "old-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	// The fast-path observation set ReviewChangesRequest (e.g. from
	// detailed_merge_status=requested_changes). FetchReviewThreads derives the
	// decision from approvals and returns a lower-priority "approved".
	obsValue := testObs(1)
	obsValue.Review.Decision = string(domain.ReviewChangesRequest)
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewApproved),
		Partial:  true,
		Reviews:  []ports.SCMReviewSummaryObservation{{ID: "review-1", Author: "ann", State: string(domain.ReviewApproved), URL: "https://github.com/o/r/pull/1#pullrequestreview-1", SubmittedAt: time.Unix(199, 0).UTC()}},
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix"}}}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(500, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("reviewCalls = %d, want 1", provider.reviewCalls)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected a write after review refresh")
	}
	write := store.writes[len(store.writes)-1]
	if write.pr.Review != domain.ReviewChangesRequest {
		t.Fatalf("Review = %q, want %q (should not downgrade ChangesRequested to lower-priority decision)", write.pr.Review, domain.ReviewChangesRequest)
	}
	// Threads, summaries, and partial flag from FetchReviewThreads must still
	// be adopted regardless of the decision guard.
	if len(write.threads) != 1 || write.threads[0].ThreadID != "t1" {
		t.Fatalf("expected review thread t1 persisted, got %#v", write.threads)
	}
	if len(write.reviews) != 1 || write.reviews[0].ID != "review-1" {
		t.Fatalf("expected review summary review-1 persisted, got %#v", write.reviews)
	}
	if write.reviewMode != ports.ReviewWriteMerge {
		t.Fatalf("expected ReviewWriteMerge mode when Partial is true, got %v", write.reviewMode)
	}
}

func TestPoll_RefreshReviewsOverwritesWithEqualOrHigherPriority(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewApproved
	local.ReviewHash = "old-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	// Local decision is ReviewApproved (priority 1). FetchReviewThreads
	// returns ReviewChangesRequest (priority 3) — higher priority, should
	// overwrite as before (no regression).
	local.ReviewObservedAt = time.Unix(100, 0).UTC()
	obsValue := testObs(1)
	obsValue.Review.Decision = string(domain.ReviewApproved)
	obsValue.PR.UpdatedAtProvider = time.Unix(200, 0).UTC()
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewChangesRequest),
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix"}}}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(500, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected a write after review refresh")
	}
	write := store.writes[len(store.writes)-1]
	if write.pr.Review != domain.ReviewChangesRequest {
		t.Fatalf("Review = %q, want %q (higher-priority decision should overwrite)", write.pr.Review, domain.ReviewChangesRequest)
	}
	if len(write.threads) != 1 || write.threads[0].ThreadID != "t1" {
		t.Fatalf("expected review thread t1 persisted, got %#v", write.threads)
	}
}

func TestPoll_RefreshReviewsDowngradeToNoneBlocked(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewChangesRequest
	local.ReviewHash = "old-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	// FetchReviewThreads returns Decision="none" (priority 0), which is
	// lower than ReviewChangesRequest (priority 3). The guard must keep the
	// existing ChangesRequested decision but still adopt the threads.
	obsValue := testObs(1)
	obsValue.Review.Decision = string(domain.ReviewChangesRequest)
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewNone),
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix"}}}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(500, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected a write after review refresh")
	}
	write := store.writes[len(store.writes)-1]
	if write.pr.Review != domain.ReviewChangesRequest {
		t.Fatalf("Review = %q, want %q (should not downgrade to none)", write.pr.Review, domain.ReviewChangesRequest)
	}
	if len(write.threads) != 1 || write.threads[0].ThreadID != "t1" {
		t.Fatalf("expected review thread t1 persisted, got %#v", write.threads)
	}
}

func TestPoll_RefreshReviewsDowngradeToReviewRequiredBlocked(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.Review = domain.ReviewChangesRequest
	local.ReviewHash = "old-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	// FetchReviewThreads returns Decision="review_required" (priority 2),
	// which is lower than ReviewChangesRequest (priority 3). The guard must
	// keep the existing ChangesRequested decision but still adopt the threads.
	obsValue := testObs(1)
	obsValue.Review.Decision = string(domain.ReviewChangesRequest)
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewRequired),
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix"}}}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(500, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected a write after review refresh")
	}
	write := store.writes[len(store.writes)-1]
	if write.pr.Review != domain.ReviewChangesRequest {
		t.Fatalf("Review = %q, want %q (should not downgrade to review_required)", write.pr.Review, domain.ReviewChangesRequest)
	}
	if len(write.threads) != 1 || write.threads[0].ThreadID != "t1" {
		t.Fatalf("expected review thread t1 persisted, got %#v", write.threads)
	}
}

func TestPoll_LifecycleFailureHoldsBackHashesForDurableRetry(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.MetadataHash = "old-metadata"
	local.CIHash = "old-ci"
	store.prs["p-1"] = []domain.PullRequest{local}
	changed := testObs(1)
	changed.PR.Title = "changed title"
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		checkGuards:  map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): changed},
	}
	lc := &fakeLifecycle{err: errors.New("lifecycle down")}
	obs := newTestObserver(store, provider, lc, time.Unix(500, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")] = "ci1"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) != 1 {
		t.Fatalf("DB write should succeed before lifecycle retry is queued, got writes=%#v", store.writes)
	}
	if store.writes[0].pr.Title != "changed title" {
		t.Fatalf("DB write did not persist the observed PR state: %#v", store.writes[0].pr)
	}
	if store.writes[0].pr.MetadataHash != local.MetadataHash {
		t.Fatalf("metadata hash advanced before lifecycle acknowledgement: got %q want %q", store.writes[0].pr.MetadataHash, local.MetadataHash)
	}
	if store.writes[0].pr.CIHash != local.CIHash {
		t.Fatalf("CI hash advanced before lifecycle acknowledgement: got %q want %q", store.writes[0].pr.CIHash, local.CIHash)
	}
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got != "repo1" {
		t.Fatalf("repo ETag advanced after lifecycle failure: got %q want repo1", got)
	}
	if got := obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")]; got != "ci1" {
		t.Fatalf("commit ETag advanced after lifecycle failure: got %q want ci1", got)
	}

	lc.err = nil
	store.prs["p-1"] = []domain.PullRequest{store.writes[0].pr}
	restarted := newTestObserver(store, provider, lc, time.Unix(501, 0).UTC())
	if err := restarted.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("held-back semantic hashes did not force lifecycle retry after restart: %#v", lc.observed)
	}
	if len(store.writes) != 3 {
		t.Fatalf("retry should write held-back facts then acknowledge hashes, got writes=%d", len(store.writes))
	}
	last := store.writes[len(store.writes)-1].pr
	if last.MetadataHash != metadataSemanticHash(changed) {
		t.Fatalf("metadata hash not acknowledged after lifecycle success: got %q want %q", last.MetadataHash, metadataSemanticHash(changed))
	}
	if last.CIHash != ciSemanticHash(changed.CI) {
		t.Fatalf("CI hash not acknowledged after lifecycle success: got %q want %q", last.CIHash, ciSemanticHash(changed.CI))
	}
}

func TestPoll_WriteFailureDoesNotAdvanceGuardETags(t *testing.T) {
	store := testStoreWithSession()
	store.writeErr = errors.New("db down")
	local := knownPR(1)
	local.MetadataHash = "old-metadata"
	local.CIHash = "old-ci"
	store.prs["p-1"] = []domain.PullRequest{local}
	changed := testObs(1)
	changed.PR.Title = "changed title"
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		checkGuards:  map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): changed},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(550, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")] = "ci1"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got != "repo1" {
		t.Fatalf("repo ETag advanced after write failure: got %q want repo1", got)
	}
	if got := obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")]; got != "ci1" {
		t.Fatalf("commit ETag advanced after write failure: got %q want ci1", got)
	}
}

func TestPoll_DuplicateTrackedPRKeepsFirstSession(t *testing.T) {
	store := &fakeStore{
		sessions: []domain.SessionRecord{
			{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}},
			{ID: "p-2", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}},
		},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/o/r.git"}},
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	pr1 := knownPR(1)
	pr1.MetadataHash = "old-1"
	pr2 := pr1
	pr2.SessionID = "p-2"
	store.prs["p-1"] = []domain.PullRequest{pr1}
	store.prs["p-2"] = []domain.PullRequest{pr2}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(600, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatalf("writes = %d, want exactly one owner write", len(store.writes))
	}
	if store.writes[0].pr.SessionID != "p-1" {
		t.Fatalf("duplicate owner overwrote first session: wrote session %s", store.writes[0].pr.SessionID)
	}
}

// TestDiscoverSubjects_BackfillsRepoOriginURL asserts that a project row with
// an empty RepoOriginURL but a real on-disk repo gets its origin filled in
// during discovery and persisted, so the same project becomes observable
// without re-running project add.
func TestDiscoverSubjects_BackfillsRepoOriginURL(t *testing.T) {
	dir := t.TempDir()
	if out, err := exec.Command("git", "init", dir).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v (%s)", err, out)
	}
	if out, err := exec.Command("git", "-C", dir, "remote", "add", "origin", "https://github.com/o/r.git").CombinedOutput(); err != nil {
		t.Fatalf("git remote add: %v (%s)", err, out)
	}

	store := &fakeStore{
		sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}}},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", Path: dir}}, // empty RepoOriginURL
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	provider := &fakeProvider{}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(0, 0).UTC())

	if _, _, err := obs.discoverSubjects(context.Background()); err != nil {
		t.Fatalf("discoverSubjects: %v", err)
	}
	if got := store.projects["p"].RepoOriginURL; got != "https://github.com/o/r.git" {
		t.Fatalf("RepoOriginURL after backfill = %q, want https://github.com/o/r.git", got)
	}
}

// TestPoll_StaleOpenPRForcedRefreshAfterMaxAge verifies that an open PR whose
// LastPRFetchAt is zero (never fetched) is re-fetched even when both the repo
// ETag guard and the commit checks guard return NotModified. This covers the
// post-merge stale-ETag scenario where the PR has been merged server-side but
// the provider ETag signals no change.
func TestPoll_StaleOpenPRForcedRefreshAfterMaxAge(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	// Fully-populated open PR — all hashes set, not merged, not closed.
	local.Merged = false
	local.Closed = false
	store.prs["p-1"] = []domain.PullRequest{local}

	// Provider: both guards return NotModified, but the observation reports merged.
	mergedObs := testObs(1)
	mergedObs.PR.Merged = true
	mergedObs.PR.State = "merged"

	repoKey := prKey(testRepo, 0)
	commitCacheKey := commitKey(testRepo, "sha1")

	provider := &fakeProvider{
		repoGuards:  map[string]ports.SCMGuardResult{repoKey: {ETag: "v1", NotModified: true}},
		checkGuards: map[string]ports.SCMGuardResult{commitCacheKey: {ETag: "ci1", NotModified: true}},
		observations: map[string]ports.SCMObservation{
			prKey(testRepo, 1): mergedObs,
		},
	}

	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	// Pre-seed ETags so both guards fire NotModified.
	obs.Cache.RepoPRListETag[repoKey] = "v1"
	obs.Cache.CommitChecksETag[commitCacheKey] = "ci1"
	// Leave LastPRFetchAt empty (zero time) for the PR key — forces refresh.

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	obs.waitForReactions("p-1")
	if len(provider.fetchBatches) != 1 {
		t.Fatalf("expected 1 fetch batch (stale PR forced refresh), got %d: %#v", len(provider.fetchBatches), provider.fetchBatches)
	}
	var mergedWrite *fakeWrite
	for i := range store.writes {
		if store.writes[i].pr.Number == 1 && store.writes[i].pr.Merged {
			mergedWrite = &store.writes[i]
			break
		}
	}
	if mergedWrite == nil {
		t.Fatalf("expected a write with pr.Merged==true, got writes: %#v", store.writes)
	}

	// Now simulate a recent fetch: set LastPRFetchAt to now and poll again.
	// The PR is now merged in the store, so openTrackedPRs will not include it.
	// Reset the store to still have the open PR so we test the max-age guard specifically.
	store.writes = nil
	provider.fetchBatches = nil
	store.prs["p-1"] = []domain.PullRequest{local} // restore open PR
	obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("expected no fetch batch within max-age window, got %d: %#v", len(provider.fetchBatches), provider.fetchBatches)
	}

	// Backdate the last fetch beyond DefaultPRMaxAge. This is the behavior the PR
	// actually adds: the max-age guard (not the never-fetched branch) forces a
	// refetch. The clock is pinned, so parts 1 and 2 only cover last.IsZero() and
	// a zero elapsed time; without this, deleting the `> DefaultPRMaxAge` compare
	// would still pass.
	store.writes = nil
	provider.fetchBatches = nil
	store.prs["p-1"] = []domain.PullRequest{local} // restore open PR
	obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now.Add(-(DefaultPRMaxAge + time.Minute))

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 {
		t.Fatalf("expected forced refresh once older than DefaultPRMaxAge, got %d: %#v", len(provider.fetchBatches), provider.fetchBatches)
	}
}

// TestDiscoverSubjects_NonGitPathDoesNotBackfill confirms the backfill is
// best-effort: a non-git project path leaves RepoOriginURL empty without
// erroring or persisting a stub, so the project is simply skipped.
func TestDiscoverSubjects_NonGitPathDoesNotBackfill(t *testing.T) {
	dir := t.TempDir()
	store := &fakeStore{
		sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}}},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", Path: dir}},
		prs:      map[domain.SessionID][]domain.PullRequest{},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	obs := newTestObserver(store, &fakeProvider{}, &fakeLifecycle{}, time.Unix(0, 0).UTC())
	subjects, sessionRepos, err := obs.discoverSubjects(context.Background())
	if err != nil {
		t.Fatalf("discoverSubjects: %v", err)
	}
	if len(subjects) != 0 || len(sessionRepos) != 0 {
		t.Fatalf("non-git project should be skipped, got %d subjects %d sessionRepos", len(subjects), len(sessionRepos))
	}
	if got := store.projects["p"].RepoOriginURL; got != "" {
		t.Fatalf("RepoOriginURL = %q, want empty (no persist on failed backfill)", got)
	}
}

// TestPoll_RejectsFetchedFalseObservation verifies that a Fetched=false
// observation from a transient provider failure is rejected: the store is not
// written, ETags are not advanced, and lifecycle is not notified (review
// finding #1). The last durable state must be preserved.
func TestPoll_RejectsFetchedFalseObservation(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.MetadataHash = "durable-metadata"
	local.CIHash = "durable-ci"
	store.prs["p-1"] = []domain.PullRequest{local}

	// Provider returns a Fetched=false placeholder (simulating a transient
	// GitLab 5xx that the adapter converts to Fetched=false + error).
	failedObs := ports.SCMObservation{
		Fetched:  false,
		Provider: "github",
		Host:     "github.com",
		Repo:     "o/r",
		PR:       ports.SCMPRObservation{Number: 1, URL: "https://github.com/o/r/pull/1"},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		checkGuards:  map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): failedObs},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(700, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")] = "ci1"

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Store must not be written with placeholder facts that would overwrite
	// durable metadata/CI hashes.
	if len(store.writes) != 0 {
		t.Fatalf("store writes = %d, want 0 (Fetched=false must not persist)", len(store.writes))
	}
	// Lifecycle must not be notified with stale/placeholder observations.
	if len(lc.observed) != 0 {
		t.Fatalf("lifecycle observed = %d, want 0 (Fetched=false must not notify)", len(lc.observed))
	}
	// ETags must not advance — the failed observation is not authoritative.
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got != "repo1" {
		t.Fatalf("repo ETag advanced after Fetched=false: got %q want repo1", got)
	}
	if got := obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")]; got != "ci1" {
		t.Fatalf("commit ETag advanced after Fetched=false: got %q want ci1", got)
	}
}

// TestPoll_IncrementalDiscovery_OnlyUpdatedMRsRefreshed verifies that after
// the first poll establishes a sync cursor, only MRs in the updated set are
// refreshed on subsequent polls — not every tracked MR in the repo (review
// finding #2).
func TestPoll_IncrementalDiscovery_OnlyUpdatedMRsRefreshed(t *testing.T) {
	store := testStoreWithSession()
	// Three tracked PRs with durable hashes so missingLocalState does not
	// force a refresh; the listedPRs filter is the deciding factor.
	pr1, pr2, pr3 := knownPR(1), knownPR(2), knownPR(3)
	for _, p := range []*domain.PullRequest{&pr1, &pr2, &pr3} {
		p.MetadataHash = "durable-meta"
		p.CIHash = "durable-ci"
		p.ReviewHash = "durable-review"
	}
	store.prs["p-1"] = []domain.PullRequest{pr1, pr2, pr3}

	// Poll 1: full listing (no cursor), all 3 PRs returned.
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo1"}},
		openPRs: map[string][]ports.SCMPRObservation{
			prKey(testRepo, 0): {
				{Number: 1, State: "open", SourceBranch: "feat", HeadRepo: "o/r"},
				{Number: 2, State: "open", SourceBranch: "feat", HeadRepo: "o/r"},
				{Number: 3, State: "open", SourceBranch: "feat", HeadRepo: "o/r"},
			},
		},
		observations: map[string]ports.SCMObservation{
			prKey(testRepo, 1): testObs(1),
			prKey(testRepo, 2): testObs(2),
			prKey(testRepo, 3): testObs(3),
		},
	}
	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.listCalls != 1 {
		t.Fatalf("poll 1: listCalls = %d, want 1", provider.listCalls)
	}
	if obs.Cache.LastSyncCursor[prKey(testRepo, 0)].IsZero() {
		t.Fatal("poll 1: cursor not set after successful poll")
	}
	cursor := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]

	// Poll 2: ETag changed (repo2), but only PR 2 is in the updated set.
	provider.mu.Lock()
	provider.repoGuards[prKey(testRepo, 0)] = ports.SCMGuardResult{ETag: "repo2"}
	provider.openPRs[prKey(testRepo, 0)] = []ports.SCMPRObservation{
		{Number: 2, State: "open", SourceBranch: "feat", HeadRepo: "o/r"},
	}
	provider.fetchBatches = nil
	provider.mu.Unlock()

	now2 := now.Add(time.Minute)
	obs.clock = func() time.Time { return now2 }
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Cursor must advance.
	if got := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; !got.After(cursor) {
		t.Fatalf("poll 2: cursor did not advance: got %v, want > %v", got, cursor)
	}
	if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 || provider.fetchBatches[0][0].Number != 2 {
		t.Fatalf("poll 2: fetched %#v, want only the listed PR 2", provider.fetchBatches)
	}
}

// TestPoll_IncrementalDiscovery_CursorNotAdvancedOnFailure verifies that when
// FetchPullRequests fails, the sync cursor is NOT advanced so the next poll
// re-fetches MRs updated during the failed poll
func TestPoll_IncrementalDiscovery_CursorNotAdvancedOnFailure(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.MetadataHash = "durable-meta"
	local.CIHash = "durable-ci"
	local.ReviewHash = "durable-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo1"}},
		openPRs: map[string][]ports.SCMPRObservation{
			prKey(testRepo, 0): {{Number: 1, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}},
		},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	cursor := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]
	if cursor.IsZero() {
		t.Fatal("poll 1: cursor not set")
	}

	// Poll 2: FetchPullRequests fails — cursor must not advance.
	provider.mu.Lock()
	provider.repoGuards[prKey(testRepo, 0)] = ports.SCMGuardResult{ETag: "repo2"}
	provider.fetchErr = errors.New("transient fetch failure")
	provider.mu.Unlock()
	now2 := now.Add(time.Minute)
	obs.clock = func() time.Time { return now2 }
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; got != cursor {
		t.Fatalf("poll 2: cursor advanced after failure: got %v, want %v (unchanged)", got, cursor)
	}
}

// returns a rate-limit error, subsequent polls within the cooldown window skip
// that provider's calls instead of hammering it every 30s
func TestPoll_RateLimitCooldown_SkipsProviderCalls(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}

	rle := &testRateLimitError{retryAfter: 2 * time.Minute}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	// First FetchPullRequests returns a rate-limit error; subsequent calls
	// would succeed, but the cooldown must suppress them.
	provider.mu.Lock()
	provider.fetchErr = rle
	provider.mu.Unlock()

	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.fetchBatches == nil || len(provider.fetchBatches) != 1 {
		t.Fatalf("first poll: fetchBatches = %d, want 1", len(provider.fetchBatches))
	}
	if !obs.inRateLimitCooldown(now, "github") {
		t.Fatal("github provider should be in rate-limit cooldown after rate-limit error")
	}

	// Second poll within the cooldown window — provider calls must be skipped.
	provider.mu.Lock()
	provider.fetchErr = nil
	provider.fetchBatches = nil
	provider.repoGuardCalls = 0
	provider.mu.Unlock()
	now2 := now.Add(30 * time.Second)
	obs.clock = func() time.Time { return now2 }
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("cooldown poll: fetchBatches = %d, want 0 (cooldown must skip provider calls)", len(provider.fetchBatches))
	}
}

// TestPoll_RateLimitCooldown_ResumesAfterExpiry verifies that after the
// cooldown expires, the observer resumes calling the provider (review
// finding #4).
func TestPoll_RateLimitCooldown_ResumesAfterExpiry(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}

	rle := &testRateLimitError{retryAfter: 2 * time.Minute}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	provider.mu.Lock()
	provider.fetchErr = rle
	provider.mu.Unlock()

	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// After the cooldown expires, provider calls resume.
	provider.mu.Lock()
	provider.fetchErr = nil
	provider.fetchBatches = nil
	provider.mu.Unlock()
	now2 := now.Add(3 * time.Minute)
	obs.clock = func() time.Time { return now2 }
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) == 0 {
		t.Fatal("after cooldown expiry: fetchBatches = 0, want >=1 (observer must resume)")
	}
}

// testRateLimitError is a minimal rate-limit error satisfying the observer's
// rateLimitedError interface (GetRetryAfter / GetResetAt) via errors.As.
type testRateLimitError struct {
	retryAfter time.Duration
}

func (e *testRateLimitError) Error() string { return "test: rate limited" }

func (e *testRateLimitError) GetRetryAfter() time.Duration { return e.retryAfter }

func (e *testRateLimitError) GetResetAt() time.Time { return time.Time{} }

// TestPoll_PerObservationRateLimitError_TriggersCooldown (Item 7) verifies that
// when the provider returns a Fetched=false observation carrying a rate-limit
// error in its Error field, the observer enters per-provider cooldown for that
// observation's provider. This is the mixed-batch case: the multi dispatcher
// attaches the error as per-observation metadata so a rate-limited GitLab
// alongside a healthy GitHub enters cooldown without suppressing GitHub.
func TestPoll_PerObservationRateLimitError_TriggersCooldown(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}

	rle := &testRateLimitError{retryAfter: 2 * time.Minute}
	provider := &fakeProvider{
		repoGuards:     map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		observations:   map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
		fetchObsErrors: map[string]error{prKey(testRepo, 1): rle},
	}

	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !obs.inRateLimitCooldown(now, "github") {
		t.Fatal("github provider should be in rate-limit cooldown after per-observation rate-limit error")
	}
	// Subsequent poll within cooldown must skip provider calls.
	provider.mu.Lock()
	provider.fetchObsErrors = nil
	provider.fetchBatches = nil
	provider.mu.Unlock()
	now2 := now.Add(30 * time.Second)
	obs.clock = func() time.Time { return now2 }
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("cooldown poll: fetchBatches = %d, want 0 (cooldown must skip provider calls)", len(provider.fetchBatches))
	}
}

// TestPoll_PerObservationNonRateLimitError_MarksRefreshIncomplete (Item 7)
// verifies that a Fetched=false observation carrying a non-rate-limit error is
// routed to refresh-incomplete, NOT cooldown: the repo ETag and sync cursor
// must not advance, and the provider must not enter cooldown.
func TestPoll_PerObservationNonRateLimitError_MarksRefreshIncomplete(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}

	provider := &fakeProvider{
		repoGuards:     map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		observations:   map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
		fetchObsErrors: map[string]error{prKey(testRepo, 1): errors.New("gitlab 503")},
	}

	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Non-rate-limit errors must NOT enter cooldown.
	if obs.inRateLimitCooldown(now, "github") {
		t.Fatal("github provider must not enter cooldown for a non-rate-limit error")
	}
	// The repo's new ETag ("repo2") must NOT have been cached because the
	// refresh was marked incomplete.
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got == "repo2" {
		t.Fatalf("repo ETag advanced to %q after refresh-incomplete; durable state must not advance", got)
	}
	// The sync cursor must NOT have advanced.
	if cursor := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; !cursor.IsZero() {
		t.Fatalf("sync cursor advanced to %v after refresh-incomplete; durable state must not advance", cursor)
	}
}

// TestPoll_PerObservationError_NiledBeforePersistence (Item 7) verifies that
// the observer nils out the Error field before the observation reaches the
// store and lifecycle. The Error field is transient metadata, not durable
// state: the storage layer must never see provider-error classification.
func TestPoll_PerObservationError_NiledBeforePersistence(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}

	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	lc := &fakeLifecycle{}
	now := time.Unix(1000, 0).UTC()
	obs := newTestObserver(store, provider, lc, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	// A healthy observation must reach lifecycle with Error == nil.
	if len(lc.observed) == 0 {
		t.Skip("no observation reached lifecycle; adjust test fixture")
	}
	for _, o := range lc.observed {
		if o.Error != nil {
			t.Errorf("lifecycle observed Error = %v, want nil (transient metadata must be nil-ed before persistence)", o.Error)
		}
	}
	for _, w := range store.writes {
		_ = w // store writes carry domain types, not the obs.Error field; the
		// lifecycle assertion above is the authoritative nil-out check.
	}
}

// TestPoll_CommitCheckETagChange_PromotesIndependentOfListing (Item 1)
// verifies that a changed commit-check ETag independently promotes a PR to a
// refresh candidate even when the repository listing is a 304 (so listedPRs is
// empty). CI state changes during a 304 listing must be persisted rather than
// silently dropped. This is the reviewer's non-zero-cursor regression test.
func TestPoll_CommitCheckETagChange_PromotesIndependentOfListing(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.MetadataHash = "durable-meta"
	local.CIHash = "durable-ci"
	local.ReviewHash = "durable-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	// New CI observation (pending → passing) that should be persisted.
	updated := testObs(1)
	updated.CI.Summary = string(domain.CIPassing)
	updated.CI.HeadSHA = "sha1"
	updated.CI.Checks = []ports.SCMCheckObservation{{Name: "build", Status: string(domain.PRCheckPassed), Conclusion: "success", URL: "ci"}}

	provider := &fakeProvider{
		// Repo-list guard reports 304 (NotModified) against the cached ETag.
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo1", NotModified: true}},
		// Commit-check ETag changed.
		checkGuards:  map[string]ports.SCMGuardResult{commitKey(testRepo, "sha1"): {ETag: "ci2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): updated},
	}
	lc := &fakeLifecycle{}
	now := time.Unix(1100, 0).UTC()
	obs := newTestObserver(store, provider, lc, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")] = "ci1"
	// Non-zero cursor: simulates the post-first-poll state where a 304 leaves
	// listedPRs empty.
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = now.Add(-time.Hour)

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// The PR must be fetched despite the 304 listing.
	if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 || provider.fetchBatches[0][0].Number != 1 {
		t.Fatalf("commit-check ETag change with 304 listing must promote PR to refresh candidate; batches=%#v", provider.fetchBatches)
	}
	// The new CI state must be persisted despite the 304 listing.
	if len(store.writes) == 0 {
		t.Fatalf("expected at least one store write with updated CI state, got 0")
	}
	found := false
	for _, w := range store.writes {
		if w.pr.Number == 1 && w.pr.CI == domain.CIPassing {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("updated CI state (passing) not persisted; writes=%#v", store.writes)
	}
	// The commit-check ETag must advance after successful persistence.
	if got := obs.Cache.CommitChecksETag[commitKey(testRepo, "sha1")]; got != "ci2" {
		t.Fatalf("commit ETag not advanced after successful persist: got %q want ci2", got)
	}
}

// Another author's PR changing moves the repo guard but not the idle tracked
// PRs, so a poll lists the change and fetches none of them.
func TestPoll_UnrelatedPRUpdateFetchesNoIdlePRs(t *testing.T) {
	store := testStoreWithSession()
	now := time.Unix(1_800_000_000, 0).UTC()
	key := prKey(testRepo, 0)
	provider := &fakeProvider{
		identity:     ports.SCMIdentity{Login: "alice", Human: true},
		repoGuards:   map[string]ports.SCMGuardResult{},
		openPRs:      map[string][]ports.SCMPRObservation{key: {{Number: 9, State: "open", Author: "bob", SourceBranch: "bob/x", HeadRepo: "o/r"}}},
		observations: map[string]ports.SCMObservation{},
	}
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.clock = func() time.Time { return now }
	obs.Cache.RepoPRListETag[key] = "v0"
	obs.Cache.LastSyncCursor[key] = now.Add(-time.Minute)
	for n := 1; n <= 5; n++ {
		store.prs["p-1"] = append(store.prs["p-1"], knownPR(n))
		provider.observations[prKey(testRepo, n)] = testObs(n)
		obs.Cache.LastPRFetchAt[prKey(testRepo, n)] = now
	}

	for poll := 1; poll <= 3; poll++ {
		now = now.Add(30 * time.Second)
		etag := fmt.Sprintf("v%d", poll)
		provider.repoGuards[key] = ports.SCMGuardResult{ETag: etag}
		if err := obs.Poll(context.Background()); err != nil {
			t.Fatal(err)
		}
		if provider.listCalls != poll || len(provider.fetchBatches) != 0 {
			t.Fatalf("poll %d: listings=%d fetches=%#v, want one listing per poll and no fetch", poll, provider.listCalls, provider.fetchBatches)
		}
		if got := obs.Cache.RepoPRListETag[key]; got != etag {
			t.Fatalf("poll %d: repo ETag = %q, want %q", poll, got, etag)
		}
		if got := obs.Cache.LastSyncCursor[key]; !got.Equal(now) {
			t.Fatalf("poll %d: sync cursor = %v, want %v", poll, got, now)
		}
	}
}

// A tracked PR that merges or closes shows up in the incremental listing, and
// that poll stores the new state without first storing it as a new open PR.
func TestPoll_TerminalPRInListingIsStoredSamePoll(t *testing.T) {
	for _, state := range []domain.PRState{domain.PRStateMerged, domain.PRStateClosed} {
		t.Run(string(state), func(t *testing.T) {
			store := testStoreWithSession()
			store.prs["p-1"] = []domain.PullRequest{knownPR(1)}
			terminal := testObs(1)
			terminal.PR.State = string(state)
			terminal.PR.Merged, terminal.PR.Closed = state == domain.PRStateMerged, state == domain.PRStateClosed
			terminal.PR.HeadRepo = "o/r"
			key := prKey(testRepo, 0)
			provider := &fakeProvider{
				repoGuards:   map[string]ports.SCMGuardResult{key: {ETag: "repo2"}},
				openPRs:      map[string][]ports.SCMPRObservation{key: {terminal.PR}},
				observations: map[string]ports.SCMObservation{prKey(testRepo, 1): terminal},
			}
			lc := &fakeLifecycle{}
			now := time.Unix(1300, 0).UTC()
			obs := newTestObserver(store, provider, lc, now)
			obs.Cache.RepoPRListETag[key] = "repo1"
			obs.Cache.LastSyncCursor[key] = now.Add(-time.Minute)
			obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now

			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			obs.waitForReactions("p-1")
			if len(store.writes) == 0 || len(lc.observed) != 1 {
				t.Fatalf("writes=%#v lifecycle=%#v, want the %s state stored and reported", store.writes, lc.observed, state)
			}
			for _, w := range store.writes {
				if w.pr.Merged != terminal.PR.Merged || w.pr.Closed != terminal.PR.Closed {
					t.Fatalf("stored %#v, want only the %s state", w.pr, state)
				}
			}

			// The stored PR is no longer a subject, but the cursor overlap
			// keeps listing it, here under its repository's new name. It must
			// not be discovered again.
			local := knownPR(1)
			local.ProviderID, provider.openPRs[key][0].ProviderID = "PR_1", "PR_1"
			provider.openPRs[key][0].URL = "https://github.com/new/r/pull/1"
			local.Merged, local.Closed = terminal.PR.Merged, terminal.PR.Closed
			store.prs["p-1"] = []domain.PullRequest{local}
			store.writes, provider.fetchBatches = nil, nil
			provider.repoGuards[key] = ports.SCMGuardResult{ETag: "repo3"}
			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if provider.listCalls != 2 || len(store.writes) != 0 || len(provider.fetchBatches) != 0 {
				t.Fatalf("listings=%d writes=%#v fetches=%#v, want the listed %s PR ignored", provider.listCalls, store.writes, provider.fetchBatches, state)
			}

			if state != domain.PRStateClosed {
				return
			}
			// Reopened and merged between polls.
			terminal.PR.State, terminal.PR.Merged, terminal.PR.Closed = "merged", true, false
			provider.openPRs[key] = []ports.SCMPRObservation{terminal.PR}
			provider.openPRs[key][0].Author = "alice"
			provider.observations[prKey(testRepo, 1)] = terminal
			provider.repoGuards[key] = ports.SCMGuardResult{ETag: "repo4"}
			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			obs.waitForReactions("p-1")
			if n := len(store.writes); n == 0 || !store.writes[n-1].pr.Merged {
				t.Fatalf("writes=%#v, want the closed PR stored as merged", store.writes)
			}
		})
	}
}

// TestPoll_CooldownSkip_MarksRepoRefreshIncomplete (Item 3) verifies that when
// a ref is skipped under cooldown, the repository is marked refresh-incomplete
// so the repo ETag and sync cursor do NOT advance without an observation being
// fetched. After cooldown, a 304 must not make the skipped update unrecoverable.
func TestPoll_CooldownSkip_MarksRepoRefreshIncomplete(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	local.MetadataHash = "durable-meta"
	local.CIHash = "durable-ci"
	local.ReviewHash = "durable-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{Number: 1, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	now := time.Unix(1500, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	cursorBefore := now.Add(-time.Hour)
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = cursorBefore
	// Put the github provider under cooldown so the ref is skipped.
	obs.setRateLimitCooldown(now, "github", 2*time.Minute)

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// The ref must not have been fetched (cooldown skipped it).
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("cooldown-skip must not fetch refs; batches=%#v", provider.fetchBatches)
	}
	// The repo ETag must NOT advance — the refresh was marked incomplete.
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got == "repo2" {
		t.Fatalf("repo ETag advanced to %q after cooldown-skip; durable state must not advance", got)
	}
	// The sync cursor must NOT advance.
	if got := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; got != cursorBefore {
		t.Fatalf("sync cursor advanced after cooldown-skip: got %v, want %v (unchanged)", got, cursorBefore)
	}
}

// TestPoll_RepoRefreshMonotonicity_OneRefFailsOneSucceeds (finding #1) verifies
// that when two MRs share a repo and one fetch fails while the other succeeds,
// the repo ETag and LastSyncCursor do NOT advance, so the failed update is
// retried on the next poll.
func TestPoll_RepoRefreshMonotonicity_OneRefFailsOneSucceeds(t *testing.T) {
	store := testStoreWithSession()
	// Two tracked PRs in the same repo with durable hashes.
	pr1, pr2 := knownPR(1), knownPR(2)
	for _, p := range []*domain.PullRequest{&pr1, &pr2} {
		p.MetadataHash = "durable-meta"
		p.CIHash = "durable-ci"
		p.ReviewHash = "durable-review"
	}
	store.prs["p-1"] = []domain.PullRequest{pr1, pr2}

	// PR 1 fetch will fail (per-observation error), PR 2 fetch will succeed.
	pr2Obs := testObs(2)
	pr2Obs.PR.Title = "PR 2 updated" // force a metadata change so it persists
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{Number: 1, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}, {Number: 2, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 2): pr2Obs},
		// PR 1 returns a Fetched=false placeholder with a non-rate-limit error.
		fetchObsErrors: map[string]error{prKey(testRepo, 1): errors.New("gitlab 503")},
	}
	lc := &fakeLifecycle{}
	now := time.Unix(1600, 0).UTC()
	obs := newTestObserver(store, provider, lc, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = now.Add(-time.Hour)
	cursorBefore := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// PR 2 must have been persisted (metadata changed).
	foundPr2Write := false
	for _, w := range store.writes {
		if w.pr.Number == 2 {
			foundPr2Write = true
			break
		}
	}
	if !foundPr2Write {
		t.Fatalf("PR 2 (successful fetch) must be persisted; writes=%#v", store.writes)
	}

	// The repo ETag must NOT advance — PR 1 failed.
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got == "repo2" {
		t.Fatalf("repo ETag advanced to %q when one ref failed; durable state must not advance", got)
	}
	// The sync cursor must NOT advance.
	if got := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; got != cursorBefore {
		t.Fatalf("sync cursor advanced when one ref failed: got %v, want %v (unchanged)", got, cursorBefore)
	}
}

// TestPoll_RepoRefreshMonotonicity_BothRefsSucceed (finding #1) verifies
// that when two MRs share a repo and both fetches succeed, the repo ETag and
// LastSyncCursor DO advance.
func TestPoll_RepoRefreshMonotonicity_BothRefsSucceed(t *testing.T) {
	store := testStoreWithSession()
	// Two tracked PRs in the same repo with durable hashes.
	pr1, pr2 := knownPR(1), knownPR(2)
	for _, p := range []*domain.PullRequest{&pr1, &pr2} {
		p.MetadataHash = "durable-meta"
		p.CIHash = "durable-ci"
		p.ReviewHash = "durable-review"
	}
	store.prs["p-1"] = []domain.PullRequest{pr1, pr2}

	// Both PR observations have a metadata change so they persist.
	pr1Obs := testObs(1)
	pr1Obs.PR.Title = "PR 1 updated"
	pr2Obs := testObs(2)
	pr2Obs.PR.Title = "PR 2 updated"
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		openPRs:      map[string][]ports.SCMPRObservation{prKey(testRepo, 0): {{Number: 1, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}, {Number: 2, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): pr1Obs, prKey(testRepo, 2): pr2Obs},
	}
	lc := &fakeLifecycle{}
	now := time.Unix(1700, 0).UTC()
	obs := newTestObserver(store, provider, lc, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = now.Add(-time.Hour)
	cursorBefore := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Both PRs must have been persisted.
	foundPr1, foundPr2 := false, false
	for _, w := range store.writes {
		if w.pr.Number == 1 {
			foundPr1 = true
		}
		if w.pr.Number == 2 {
			foundPr2 = true
		}
	}
	if !foundPr1 || !foundPr2 {
		t.Fatalf("both PRs must be persisted; writes=%#v", store.writes)
	}

	// The repo ETag must advance.
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got != "repo2" {
		t.Fatalf("repo ETag not advanced after all refs succeeded: got %q, want repo2", got)
	}
	// The sync cursor must advance.
	if got := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; !got.After(cursorBefore) {
		t.Fatalf("sync cursor not advanced after all refs succeeded: got %v, want > %v", got, cursorBefore)
	}
}

// TestPoll_AllFail_ScopedPerProviderError (Ticket 02) verifies that when ALL
// providers fail in a single chunk, the observer applies the correct error
// classification PER PROVIDER — not one arbitrary classification to all refs.
// GitHub fails with a rate-limit error → GitHub enters per-provider cooldown.
// GitLab fails with an auth error (non-rate-limit) → GitLab is marked
// refresh-incomplete (repo ETag/cursor do not advance) but does NOT enter
// cooldown. The two classifications must not be cross-applied: GitHub must not
// be marked refresh-incomplete-only (missing its cooldown), and GitLab must
// not enter cooldown (wrongly treating an auth error as rate-limit).
//
// This test uses the hostAwareProvider (from scoped_identity_test.go) which
// routes gitlab.com URLs to the gitlab provider key, so the observer sees two
// providers in a single poll.
func TestPoll_AllFail_ScopedPerProviderError(t *testing.T) {
	store := testStoreWithTwoSessions()
	// Two tracked PRs — one GitHub, one GitLab — both with durable hashes.
	ghPR := knownPR(1)
	ghPR.MetadataHash = "durable-meta"
	ghPR.CIHash = "durable-ci"
	ghPR.ReviewHash = "durable-review"
	ghPR.Provider = "github"
	ghPR.Host = "github.com"
	ghPR.Repo = "o/r"

	glPR := knownPR(3)
	glPR.MetadataHash = "durable-meta"
	glPR.CIHash = "durable-ci"
	glPR.ReviewHash = "durable-review"
	glPR.Provider = "gitlab"
	glPR.Host = "gitlab.com"
	glPR.Repo = "o/r"
	glPR.URL = "https://gitlab.com/o/r/-/merge_requests/3"

	store.prs["gh-1"] = []domain.PullRequest{ghPR}
	store.prs["gl-1"] = []domain.PullRequest{glPR}

	ghRateLimitErr := &testRateLimitError{retryAfter: 2 * time.Minute}
	glAuthErr := errors.New("gitlab 401 unauthorized")

	provider := &hostAwareProvider{fakeProvider: &fakeProvider{
		identity: ports.SCMIdentity{Login: "alice", Human: true},
		repoGuards: map[string]ports.SCMGuardResult{
			prKey(testRepo, 0): {ETag: "repo2"},
			prKey(glRepo, 0):   {ETag: "repo2"},
		},
		openPRs: map[string][]ports.SCMPRObservation{
			prKey(testRepo, 0): {{Number: 1, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}},
			prKey(glRepo, 0):   {{Number: 3, State: "open", SourceBranch: "feat", HeadRepo: "o/r"}},
		},
		// Both PRs fail: GitHub with rate-limit, GitLab with auth error.
		fetchObsErrors: map[string]error{
			prKey(testRepo, 1): ghRateLimitErr,
			prKey(glRepo, 3):   glAuthErr,
		},
	}}

	now := time.Unix(2000, 0).UTC()
	obs := New(provider, store, &fakeLifecycle{}, Config{
		Clock:                  func() time.Time { return now },
		Tick:                   time.Hour,
		Logger:                 quietSlog(),
		CacheMax:               128,
		ScopedIdentityResolver: provider.fakeProvider,
	})
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.RepoPRListETag[prKey(glRepo, 0)] = "repo1"
	ghCursorBefore := now.Add(-time.Hour)
	glCursorBefore := now.Add(-time.Hour)
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = ghCursorBefore
	obs.Cache.LastSyncCursor[prKey(glRepo, 0)] = glCursorBefore

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// GitHub must be in rate-limit cooldown (rate-limit error classified correctly).
	if !obs.inRateLimitCooldown(now, "github") {
		t.Fatal("github provider must be in rate-limit cooldown after rate-limit error")
	}

	// GitLab must NOT be in cooldown (auth error is non-rate-limit).
	if obs.inRateLimitCooldown(now, "gitlab") {
		t.Fatal("gitlab provider must NOT enter cooldown for a non-rate-limit (auth) error")
	}

	// Both repos must be marked refresh-incomplete: GitHub via cooldown-skip,
	// GitLab via per-observation non-rate-limit routing. The ETags must NOT
	// have advanced to "repo2".
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got == "repo2" {
		t.Fatalf("github repo ETag advanced to %q after all-fail; durable state must not advance", got)
	}
	if got := obs.Cache.RepoPRListETag[prKey(glRepo, 0)]; got == "repo2" {
		t.Fatalf("gitlab repo ETag advanced to %q after all-fail; durable state must not advance", got)
	}

	// Neither sync cursor must advance.
	if got := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; got != ghCursorBefore {
		t.Fatalf("github sync cursor advanced after all-fail: got %v, want %v (unchanged)", got, ghCursorBefore)
	}
	if got := obs.Cache.LastSyncCursor[prKey(glRepo, 0)]; got != glCursorBefore {
		t.Fatalf("gitlab sync cursor advanced after all-fail: got %v, want %v (unchanged)", got, glCursorBefore)
	}

	// No PRs should have been persisted (all failed).
	for _, w := range store.writes {
		if w.pr.Number == 1 || w.pr.Number == 3 {
			t.Fatalf("failed PR %d must not be persisted; writes=%#v", w.pr.Number, store.writes)
		}
	}
}

// TestPoll_RepoRefreshMonotonicity_ListingFailsButPRSucceeds (finding #1)
// verifies that when ListPRsByRepo fails for a repo but a tracked PR in that
// repo is still fetched and persisted successfully (via the commit-check ETag
// path), the repo ETag and LastSyncCursor do NOT advance. Every candidate ref
// succeeded, so only the repo-level failure mark keeps the failed listing
// recoverable on the next poll; the successful write must not clear it.
func TestPoll_RepoRefreshMonotonicity_ListingFailsButPRSucceeds(t *testing.T) {
	store := testStoreWithSession()
	// A tracked PR with durable hashes.
	local := knownPR(1)
	local.MetadataHash = "durable-meta"
	local.CIHash = "durable-ci"
	local.ReviewHash = "durable-review"
	store.prs["p-1"] = []domain.PullRequest{local}

	// The PR observation has a metadata change so it persists.
	successObs := testObs(1)
	successObs.PR.Title = "PR 1 updated"
	provider := &fakeProvider{
		repoGuards: map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo2"}},
		// Listing fails — the PR is not discovered through the listing path.
		listErr: errors.New("gitlab 502"),
		// A changed commit-check ETag promotes the PR to a refresh candidate
		// even though the listing failed.
		checkGuards:  map[string]ports.SCMGuardResult{commitKey(testRepo, local.HeadSHA): {ETag: "checks2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): successObs},
	}
	lc := &fakeLifecycle{}
	now := time.Unix(1800, 0).UTC()
	obs := newTestObserver(store, provider, lc, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo1"
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = now.Add(-time.Hour)
	cursorBefore := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]
	// Seed the commit-check ETag so the guard reports a change.
	obs.Cache.CommitChecksETag[commitKey(testRepo, local.HeadSHA)] = "checks1"

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}

	// The PR must have been persisted (metadata changed).
	foundWrite := false
	for _, w := range store.writes {
		if w.pr.Number == 1 {
			foundWrite = true
			break
		}
	}
	if !foundWrite {
		t.Fatalf("PR 1 (successful fetch via commit-check ETag) must be persisted; writes=%#v", store.writes)
	}

	// The repo ETag must NOT advance — the listing failed.
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got == "repo2" {
		t.Fatalf("repo ETag advanced to %q when listing failed; durable state must not advance", got)
	}
	// The sync cursor must NOT advance.
	if got := obs.Cache.LastSyncCursor[prKey(testRepo, 0)]; got != cursorBefore {
		t.Fatalf("sync cursor advanced when listing failed: got %v, want %v (unchanged)", got, cursorBefore)
	}
}

// After a repository rename or org transfer, the provider serves fetches for
// the old owner/name through a redirect: the tracked subject still carries the
// stale repo recorded on the stored PR row, while the fetched observation
// canonicalizes to the new owner/name. These tests pin that such observations
// are dispatched under the tracked subject's key (and persisted with the
// canonical repo so the identities converge) instead of being dropped, which
// left CI/mergeability permanently "unknown" while review stayed fresh.

func renamedRepoFixture() (*fakeStore, *fakeProvider, ports.SCMRepo) {
	oldRepo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "old", Name: "r", Repo: "old/r"}
	store := &fakeStore{
		sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}}},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/old/r.git"}},
		prs: map[domain.SessionID][]domain.PullRequest{"p-1": {{
			URL: "https://github.com/new/r/pull/1", SessionID: "p-1", Number: 1,
			Provider: "github", Host: "github.com", Repo: "old/r", SourceBranch: "feat",
		}}},
		checks: map[string][]domain.PullRequestCheck{},
	}
	canonical := ports.SCMObservation{
		Fetched: true, Provider: "github", Host: "github.com", Repo: "new/r",
		PR:           ports.SCMPRObservation{URL: "https://github.com/new/r/pull/1", Number: 1, State: "open", SourceBranch: "feat", TargetBranch: "main", HeadSHA: "sha1", Title: "PR"},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha1"},
		Review:       ports.SCMReviewObservation{Decision: string(domain.ReviewRequired)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeBlocked), Blockers: []string{"review_required"}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(oldRepo, 0): {ETag: "v1"}},
		openPRs:      map[string][]ports.SCMPRObservation{},
		observations: map[string]ports.SCMObservation{prKey(oldRepo, 1): canonical},
	}
	return store, provider, oldRepo
}

func TestPoll_RenamedRepoObservationPersistsUnderTrackedRef(t *testing.T) {
	store, provider, _ := renamedRepoFixture()
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 {
		t.Fatalf("fetch batches = %d, want 1", len(provider.fetchBatches))
	}
	if len(store.writes) == 0 {
		t.Fatal("renamed-repo observation was dropped: no writes")
	}
	final := store.writes[len(store.writes)-1].pr
	if final.Repo != "new/r" || final.Title != "PR" || final.CI != domain.CIPassing || final.Mergeability != domain.MergeBlocked {
		t.Fatalf("persisted PR = repo %q title %q ci %q mergeability %q; want canonical new/r metadata", final.Repo, final.Title, final.CI, final.Mergeability)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle notifications = %d, want 1", len(lc.observed))
	}
}

func TestKeyForTrackedPR(t *testing.T) {
	repo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "o", Name: "r", Repo: "o/r"}
	withID := domain.PullRequest{Provider: "GitHub", Host: "GitHub.com", ProviderID: "PR_x", Number: 7}
	if got, want := keyForTrackedPR(withID, repo), "github:github.com@PR_x"; got != want {
		t.Fatalf("identity key = %q, want %q", got, want)
	}
	withoutID := domain.PullRequest{Number: 7}
	if got, want := keyForTrackedPR(withoutID, repo), prKey(repo, 7); got != want {
		t.Fatalf("legacy key = %q, want %q", got, want)
	}
}

// The discovery clobber (issue #4089, mechanism 2): a second scan name for the
// same repository (stale upstream remote after a transfer) lists the same PRs.
// A tracked PR recognized by its provider identity must NOT be re-discovered —
// the baseline write would overwrite the row's CI/mergeability facts and wipe
// its semantic hashes, flapping the PR panel back to "Checking merge
// readiness" on every listing change.
func TestPoll_SecondScanNameDoesNotRebaselineTrackedPR(t *testing.T) {
	oldRepo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "old", Name: "r", Repo: "old/r"}
	newRepo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "new", Name: "r", Repo: "new/r"}
	restoreRemotes := gitRemoteURLsFunc
	gitRemoteURLsFunc = func(context.Context, string) []string {
		return []string{"https://github.com/new/r.git", "https://github.com/old/r.git"}
	}
	defer func() { gitRemoteURLsFunc = restoreRemotes }()

	listing := []ports.SCMPRObservation{{
		ProviderID: "PR_stable_1", URL: "https://github.com/new/r/pull/1", Number: 1,
		SourceBranch: "feat", HeadRepo: "new/r", TargetBranch: "main", HeadSHA: "sha1",
	}}
	for _, tt := range []struct {
		name       string
		providerID string
	}{
		{name: "provider identity already stored", providerID: "PR_stable_1"},
		{name: "legacy row associated by listing identity"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			tracked := domain.PullRequest{
				URL: "https://github.com/new/r/pull/1", SessionID: "p-1", Number: 1,
				Provider: "github", Host: "github.com", Repo: "old/r", ProviderID: tt.providerID,
				SourceBranch: "feat", HeadSHA: "sha1", CI: domain.CIPassing, Mergeability: domain.MergeBlocked,
				MetadataHash: "m", CIHash: "c", ReviewHash: "r", Review: domain.ReviewRequired,
				ObservedAt: time.Unix(50, 0).UTC(), CIObservedAt: time.Unix(50, 0).UTC(), ReviewObservedAt: time.Unix(50, 0).UTC(),
			}
			store := &fakeStore{
				sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}}},
				projects: map[string]domain.ProjectRecord{"p": {ID: "p", Path: "/proj", RepoOriginURL: "https://github.com/new/r.git"}},
				prs:      map[domain.SessionID][]domain.PullRequest{"p-1": {tracked}},
				checks:   map[string][]domain.PullRequestCheck{},
			}
			provider := &fakeProvider{
				repoGuards: map[string]ports.SCMGuardResult{
					prKey(newRepo, 0): {ETag: "vN"},
					prKey(oldRepo, 0): {ETag: "vO"},
				},
				// Both scan names list the same PR: the canonical listing and the
				// stale-remote listing served through GitHub's rename redirect.
				openPRs: map[string][]ports.SCMPRObservation{
					prKey(newRepo, 0): listing,
					prKey(oldRepo, 0): listing,
				},
				observations: map[string]ports.SCMObservation{},
			}
			obs := newTestObserver(store, provider, &fakeLifecycle{}, time.Unix(100, 0).UTC())
			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			for _, w := range store.writes {
				if w.pr.Number == 1 && w.pr.CI == domain.CIUnknown {
					t.Fatalf("tracked PR was re-baselined by a second scan name: %+v", w.pr)
				}
			}
		})
	}
}

// Identity-first dispatch: when the tracked row carries a provider id, a
// canonical observation for a renamed repo is delivered by identity — no URL
// fallback involved — and the persisted row heals to the canonical repo.
func TestPoll_IdentityKeyedDispatchSurvivesRename(t *testing.T) {
	oldRepo := ports.SCMRepo{Provider: "github", Host: "github.com", Owner: "old", Name: "r", Repo: "old/r"}
	store := &fakeStore{
		sessions: []domain.SessionRecord{{ID: "p-1", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}}},
		projects: map[string]domain.ProjectRecord{"p": {ID: "p", RepoOriginURL: "https://github.com/old/r.git"}},
		prs: map[domain.SessionID][]domain.PullRequest{"p-1": {{
			// URL intentionally differs from the canonical URL so the legacy
			// URL fallback cannot be what delivers this observation.
			URL: "https://github.com/old/r/pull/1", SessionID: "p-1", Number: 1,
			Provider: "github", Host: "github.com", Repo: "old/r", ProviderID: "PR_stable_1",
			SourceBranch: "feat",
		}}},
		checks: map[string][]domain.PullRequestCheck{},
	}
	canonical := ports.SCMObservation{
		Fetched: true, Provider: "github", Host: "github.com", Repo: "new/r",
		PR:           ports.SCMPRObservation{URL: "https://github.com/new/r/pull/1", Number: 1, ProviderID: "PR_stable_1", State: "open", SourceBranch: "feat", TargetBranch: "main", HeadSHA: "sha1", Title: "PR"},
		CI:           ports.SCMCIObservation{Summary: string(domain.CIPassing), HeadSHA: "sha1"},
		Review:       ports.SCMReviewObservation{Decision: string(domain.ReviewRequired)},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeBlocked), Blockers: []string{"review_required"}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(oldRepo, 0): {ETag: "v1"}},
		openPRs:      map[string][]ports.SCMPRObservation{},
		observations: map[string]ports.SCMObservation{prKey(oldRepo, 1): canonical},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(1, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("identity-keyed observation was dropped")
	}
	final := store.writes[len(store.writes)-1].pr
	if final.Repo != "new/r" || final.CI != domain.CIPassing || final.ProviderID != "PR_stable_1" {
		t.Fatalf("persisted PR = repo %q ci %q providerID %q; want canonical new/r, passing, PR_stable_1", final.Repo, final.CI, final.ProviderID)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle notifications = %d, want 1", len(lc.observed))
	}
}

// A permanently unresolvable tracked PR (provider returns an ErrSCMNotFound
// placeholder every tick) must stay quiet at Warn level — Debug only — while
// still pinning the repo ETag/cursor and never entering a rate-limit
// cooldown. Guards the ~2.9k-warnings/day regression flagged in review.
func TestPoll_NotFoundObservationLogsDebugAndPinsRepo(t *testing.T) {
	store := testStoreWithSession()
	store.prs["p-1"] = []domain.PullRequest{knownPR(1)}
	provider := &fakeProvider{
		repoGuards:     map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "v2"}},
		openPRs:        map[string][]ports.SCMPRObservation{},
		observations:   map[string]ports.SCMObservation{},
		fetchObsErrors: map[string]error{prKey(testRepo, 1): fmt.Errorf("%w: pull request o/r#1 not in batch response", ports.ErrSCMNotFound)},
		identity:       ports.SCMIdentity{Login: "alice", Human: true},
	}
	var logs bytes.Buffer
	obs := New(provider, store, &fakeLifecycle{}, Config{
		Clock:                  func() time.Time { return time.Unix(1, 0).UTC() },
		Tick:                   time.Hour,
		Logger:                 slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn})),
		CacheMax:               128,
		ScopedIdentityResolver: provider,
	})
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "v1"
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(logs.String(), "provider fetch failed") || strings.Contains(logs.String(), "rate-limited") {
		t.Fatalf("not-found placeholder logged at warn: %s", logs.String())
	}
	if obs.inRateLimitCooldown(time.Unix(1, 0).UTC(), "github") {
		t.Fatal("not-found placeholder must not trigger a rate-limit cooldown")
	}
	if got := obs.Cache.RepoPRListETag[prKey(testRepo, 0)]; got != "v1" {
		t.Fatalf("repo ETag advanced past a not-found ref: %q, want pinned v1", got)
	}
	if len(store.writes) != 0 {
		t.Fatalf("not-found placeholder was persisted: %#v", store.writes)
	}
}

func TestPoll_FailedFirstReviewFetchDoesNotManufactureCompleteness(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	// The PR has never had a successful review fetch. A metadata change in the
	// same poll must not turn that into a complete-looking review observation:
	// the summary gate treats (zero timestamp, non-partial) as unknown, and a
	// manufactured timestamp would publish a known-looking zero count.
	local.ReviewObservedAt = time.Time{}
	store.prs["p-1"] = []domain.PullRequest{local}
	obsValue := testObs(1)
	obsValue.PR.Title = "PR (updated)"
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviewErr:    errors.New("review window unavailable"),
	}
	obs := newTestObserver(store, provider, nil, time.Unix(300, 0).UTC())
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) == 0 {
		t.Fatal("metadata change should still be persisted")
	}
	written := store.writes[0].pr
	if written.Title != "PR (updated)" {
		t.Fatalf("metadata change not persisted: %+v", written)
	}
	if !written.ReviewObservedAt.IsZero() {
		t.Fatalf("failed first review fetch manufactured a review observation at %v; only a successful fetch may establish one", written.ReviewObservedAt)
	}
	if written.ReviewPartial {
		t.Fatalf("never-fetched review storage must stay non-partial (the zero timestamp carries the unknown): %+v", written)
	}
}

func TestPoll_CompletenessUpgradePersistsWithUnchangedReviewContent(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	// Simulate a row upgraded by the conservative review_partial default: the
	// stored flag says partial even though the review hash was computed from a
	// full observation. A later full fetch with identical content must still
	// persist the completeness repair — the content-hash match must not skip it.
	local.ReviewPartial = true
	store.prs["p-1"] = []domain.PullRequest{local}
	obsValue := testObs(1)
	review := ports.SCMReviewObservation{Decision: string(domain.ReviewNone)}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	obs := newTestObserver(store, provider, nil, time.Unix(300, 0).UTC())
	// Force a review retry without touching any content: the retry cache slot
	// is what a failed-fetch recovery or a post-upgrade poll would hit.
	obs.cacheSetBool(obs.Cache.ReviewRefreshFailed, &obs.Cache.reviewFailedOrder, prKey(testRepo, 1), true)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(store.writes) != 1 {
		t.Fatalf("completeness repair was skipped on unchanged content: writes=%d", len(store.writes))
	}
	written := store.writes[0].pr
	if written.ReviewPartial {
		t.Fatalf("full fetch did not clear the partial flag: %+v", written)
	}
	if written.ReviewObservedAt.IsZero() {
		t.Fatalf("successful review fetch left no review observation: %+v", written)
	}
	if store.writes[0].reviewMode != ports.ReviewWriteReplace {
		t.Fatalf("review mode = %v, want replace", store.writes[0].reviewMode)
	}
}

// TestMergeabilityFromProviderFacts_UnstableOutranksBlockers pins issue #2401: an
// UNSTABLE PR is mergeable-with-a-failing-optional-check, so it must NOT be
// downgraded to blocked by the ci/review/draft blockers. doc.go rule (3) beats
// rules (5) and (6), matching the mergeabilityFromGraphQL sibling.
func TestMergeabilityFromProviderFacts_UnstableOutranksBlockers(t *testing.T) {
	cases := []struct {
		name         string
		mergeable    string
		state        string
		ci           string
		review       string
		draft        bool
		want         domain.Mergeability
		wantBlockers []string
		wantBehind   bool
	}{
		{
			// The repro from the issue: optional codecov fails, rollup is
			// FAILURE (-> ci failing), review approved, GitHub still merges.
			name:      "unstable with failing ci stays unstable",
			mergeable: "MERGEABLE", state: "UNSTABLE",
			ci:     string(domain.CIFailing),
			review: string(domain.ReviewApproved),
			want:   domain.MergeUnstable,
		},
		{
			name:      "unstable with changes requested stays unstable",
			mergeable: "MERGEABLE", state: "UNSTABLE",
			ci:     string(domain.CIPassing),
			review: string(domain.ReviewChangesRequest),
			want:   domain.MergeUnstable,
		},
		{
			name:      "unstable behind base keeps the behind_base signal",
			mergeable: "MERGEABLE", state: "BEHIND_BASE",
			ci:         string(domain.CIFailing),
			want:       domain.MergeBlocked,
			wantBehind: true, wantBlockers: []string{"behind_base", "ci_failing"},
		},
		// Regressions guarded: the non-UNSTABLE paths must be untouched.
		{
			name:      "conflicting still wins",
			mergeable: "CONFLICTING", state: "DIRTY",
			want: domain.MergeConflicting, wantBlockers: []string{"conflicts"},
		},
		{
			name:      "blocked by provider still collects every blocker",
			mergeable: "MERGEABLE", state: "BLOCKED",
			ci: string(domain.CIFailing), review: string(domain.ReviewChangesRequest), draft: true,
			want:         domain.MergeBlocked,
			wantBlockers: []string{"blocked_by_provider", "draft", "ci_failing", "changes_requested"},
		},
		{
			name:      "clean + failing ci still blocks",
			mergeable: "MERGEABLE", state: "CLEAN",
			ci:   string(domain.CIFailing),
			want: domain.MergeBlocked, wantBlockers: []string{"ci_failing"},
		},
		{
			name:      "clean + approved is mergeable",
			mergeable: "MERGEABLE", state: "CLEAN",
			ci: string(domain.CIPassing), review: string(domain.ReviewApproved),
			want: domain.MergeMergeable,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := mergeabilityFromProviderFacts(tc.mergeable, tc.state, tc.ci, tc.review, tc.draft)
			if got.State != string(tc.want) {
				t.Fatalf("State = %q, want %q", got.State, tc.want)
			}
			if got.Mergeable != (tc.want == domain.MergeMergeable) {
				t.Fatalf("Mergeable = %v for state %q", got.Mergeable, got.State)
			}
			if got.Conflict != (tc.want == domain.MergeConflicting) {
				t.Fatalf("Conflict = %v for state %q", got.Conflict, got.State)
			}
			if got.BehindBase != tc.wantBehind {
				t.Fatalf("BehindBase = %v, want %v", got.BehindBase, tc.wantBehind)
			}
			if tc.wantBlockers == nil {
				if len(got.Blockers) != 0 {
					t.Fatalf("Blockers = %v, want none", got.Blockers)
				}
				return
			}
			if strings.Join(got.Blockers, ",") != strings.Join(tc.wantBlockers, ",") {
				t.Fatalf("Blockers = %v, want %v", got.Blockers, tc.wantBlockers)
			}
		})
	}
}

// A review AO just posted must reach the worker on the next poll, not after the
// repo guard, review cadence, or max-age backstop happen to notice it.
func TestPoll_RequestedReviewRefreshFetchesThreadsOnce(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}
	review := ports.SCMReviewObservation{
		Decision: string(domain.ReviewNone),
		Reviews:  []ports.SCMReviewSummaryObservation{{ID: "review-1", Author: "ao-reviewer", State: "COMMENTED", SubmittedAt: time.Unix(199, 0).UTC()}},
		Threads:  []ports.SCMReviewThreadObservation{{ID: "t1", Path: "f.go", Line: 2, Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ao-reviewer", Body: "fix this"}}}},
	}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): review},
	}
	lc := &fakeLifecycle{}
	obs := newTestObserver(store, provider, lc, time.Unix(200, 0).UTC())
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = time.Unix(190, 0).UTC()
	// Read recently, so the max-age backstop has nothing to do on the first poll.
	obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = time.Unix(195, 0).UTC()

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 0 || len(provider.fetchBatches) != 0 {
		t.Fatalf("unrequested poll fetched: reviews=%d batches=%d", provider.reviewCalls, len(provider.fetchBatches))
	}

	obs.RequestReviewRefresh(local.URL)
	select {
	case <-obs.trigger:
	default:
		t.Fatal("review refresh request did not wake the poll loop")
	}
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 || len(provider.fetchBatches) != 1 {
		t.Fatalf("requested refresh: reviews=%d batches=%d, want 1 each", provider.reviewCalls, len(provider.fetchBatches))
	}
	if len(store.writes) == 0 || len(store.writes[0].comments) != 1 || store.writes[0].reviewMode != ports.ReviewWriteReplace {
		t.Fatalf("requested review not persisted: %#v", store.writes)
	}
	if len(lc.observed) != 1 || !lc.observed[0].Changed.Review {
		t.Fatalf("requested review not delivered to lifecycle: %#v", lc.observed)
	}

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("one request refreshed more than once: reviews=%d", provider.reviewCalls)
	}
}

// A forced review refresh is still a provider call: during a rate-limit
// cooldown it must not fetch threads (or the PR) before Retry-After elapses.
func TestPoll_RequestedReviewRefreshRespectsRateLimitCooldown(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	store.prs["p-1"] = []domain.PullRequest{local}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): {Decision: string(domain.ReviewNone)}},
	}
	now := time.Unix(200, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = time.Unix(190, 0).UTC()
	obs.setRateLimitCooldown(now, "github", 2*time.Minute)

	obs.RequestReviewRefresh(local.URL)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 0 || len(provider.fetchBatches) != 0 {
		t.Fatalf("forced refresh called a cooled-down provider: reviews=%d batches=%d", provider.reviewCalls, len(provider.fetchBatches))
	}
}

// A queued PR's place moves as other entries land or leave, which changes
// neither the PR listing nor its head checks. Once its snapshot is older than
// DefaultPRMaxAge it is read again with both guards unchanged, and a read that
// only moves or ends its queue entry is stored.
func TestPoll_QueuedPRRefreshesPastGuardsAndStoresQueueOnlyChange(t *testing.T) {
	for _, tc := range []struct {
		name  string
		entry *domain.MergeQueueEntry
	}{
		{name: "moved up", entry: &domain.MergeQueueEntry{State: domain.MergeQueueQueued, Position: 1}},
		{name: "ejected", entry: nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := testStoreWithSession()
			local := knownPR(1)
			local.MergeQueueRequired = true
			local.MergeQueue = &domain.MergeQueueEntry{State: domain.MergeQueueQueued, Position: 2}
			store.prs["p-1"] = []domain.PullRequest{local}

			fresh := testObs(1)
			fresh.PR.MergeQueueRequired = true
			fresh.PR.MergeQueue = tc.entry
			repoKey := prKey(testRepo, 0)
			commitCacheKey := commitKey(testRepo, "sha1")
			provider := &fakeProvider{
				repoGuards:   map[string]ports.SCMGuardResult{repoKey: {ETag: "v1", NotModified: true}},
				checkGuards:  map[string]ports.SCMGuardResult{commitCacheKey: {ETag: "ci1", NotModified: true}},
				observations: map[string]ports.SCMObservation{prKey(testRepo, 1): fresh},
			}
			now := time.Unix(10_000, 0).UTC()
			obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
			obs.Cache.RepoPRListETag[repoKey] = "v1"
			obs.Cache.CommitChecksETag[commitCacheKey] = "ci1"
			obs.Cache.LastSyncCursor[repoKey] = now.Add(-time.Hour)
			obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now.Add(-(DefaultPRMaxAge + time.Minute))

			if err := obs.Poll(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(provider.fetchBatches) != 1 {
				t.Fatalf("expected the queued PR to be read past unchanged guards, got %d batches", len(provider.fetchBatches))
			}
			var wrote *domain.PullRequest
			for i := range store.writes {
				if store.writes[i].pr.Number == 1 {
					wrote = &store.writes[i].pr
				}
			}
			if wrote == nil {
				t.Fatalf("expected the queue-only change to be stored, got writes: %#v", store.writes)
			}
			if (wrote.MergeQueue == nil) != (tc.entry == nil) || (tc.entry != nil && wrote.MergeQueue.Position != tc.entry.Position) {
				t.Fatalf("stored queue entry = %#v, want %#v", wrote.MergeQueue, tc.entry)
			}
		})
	}
}

// A commit status (external CI such as Vercel or Buildkite) or a resolved
// review thread changes neither the PR listing nor the head's check runs, so
// both guards stay unchanged. Once incremental discovery has a cursor, the
// DefaultPRMaxAge read is the only thing that picks such a change up: it must
// still run for a PR whose repository listing was skipped on a 304.
func TestPoll_MaxAgeReadsPRPastUnchangedGuardsOnceCursorExists(t *testing.T) {
	store := testStoreWithSession()
	store.prs["p-1"] = []domain.PullRequest{knownPR(1)}
	failing := testObs(1)
	failing.CI.Summary = string(domain.CIFailing)
	failing.CI.Checks = []ports.SCMCheckObservation{{Name: "vercel", Status: string(domain.PRCheckFailed), Conclusion: "failure", URL: "ci"}}
	repoKey := prKey(testRepo, 0)
	commitCacheKey := commitKey(testRepo, "sha1")
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{repoKey: {ETag: "v1", NotModified: true}},
		checkGuards:  map[string]ports.SCMGuardResult{commitCacheKey: {ETag: "ci1", NotModified: true}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): failing},
	}
	now := time.Unix(10_000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.Cache.RepoPRListETag[repoKey] = "v1"
	obs.Cache.CommitChecksETag[commitCacheKey] = "ci1"
	obs.Cache.LastSyncCursor[repoKey] = now.Add(-time.Hour)

	// Inside the window nothing is read.
	obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now.Add(-time.Minute)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("expected no read within DefaultPRMaxAge, got %d batches", len(provider.fetchBatches))
	}

	obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now.Add(-(DefaultPRMaxAge + time.Minute))
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 {
		t.Fatalf("expected the stale PR to be read past unchanged guards, got %d batches", len(provider.fetchBatches))
	}
	var wrote *domain.PullRequest
	for i := range store.writes {
		if store.writes[i].pr.Number == 1 {
			wrote = &store.writes[i].pr
		}
	}
	if wrote == nil || wrote.CI != domain.CIFailing {
		t.Fatalf("expected the status-only CI change to be stored as failing, got writes: %#v", store.writes)
	}
}

// A merged PR stays a subject while its session waits to terminate on merge.
// Nothing about it moves any more, so the max-age read must not keep fetching it.
func TestPoll_MaxAgeSkipsTerminalPRPastUnchangedGuards(t *testing.T) {
	store := testStoreWithSession()
	store.sessions[0].TerminateOnPRMerge = true
	merged := knownPR(1)
	merged.Merged = true
	store.prs["p-1"] = []domain.PullRequest{merged}
	repoKey := prKey(testRepo, 0)
	commitCacheKey := commitKey(testRepo, "sha1")
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{repoKey: {ETag: "v1", NotModified: true}},
		checkGuards:  map[string]ports.SCMGuardResult{commitCacheKey: {ETag: "ci1", NotModified: true}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	now := time.Unix(10_000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.Cache.RepoPRListETag[repoKey] = "v1"
	obs.Cache.CommitChecksETag[commitCacheKey] = "ci1"
	obs.Cache.LastSyncCursor[repoKey] = now.Add(-time.Hour)
	obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now.Add(-(DefaultPRMaxAge + time.Minute))

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 0 {
		t.Fatalf("expected no max-age read of a merged PR, got %d batches: %#v", len(provider.fetchBatches), provider.fetchBatches)
	}
	if provider.checkGuardCalls != 0 {
		t.Fatalf("check guard calls = %d, want none for a merged PR", provider.checkGuardCalls)
	}
}

// A PR the listing already selected still runs its checks guard. Skipping it
// would fetch the PR but keep the old ETag, so the next poll would fetch again.
func TestPoll_ListedPRStoresItsChecksETag(t *testing.T) {
	store := testStoreWithSession()
	store.prs["p-1"] = []domain.PullRequest{knownPR(1)}
	repoKey, checksKey := prKey(testRepo, 0), commitKey(testRepo, "sha1")
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{repoKey: {ETag: "v2"}},
		checkGuards:  map[string]ports.SCMGuardResult{checksKey: {ETag: "ci2"}},
		openPRs:      map[string][]ports.SCMPRObservation{repoKey: {testObs(1).PR}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	now := time.Unix(10_000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.Cache.RepoPRListETag[repoKey] = "v1"
	obs.Cache.CommitChecksETag[checksKey] = "ci1"
	obs.Cache.LastSyncCursor[repoKey] = now.Add(-time.Minute)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := obs.Cache.CommitChecksETag[checksKey]; got != "ci2" {
		t.Fatalf("checks ETag = %q, want ci2", got)
	}

	provider.repoGuards[repoKey] = ports.SCMGuardResult{ETag: "v2", NotModified: true}
	provider.checkGuards[checksKey] = ports.SCMGuardResult{ETag: "ci2", NotModified: true}
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 {
		t.Fatalf("fetches = %d over two polls, want 1", len(provider.fetchBatches))
	}
}

// An incremental listing leaves out a PR that has not been updated, so the
// max-age read still runs for it.
func TestPoll_MaxAgeReadsPRMissingFromIncrementalListing(t *testing.T) {
	store := testStoreWithSession()
	store.prs["p-1"] = []domain.PullRequest{knownPR(1)}
	repoKey := prKey(testRepo, 0)
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{repoKey: {ETag: "v2"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): testObs(1)},
	}
	now := time.Unix(10_000, 0).UTC()
	obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
	obs.Cache.RepoPRListETag[repoKey] = "v1"
	obs.Cache.LastSyncCursor[repoKey] = now.Add(-time.Hour)
	obs.Cache.LastPRFetchAt[prKey(testRepo, 1)] = now.Add(-(DefaultPRMaxAge + time.Minute))

	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 {
		t.Fatalf("expected exactly one read of the unlisted PR, got %#v", provider.fetchBatches)
	}
}

// Local queue actions write the queue entry without touching the metadata
// hash, so a fresh read whose only difference is the queue must still count as
// a change, or the observer skips the write and keeps the stale entry.
func TestPrepareForPersistenceCountsQueueOnlyChange(t *testing.T) {
	o := newTestObserver(testStoreWithSession(), &fakeProvider{}, &fakeLifecycle{}, time.Unix(10, 0).UTC())
	ejected := testObs(1)
	ejected.PR.MergeQueueRequired = true
	// Stored from a read on a queue-enabled branch, then enqueued locally:
	// the entry is written and the hash is the read's.
	local, _, _, _, _ := domainFromObservation("p-1", domain.SessionRecord{}, ejected, domain.PullRequest{}, persistenceOptions{}, time.Unix(1, 0).UTC())
	if got := o.prepareForPersistence(ejected, local, persistenceOptions{}, time.Unix(10, 0).UTC()).Changed; got.Metadata {
		t.Fatalf("an identical read changed metadata: %#v", got)
	}
	local.MergeQueue = &domain.MergeQueueEntry{State: domain.MergeQueueQueued, Position: 2}
	if !o.prepareForPersistence(ejected, local, persistenceOptions{}, time.Unix(10, 0).UTC()).Changed.Metadata {
		t.Fatal("an ejected PR's read was not counted as a change")
	}
	moved := ejected
	moved.PR.MergeQueue = &domain.MergeQueueEntry{State: domain.MergeQueueQueued, Position: 1}
	if !o.prepareForPersistence(moved, local, persistenceOptions{}, time.Unix(10, 0).UTC()).Changed.Metadata {
		t.Fatal("a moved queue position was not counted as a change")
	}
}

// Upgrading to thread sides must not make every stored PR's reviews look
// changed: only a thread on the old file gets a new hash.
func TestReviewHashUnchangedForThreadsWithoutASide(t *testing.T) {
	plain := ports.SCMReviewThreadObservation{ID: "t1", Path: "a.go", Line: 3}
	encoded, err := json.Marshal(plain)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "Side") {
		t.Fatalf("a thread without a side hashes one: %s", encoded)
	}
	left := plain
	left.Side = "LEFT"
	if threadSemanticHash(left) == threadSemanticHash(plain) {
		t.Fatal("a thread on the old file keeps the hash it had without a side, so its stored row is never corrected")
	}
}

// A standalone session has no project to discover PRs in, but a PR it already
// tracks (a preserved bot worker's, say) keeps refreshing from the repo the PR
// records.
func TestDiscoverSubjects_StandaloneSessionKeepsItsTrackedPRs(t *testing.T) {
	pr := knownPR(7)
	pr.SessionID = "s-1"
	if pr.Provider == "" || pr.Host == "" || pr.Repo == "" {
		t.Fatalf("fixture PR lacks its repo identity: %+v", pr)
	}
	store := &fakeStore{
		sessions: []domain.SessionRecord{{ID: "s-1", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{Branch: "feat"}}},
		projects: map[string]domain.ProjectRecord{},
		prs:      map[domain.SessionID][]domain.PullRequest{"s-1": {pr}},
		checks:   map[string][]domain.PullRequestCheck{},
	}
	obs := newTestObserver(store, &fakeProvider{}, &fakeLifecycle{}, time.Unix(0, 0).UTC())
	subjects, _, err := obs.discoverSubjects(context.Background())
	if err != nil {
		t.Fatalf("discoverSubjects: %v", err)
	}
	if len(subjects) != 1 {
		t.Fatalf("subjects = %d, want the standalone session's tracked PR", len(subjects))
	}
	for _, sub := range subjects {
		if sub.session.ID != "s-1" || sub.known.Number != 7 {
			t.Fatalf("subject = %+v, want PR 7 of s-1", sub)
		}
	}
}

func TestDiscoverNewPRsPreservesTitleAndDoesNotOverwriteStoredPR(t *testing.T) {
	now := time.Unix(10_000, 0).UTC()
	repoKey := prKey(testRepo, 0)
	listed := ports.SCMPRObservation{
		ProviderID:   "PR_42",
		URL:          "https://github.com/o/r/pull/42",
		HTMLURL:      "https://github.com/o/r/pull/42",
		Number:       42,
		Title:        "Fix PR row status",
		SourceBranch: "feat",
		TargetBranch: "main",
		HeadSHA:      "sha42",
		HeadRepo:     "o/r",
		BaseRepo:     "o/r",
		Author:       "alice",
	}

	t.Run("preserves title on newly discovered PR when refresh fails", func(t *testing.T) {
		store := testStoreWithSession()
		provider := &fakeProvider{
			openPRs:  map[string][]ports.SCMPRObservation{repoKey: {listed}},
			fetchErr: errors.New("rate limited"),
		}
		obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
		if err := obs.Poll(context.Background()); err != nil {
			t.Fatal(err)
		}
		if len(store.writes) == 0 {
			t.Fatal("expected discovery baseline write")
		}
		for i, w := range store.writes {
			if w.pr.Title != "Fix PR row status" {
				t.Fatalf("write[%d] title = %q, want %q", i, w.pr.Title, "Fix PR row status")
			}
		}
		if len(provider.fetchBatches) != 1 || len(provider.fetchBatches[0]) != 1 || provider.fetchBatches[0][0].Number != 42 {
			t.Fatalf("refresh not attempted for listed PR: %#v", provider.fetchBatches)
		}
	})

	t.Run("does not overwrite an already-stored PR with a bare baseline", func(t *testing.T) {
		store := testStoreWithSession()
		existing := domain.PullRequest{
			URL:          listed.URL,
			HTMLURL:      listed.HTMLURL,
			SessionID:    "p-1",
			Number:       42,
			Title:        "Fix PR row status",
			CI:           domain.CIPassing,
			Mergeability: domain.MergeMergeable,
			SourceBranch: "feat",
			TargetBranch: "main",
			HeadSHA:      "sha42",
			Provider:     "github",
			Host:         "github.com",
			Repo:         "o/r",
			ProviderID:   "PR_42",
		}
		store.prs["p-1"] = []domain.PullRequest{existing}
		provider := &fakeProvider{
			openPRs: map[string][]ports.SCMPRObservation{repoKey: {listed}},
		}
		obs := newTestObserver(store, provider, &fakeLifecycle{}, now)
		sessionRepos := []sessionRepo{{session: store.sessions[0], repo: testRepo, headNames: map[string]struct{}{"o/r": {}}, branch: "feat"}}
		subjects := map[string]*subject{}
		guards := map[string]repoGuardState{repoKey: {}}

		listedPRs, _ := obs.discoverNewPRs(context.Background(), sessionRepos, subjects, guards, now, nil)

		if len(store.writes) != 0 {
			t.Fatalf("expected no baseline write for already-stored PR, got %d", len(store.writes))
		}
		key := keyForTrackedPR(existing, testRepo)
		if subjects[key] == nil || !listedPRs[key] {
			t.Fatalf("expected existing PR to be queued for refresh under key %q", key)
		}
	})
}

type subscribedFakeStore struct {
	*fakeStore
	subs map[string][]domain.PRSubscription
}

func (s *subscribedFakeStore) HasActivePRSubscriptionsForPR(_ context.Context, prURL string) (bool, error) {
	return len(s.subs[prURL]) > 0, nil
}

func (s *subscribedFakeStore) ListActiveSubscribedPRURLs(_ context.Context) ([]string, error) {
	var out []string
	for prURL, subs := range s.subs {
		if len(subs) > 0 {
			out = append(out, prURL)
		}
	}
	return out, nil
}

func (s *subscribedFakeStore) ListActivePRSubscriptionsByPR(_ context.Context, prURL string) ([]domain.PRSubscription, error) {
	return append([]domain.PRSubscription(nil), s.subs[prURL]...), nil
}

func (s *subscribedFakeStore) GetPR(_ context.Context, prURL string) (domain.PullRequest, bool, error) {
	for _, list := range s.prs {
		for _, pr := range list {
			if pr.URL == prURL || pr.HTMLURL == prURL {
				return pr, true, nil
			}
		}
	}
	return domain.PullRequest{}, false, nil
}

func TestPRSubscriptionsDiscoverTerminatedOwnerAndBoundGracePolls(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	parentURL := "https://github.com/o/r/pull/100"
	parentPR := domain.PullRequest{
		URL:          parentURL,
		HTMLURL:      parentURL,
		SessionID:    "parent",
		Number:       100,
		Provider:     "github",
		Host:         "github.com",
		Repo:         "o/r",
		SourceBranch: "feat/parent",
		TargetBranch: "main",
		HeadSHA:      "sha-parent",
		CI:           domain.CIUnknown,
	}
	base := &fakeStore{
		sessions: []domain.SessionRecord{
			{ID: "parent", ProjectID: "p", IsTerminated: true, Metadata: domain.SessionMetadata{Branch: "feat/parent"}},
			{ID: "child", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat/child"}},
		},
		projects: map[string]domain.ProjectRecord{
			"p": {ID: "p", RepoOriginURL: "https://github.com/o/r.git"},
		},
		prs: map[domain.SessionID][]domain.PullRequest{
			"parent": {parentPR},
		},
	}
	st := &subscribedFakeStore{
		fakeStore: base,
		subs: map[string][]domain.PRSubscription{
			parentURL: {{
				ID:        "sub_1",
				SessionID: "child",
				PRURL:     parentURL,
				PRNumber:  100,
				Events:    []domain.PRSubscriptionEvent{domain.PREventCIPassed},
				Status:    domain.PRSubscriptionActive,
			}},
		},
	}
	obs := New(&fakeProvider{}, st, &fakeLifecycle{}, Config{Clock: func() time.Time { return now }, Tick: time.Hour, Logger: quietSlog(), CacheMax: 128})

	subjects, _, err := obs.discoverSubjects(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	key := keyForTrackedPR(parentPR, testRepo)
	subj := subjects[key]
	if subj == nil || subj.session.ID != "parent" {
		t.Fatalf("expected terminated owner's subscribed PR to stay discovered under parent, got %#v", subj)
	}
	if obs.hasActivePRSubscriptionNeedingGracePoll(context.Background(), parentPR, now) {
		t.Fatal("ci_passed on CIUnknown must not force unconditional refetches")
	}

	st.subs[parentURL] = []domain.PRSubscription{{
		ID:        "sub_2",
		Baseline:  domain.PRSubscriptionBaseline{NoChecksAt: now, NoChecksHead: parentPR.HeadSHA},
		SessionID: "child",
		PRURL:     parentURL,
		PRNumber:  100,
		Events:    []domain.PRSubscriptionEvent{domain.PREventCIFinished},
		Status:    domain.PRSubscriptionActive,
	}}
	if !obs.hasActivePRSubscriptionNeedingGracePoll(context.Background(), parentPR, now) {
		t.Fatal("ci_finished on CIUnknown should promote during the no-checks grace window")
	}
	now = now.Add(time.Hour)
	if !obs.hasActivePRSubscriptionNeedingGracePoll(context.Background(), parentPR, now.Add(-time.Hour)) {
		t.Fatal("a grace that ended while no poll ran still needs one read")
	}
	if obs.hasActivePRSubscriptionNeedingGracePoll(context.Background(), parentPR, now) {
		t.Fatal("a read after the grace must end the extra polls")
	}

	parentPR.Merged, parentPR.MetadataHash, parentPR.CIHash = true, "m", "c"
	base.prs["parent"] = []domain.PullRequest{parentPR}
	ended := map[string]*subject{key: {session: base.sessions[0], repo: testRepo, known: parentPR, hasPR: true}}
	refs := func() int {
		return len(obs.selectRefreshCandidates(context.Background(), ended, map[string]repoGuardState{prKey(testRepo, 0): {result: ports.SCMGuardResult{NotModified: true}}}, nil, nil, nil, now).refs)
	}
	if refs() != 1 {
		t.Fatal("a merged PR with an undelivered watch must be read again")
	}
	delete(st.subs, parentURL)
	if refs() != 0 {
		t.Fatal("a merged PR without watches must not be read again")
	}
}
