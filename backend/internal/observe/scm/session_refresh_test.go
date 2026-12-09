package scm

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type persistingSessionStore struct {
	*fakeStore
}

func (s *persistingSessionStore) GetSession(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sess := range s.sessions {
		if sess.ID == id {
			return sess, true, nil
		}
	}
	return domain.SessionRecord{}, false, nil
}

func (s *persistingSessionStore) WriteSCMObservation(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ports.ReviewWriteMode) error {
	if err := s.fakeStore.WriteSCMObservation(ctx, pr, checks, reviews, threads, comments, reviewMode); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.prs[pr.SessionID]
	replaced := false
	for i := range list {
		if sameTrackedPR(list[i], pr) {
			list[i] = pr
			replaced = true
			break
		}
	}
	if !replaced {
		list = append(list, pr)
	}
	s.prs[pr.SessionID] = list
	return nil
}

type scriptedFetchProvider struct {
	*fakeProvider
	fetch func(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error)
}

func (p *scriptedFetchProvider) FetchPullRequests(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
	if p.fetch != nil {
		return p.fetch(ctx, refs)
	}
	return p.fakeProvider.FetchPullRequests(ctx, refs)
}

func sessionRefreshFixture(pr1 ports.SCMObservation) (*Observer, *fakeProvider, *persistingSessionStore, *fakeLifecycle) {
	base := testStoreWithSession()
	base.sessions = append(base.sessions, domain.SessionRecord{ID: "p-2", ProjectID: "p", Metadata: domain.SessionMetadata{Branch: "feat"}})
	other := knownPR(2)
	other.SessionID = "p-2"
	base.prs["p-1"] = []domain.PullRequest{knownPR(1)}
	base.prs["p-2"] = []domain.PullRequest{other}
	store := &persistingSessionStore{fakeStore: base}
	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo", NotModified: true}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): pr1, prKey(testRepo, 2): testObs(2)},
		reviews:      map[string]ports.SCMReviewObservation{prKey(testRepo, 1): {Decision: string(domain.ReviewNone)}, prKey(testRepo, 2): {Decision: string(domain.ReviewNone)}},
	}
	lc := &fakeLifecycle{}
	obs := New(provider, store, lc, Config{
		Clock:                  func() time.Time { return time.Unix(200, 0).UTC() },
		Tick:                   time.Hour,
		Logger:                 quietSlog(),
		CacheMax:               128,
		ScopedIdentityResolver: provider,
	})
	provider.identity = ports.SCMIdentity{Login: "alice", Human: true}
	obs.sessionRefreshRetryDelay = 10 * time.Millisecond
	obs.Cache.RepoPRListETag[prKey(testRepo, 0)] = "repo"
	obs.Cache.LastSyncCursor[prKey(testRepo, 0)] = time.Unix(190, 0).UTC()
	for _, pr := range []domain.PullRequest{knownPR(1), other} {
		obs.Cache.LastPRFetchAt[keyForTrackedPR(pr, testRepo)] = time.Unix(199, 0).UTC()
	}
	return obs, provider, store, lc
}

func TestRequestSessionRefresh_PersistsMergeDirectlyWhilePollBlocked(t *testing.T) {
	merged := testObs(1)
	merged.PR.State = "merged"
	merged.PR.Merged = true
	obs, provider, store, lc := sessionRefreshFixture(merged)
	store.listEntered = make(chan struct{})
	store.listRelease = make(chan struct{})

	pollDone := make(chan error, 1)
	go func() {
		pollDone <- obs.Poll(context.Background())
	}()
	<-store.listEntered

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()

	provider.mu.Lock()
	batches := append([][]ports.SCMPRRef(nil), provider.fetchBatches...)
	repoGuards := provider.repoGuardCalls
	listCalls := provider.listCalls
	reviewCalls := provider.reviewCalls
	provider.mu.Unlock()
	if len(batches) != 1 || len(batches[0]) != 1 || batches[0][0].Number != 1 {
		t.Fatalf("fast refresh batches = %v, want only PR 1", batches)
	}
	if repoGuards != 0 || listCalls != 0 || reviewCalls != 0 {
		t.Fatalf("fast refresh ran global poll work: repoGuards=%d listCalls=%d reviewCalls=%d", repoGuards, listCalls, reviewCalls)
	}
	store.mu.Lock()
	pr1 := store.prs["p-1"][0]
	store.mu.Unlock()
	if !pr1.Merged {
		t.Fatalf("stored PR 1 not merged while poll blocked: %+v", pr1)
	}
	lc.mu.Lock()
	observedBeforePoll := append([]ports.SCMObservation(nil), lc.observed...)
	lc.mu.Unlock()
	if len(observedBeforePoll) != 1 || !observedBeforePoll[0].PR.Merged {
		t.Fatalf("lifecycle observations before poll release = %+v, want 1 merged", observedBeforePoll)
	}

	close(store.listRelease)
	if err := <-pollDone; err != nil {
		t.Fatalf("blocked poll failed: %v", err)
	}
	lc.mu.Lock()
	observedAfterPoll := len(lc.observed)
	lc.mu.Unlock()
	if observedAfterPoll != 1 {
		t.Fatalf("lifecycle observations after poll = %d, want 1 (no duplicate)", observedAfterPoll)
	}
}

func TestRequestSessionRefresh_StalePollDoesNotOverwriteOrRenotifyMerge(t *testing.T) {
	merged := testObs(1)
	merged.PR.State = "merged"
	merged.PR.Merged = true
	obs, _, store, lc := sessionRefreshFixture(merged)

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()

	subj := &subject{
		session: store.sessions[0],
		repo:    testRepo,
		branch:  "feat",
		known:   knownPR(1),
		hasPR:   true,
	}
	now := time.Unix(201, 0).UTC()
	staleOpen := testObs(1)
	staleOpen.PR.Title = "Stale title before merge"
	if got := obs.applyObservation(context.Background(), context.Background(), context.Background(), subj, staleOpen, ports.ReviewWritePreserve, persistenceOptions{}, now); got != dispatchUnchanged {
		t.Fatalf("stale pre-merge observation outcome = %v, want dispatchUnchanged", got)
	}
	if got := obs.applyObservation(context.Background(), context.Background(), context.Background(), subj, merged, ports.ReviewWritePreserve, persistenceOptions{}, now); got != dispatchUnchanged {
		t.Fatalf("duplicate merged observation outcome = %v, want dispatchUnchanged", got)
	}
	store.mu.Lock()
	pr1 := store.prs["p-1"][0]
	store.mu.Unlock()
	if !pr1.Merged {
		t.Fatalf("merged PR rolled back by stale observation: %+v", pr1)
	}
	lc.mu.Lock()
	defer lc.mu.Unlock()
	if len(lc.observed) != 1 {
		t.Fatalf("lifecycle observations = %d, want 1", len(lc.observed))
	}
}

func TestRequestSessionRefresh_RetriesOnceWhenProviderLags(t *testing.T) {
	merged := testObs(1)
	merged.PR.State = "merged"
	merged.PR.Merged = true
	obs, baseProvider, store, _ := sessionRefreshFixture(testObs(1))

	var mu sync.Mutex
	calls := 0
	obs.provider = &scriptedFetchProvider{
		fakeProvider: baseProvider,
		fetch: func(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
			mu.Lock()
			calls++
			n := calls
			mu.Unlock()
			if n == 1 {
				return []ports.SCMObservation{testObs(1)}, nil
			}
			return []ports.SCMObservation{merged}, nil
		},
	}

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()

	mu.Lock()
	gotCalls := calls
	mu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("fetch calls = %d, want 2 (initial + 1 lag retry)", gotCalls)
	}
	store.mu.Lock()
	pr1 := store.prs["p-1"][0]
	store.mu.Unlock()
	if !pr1.Merged {
		t.Fatalf("stored PR 1 not merged after retry: %+v", pr1)
	}
}

func TestRequestSessionRefresh_CoalescesInFlightRequests(t *testing.T) {
	merged := testObs(1)
	merged.PR.State = "merged"
	merged.PR.Merged = true
	obs, baseProvider, store, _ := sessionRefreshFixture(testObs(1))
	obs.sessionRefreshRetryDelay = 0

	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var mu sync.Mutex
	calls := 0
	obs.provider = &scriptedFetchProvider{
		fakeProvider: baseProvider,
		fetch: func(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
			mu.Lock()
			calls++
			n := calls
			mu.Unlock()
			if n == 1 {
				close(firstStarted)
				<-releaseFirst
				return []ports.SCMObservation{testObs(1)}, nil
			}
			return []ports.SCMObservation{merged}, nil
		},
	}

	obs.RequestSessionRefresh("p-1")
	<-firstStarted
	obs.RequestSessionRefresh("p-1")
	obs.RequestSessionRefresh("p-1")
	close(releaseFirst)
	obs.refreshWG.Wait()

	mu.Lock()
	gotCalls := calls
	mu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("fetch calls = %d, want 2 (in-flight + 1 coalesced follow-up)", gotCalls)
	}
	store.mu.Lock()
	pr1 := store.prs["p-1"][0]
	store.mu.Unlock()
	if !pr1.Merged {
		t.Fatalf("stored PR 1 not merged after coalesced follow-up: %+v", pr1)
	}
}

func TestRequestSessionRefresh_WakesSleepingRetryImmediately(t *testing.T) {
	merged := testObs(1)
	merged.PR.State = "merged"
	merged.PR.Merged = true
	obs, baseProvider, store, _ := sessionRefreshFixture(testObs(1))
	obs.sessionRefreshRetryDelay = 10 * time.Second

	enteredRetryWait := make(chan struct{})
	obs.onRetryWait = func() {
		select {
		case <-enteredRetryWait:
		default:
			close(enteredRetryWait)
		}
	}
	var mu sync.Mutex
	calls := 0
	obs.provider = &scriptedFetchProvider{
		fakeProvider: baseProvider,
		fetch: func(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
			mu.Lock()
			calls++
			n := calls
			mu.Unlock()
			if n == 1 {
				return []ports.SCMObservation{testObs(1)}, nil
			}
			return []ports.SCMObservation{merged}, nil
		},
	}

	obs.RequestSessionRefresh("p-1")
	<-enteredRetryWait
	obs.RequestSessionRefresh("p-1")

	done := make(chan struct{})
	go func() {
		obs.refreshWG.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("second RequestSessionRefresh waited for the 10s retry timer instead of waking it immediately")
	}

	mu.Lock()
	gotCalls := calls
	mu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("fetch calls = %d, want 2 (no redundant retry after wake)", gotCalls)
	}
	store.mu.Lock()
	pr1 := store.prs["p-1"][0]
	store.mu.Unlock()
	if !pr1.Merged {
		t.Fatalf("stored PR 1 not merged after waking retry: %+v", pr1)
	}
}

func TestRequestSessionRefresh_RespectsAndRecordsRateLimitCooldown(t *testing.T) {
	obs, baseProvider, _, _ := sessionRefreshFixture(testObs(1))
	var mu sync.Mutex
	calls := 0
	obs.provider = &scriptedFetchProvider{
		fakeProvider: baseProvider,
		fetch: func(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error) {
			mu.Lock()
			calls++
			mu.Unlock()
			return nil, &testRateLimitError{retryAfter: time.Minute}
		},
	}

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()
	if !obs.inRateLimitCooldown(time.Unix(200, 0).UTC(), "github") {
		t.Fatal("expected github provider to enter rate-limit cooldown after fast refresh 429")
	}

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()
	mu.Lock()
	gotCalls := calls
	mu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("fetch calls = %d, want 1 (second refresh must skip cooled-down provider)", gotCalls)
	}
}

func TestRequestSessionRefresh_RefreshesClosedUnmergedPR(t *testing.T) {
	reopened := testObs(1)
	obs, _, store, _ := sessionRefreshFixture(reopened)
	closedObs := testObs(1)
	closedObs.PR.State = "closed"
	closedObs.PR.Closed = true
	closedPR, _, _, _, _ := domainFromObservation("p-1", store.sessions[0], closedObs, domain.PullRequest{}, persistenceOptions{}, time.Unix(1, 0).UTC())
	store.prs["p-1"] = []domain.PullRequest{closedPR}

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()

	store.mu.Lock()
	pr1 := store.prs["p-1"][0]
	store.mu.Unlock()
	if pr1.Closed || pr1.Merged {
		t.Fatalf("reopened PR stayed closed: %+v", pr1)
	}
}

func TestRequestSessionRefresh_PersistsReopenedSiblingBeforeMergedTeardown(t *testing.T) {
	merged1 := testObs(1)
	merged1.PR.State = "merged"
	merged1.PR.Merged = true
	reopened2 := testObs(2)

	obs, provider, store, _ := sessionRefreshFixture(merged1)
	closedObs2 := testObs(2)
	closedObs2.PR.State = "closed"
	closedObs2.PR.Closed = true
	closedPR2, _, _, _, _ := domainFromObservation("p-1", store.sessions[0], closedObs2, domain.PullRequest{}, persistenceOptions{}, time.Unix(1, 0).UTC())
	store.prs["p-1"] = []domain.PullRequest{knownPR(1), closedPR2}
	provider.observations[prKey(testRepo, 2)] = reopened2

	var sawSiblingOpenOnMerge bool
	obs.lifecycle = &callbackLifecycle{apply: func(_ context.Context, _ domain.SessionID, o ports.SCMObservation) error {
		if o.PR.Number == 1 && o.PR.Merged {
			store.mu.Lock()
			for _, pr := range store.prs["p-1"] {
				if pr.Number == 2 && !pr.Closed && !pr.Merged {
					sawSiblingOpenOnMerge = true
				}
			}
			store.mu.Unlock()
		}
		return nil
	}}

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()
	if !sawSiblingOpenOnMerge {
		t.Fatal("merged PR lifecycle ran before reopened sibling PR was persisted as open")
	}
}

func TestRequestSessionRefresh_RedeliversFailedMergeLifecycle(t *testing.T) {
	merged := testObs(1)
	merged.PR.State = "merged"
	merged.PR.Merged = true
	obs, _, _, _ := sessionRefreshFixture(merged)
	obs.sessionRefreshRetryDelay = 5 * time.Millisecond

	var mu sync.Mutex
	attempts := 0
	obs.lifecycle = &callbackLifecycle{apply: func(_ context.Context, _ domain.SessionID, o ports.SCMObservation) error {
		mu.Lock()
		defer mu.Unlock()
		attempts++
		if attempts == 1 {
			return errors.New("transient lifecycle error")
		}
		return nil
	}}

	obs.RequestSessionRefresh("p-1")
	obs.refreshWG.Wait()

	mu.Lock()
	gotAttempts := attempts
	mu.Unlock()
	if gotAttempts != 2 {
		t.Fatalf("lifecycle attempts = %d, want 2 (initial failure + retry redelivery)", gotAttempts)
	}
	if obs.hasPendingLifecycle(knownPR(1)) {
		t.Fatal("pending lifecycle flag should clear after successful redelivery")
	}
}

func TestSetRateLimitCooldown_KeepsLaterDeadline(t *testing.T) {
	obs, _, _, _ := sessionRefreshFixture(testObs(1))
	now := time.Unix(200, 0).UTC()
	obs.setRateLimitCooldown(now, "github", 5*time.Minute)
	obs.setRateLimitCooldown(now, "github", time.Minute)
	if !obs.inRateLimitCooldown(now.Add(4*time.Minute), "github") {
		t.Fatal("shorter cooldown overwrote longer active cooldown")
	}
}

func TestRepoForTrackedPR_EmptyReposReturnsFalse(t *testing.T) {
	if _, ok := repoForTrackedPR(domain.PullRequest{Number: 1, URL: "https://github.com/o/r/pull/1"}, nil); ok {
		t.Fatal("expected ok=false for legacy PR with empty repos")
	}
}

func TestApplyObservation_StaleCloseDoesNotOverwriteNewerReopen(t *testing.T) {
	reopenTime := time.Unix(300, 0).UTC()
	staleCloseTime := time.Unix(250, 0).UTC()

	reopened := testObs(1)
	reopened.PR.UpdatedAtProvider = reopenTime
	obs, _, store, _ := sessionRefreshFixture(reopened)
	storedReopened, _, _, _, _ := domainFromObservation("p-1", store.sessions[0], reopened, domain.PullRequest{}, persistenceOptions{}, reopenTime)
	store.prs["p-1"] = []domain.PullRequest{storedReopened}

	staleClosed := testObs(1)
	staleClosed.PR.State = "closed"
	staleClosed.PR.Closed = true
	staleClosed.PR.UpdatedAtProvider = staleCloseTime
	subj := &subject{session: store.sessions[0], repo: testRepo, branch: "feat", known: storedReopened, hasPR: true}

	if got := obs.applyObservation(context.Background(), context.Background(), context.Background(), subj, staleClosed, ports.ReviewWritePreserve, persistenceOptions{}, time.Unix(301, 0).UTC()); got != dispatchUnchanged {
		t.Fatalf("stale closed observation outcome = %v, want dispatchUnchanged", got)
	}
	store.mu.Lock()
	pr1 := store.prs["p-1"][0]
	store.mu.Unlock()
	if pr1.Closed {
		t.Fatalf("newer reopened PR was rolled back to closed: %+v", pr1)
	}
}

type callbackLifecycle struct {
	apply func(ctx context.Context, id domain.SessionID, obs ports.SCMObservation) error
}

func (l *callbackLifecycle) ApplySCMObservation(ctx context.Context, id domain.SessionID, obs ports.SCMObservation) error {
	return l.apply(ctx, id, obs)
}
