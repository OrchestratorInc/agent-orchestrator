package scm

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// quietApprovedPR is a tracked open PR whose provider observation carries
// nothing that would re-read its review threads on its own: the decision is
// unchanged and updated_at is older than the last review read. That is exactly
// the state a thread resolved on GitHub leaves behind (#9570), because
// resolving a thread moves neither the decision nor updated_at.
func quietApprovedPR(t *testing.T, reviewObservedAt time.Time) (*fakeStore, *fakeProvider, domain.PullRequest) {
	t.Helper()
	store := testStoreWithSession()
	obsValue := testObs(1)
	obsValue.PR.UpdatedAtProvider = reviewObservedAt.Add(-time.Minute)
	obsValue.Review = ports.SCMReviewObservation{Decision: string(domain.ReviewApproved)}

	local := knownPR(1)
	local.Review = domain.ReviewApproved
	local.ReviewObservedAt = reviewObservedAt
	local.MetadataHash = metadataSemanticHash(obsValue)
	local.CIHash = ciSemanticHash(obsValue.CI)
	local.ReviewHash = reviewSemanticHash(obsValue.Review)
	store.prs["p-1"] = []domain.PullRequest{local}

	provider := &fakeProvider{
		repoGuards:   map[string]ports.SCMGuardResult{prKey(testRepo, 0): {ETag: "repo"}},
		observations: map[string]ports.SCMObservation{prKey(testRepo, 1): obsValue},
		reviews: map[string]ports.SCMReviewObservation{prKey(testRepo, 1): {
			Decision: string(domain.ReviewApproved),
			Threads: []ports.SCMReviewThreadObservation{{
				ID: "t1", Path: "f.go", Line: 2, Resolved: true,
				Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix this"}},
			}},
		}},
	}
	return store, provider, local
}

func storeUnresolvedThread(store *fakeStore, prURL string) {
	store.threads = map[string][]domain.PullRequestReviewThread{
		prURL: {{ThreadID: "t1", Path: "f.go", Line: 2, Resolved: false}},
	}
}

func TestPoll_StoredUnresolvedThreadIsRereadWithoutUpdatedAtChange(t *testing.T) {
	reviewObservedAt := time.Unix(1_000, 0).UTC()
	store, provider, local := quietApprovedPR(t, reviewObservedAt)
	storeUnresolvedThread(store, local.URL)

	now := reviewObservedAt.Add(DefaultUnresolvedThreadRecheckInterval + time.Second)
	obs := newTestObserver(store, provider, nil, now)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("reviewCalls = %d, want 1: a stored unresolved thread must be re-read once the recheck interval passes", provider.reviewCalls)
	}
	if len(store.writes) == 0 {
		t.Fatal("expected the re-read threads to be persisted")
	}
	write := store.writes[len(store.writes)-1]
	if len(write.threads) != 1 || write.threads[0].ThreadID != "t1" || !write.threads[0].Resolved {
		t.Fatalf("persisted threads = %#v, want t1 resolved", write.threads)
	}
	if write.reviewMode != ports.ReviewWriteReplace {
		t.Fatalf("reviewMode = %v, want replace for a complete re-read", write.reviewMode)
	}
}

func TestPoll_StoredUnresolvedThreadWaitsForRecheckInterval(t *testing.T) {
	reviewObservedAt := time.Unix(1_000, 0).UTC()
	store, provider, local := quietApprovedPR(t, reviewObservedAt)
	storeUnresolvedThread(store, local.URL)

	obs := newTestObserver(store, provider, nil, reviewObservedAt.Add(DefaultUnresolvedThreadRecheckInterval-time.Second))
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 0 {
		t.Fatalf("reviewCalls = %d, want 0 inside the recheck interval", provider.reviewCalls)
	}
}

func TestPoll_AllStoredThreadsResolvedAreNotReread(t *testing.T) {
	reviewObservedAt := time.Unix(1_000, 0).UTC()
	store, provider, local := quietApprovedPR(t, reviewObservedAt)
	store.threads = map[string][]domain.PullRequestReviewThread{
		local.URL: {{ThreadID: "t1", Resolved: true}},
	}

	obs := newTestObserver(store, provider, nil, reviewObservedAt.Add(time.Hour))
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 0 {
		t.Fatalf("reviewCalls = %d, want 0 when no stored thread is unresolved", provider.reviewCalls)
	}
}

func TestPoll_UnresolvedThreadRereadIsBoundedAcrossPolls(t *testing.T) {
	reviewObservedAt := time.Unix(1_000, 0).UTC()
	store, provider, local := quietApprovedPR(t, reviewObservedAt)
	// The provider still reports the thread unresolved, so the stored row stays
	// unresolved; the re-read must still not repeat on every poll.
	provider.reviews[prKey(testRepo, 1)] = ports.SCMReviewObservation{
		Decision: string(domain.ReviewApproved),
		Threads: []ports.SCMReviewThreadObservation{{
			ID: "t1", Path: "f.go", Line: 2,
			Comments: []ports.SCMReviewCommentObservation{{ID: "c1", Author: "ann", Body: "fix this"}},
		}},
	}
	storeUnresolvedThread(store, local.URL)

	now := reviewObservedAt.Add(DefaultUnresolvedThreadRecheckInterval + time.Second)
	obs := newTestObserver(store, provider, nil, now)
	obs.clock = func() time.Time { return now }
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("first poll reviewCalls = %d, want 1", provider.reviewCalls)
	}

	// The fake store does not apply writes, so the PR row keeps its old
	// ReviewObservedAt: only the in-memory poll clock bounds the next read.
	now = now.Add(DefaultTickInterval)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 {
		t.Fatalf("second poll reviewCalls = %d, want 1: the re-read must wait a full interval", provider.reviewCalls)
	}

	now = now.Add(DefaultUnresolvedThreadRecheckInterval)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 2 {
		t.Fatalf("poll after another interval reviewCalls = %d, want 2", provider.reviewCalls)
	}
}

func TestPoll_UnresolvedThreadRereadRespectsRateLimitCooldown(t *testing.T) {
	reviewObservedAt := time.Unix(1_000, 0).UTC()
	store, provider, local := quietApprovedPR(t, reviewObservedAt)
	storeUnresolvedThread(store, local.URL)

	now := reviewObservedAt.Add(time.Hour)
	obs := newTestObserver(store, provider, nil, now)
	obs.setRateLimitCooldown(now, testRepo.Provider, 10*time.Minute)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 0 {
		t.Fatalf("reviewCalls = %d, want 0 while the provider is rate limited", provider.reviewCalls)
	}
}

func TestUnresolvedThreadsDue_UsesTheLaterOfPollAndObservedTimes(t *testing.T) {
	store := testStoreWithSession()
	local := knownPR(1)
	storeUnresolvedThread(store, local.URL)
	key := prKey(testRepo, 1)
	base := time.Unix(10_000, 0).UTC()
	obs := newTestObserver(store, &fakeProvider{}, nil, base)
	interval := DefaultUnresolvedThreadRecheckInterval

	local.ReviewObservedAt = base.Add(-2 * interval)
	if !obs.unresolvedThreadsDue(context.Background(), key, local, base) {
		t.Fatal("want due: the persisted read is older than the interval and nothing newer is known")
	}

	// A recent in-memory poll wins over an old persisted ReviewObservedAt.
	obs.cacheSetTime(obs.Cache.LastReviewPollAt, &obs.Cache.lastReviewPollOrder, key, base.Add(-time.Minute))
	if obs.unresolvedThreadsDue(context.Background(), key, local, base) {
		t.Fatal("want not due: the in-memory poll is inside the interval")
	}

	// A recent persisted read wins over an old in-memory poll.
	obs.cacheSetTime(obs.Cache.LastReviewPollAt, &obs.Cache.lastReviewPollOrder, key, base.Add(-2*interval))
	local.ReviewObservedAt = base.Add(-time.Minute)
	if obs.unresolvedThreadsDue(context.Background(), key, local, base) {
		t.Fatal("want not due: the persisted read is inside the interval")
	}

	obs.unresolvedThreadRecheck = 0
	local.ReviewObservedAt = base.Add(-2 * interval)
	if obs.unresolvedThreadsDue(context.Background(), key, local, base) {
		t.Fatal("want not due when the recheck is disabled")
	}
}

func TestPoll_ReviewRereadThatLifecycleRejectedIsRedelivered(t *testing.T) {
	reviewObservedAt := time.Unix(1_000, 0).UTC()
	store, provider, local := quietApprovedPR(t, reviewObservedAt)
	storeUnresolvedThread(store, local.URL)
	lc := &fakeLifecycle{err: errors.New("readiness evaluation failed")}

	now := reviewObservedAt.Add(DefaultUnresolvedThreadRecheckInterval + time.Second)
	obs := newTestObserver(store, provider, lc, now)
	obs.clock = func() time.Time { return now }
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 1 || len(lc.observed) != 0 {
		t.Fatalf("first poll: reviewCalls=%d delivered=%d, want one read and a failed delivery", provider.reviewCalls, len(lc.observed))
	}

	// What the real store now holds: the re-read threads (all resolved) and a
	// fresh ReviewObservedAt, but the review hash kept unacknowledged.
	store.threads[local.URL] = []domain.PullRequestReviewThread{{ThreadID: "t1", Resolved: true}}
	store.mu.Lock()
	store.prs["p-1"][0].ReviewObservedAt = now
	store.mu.Unlock()

	lc.err = nil
	now = now.Add(DefaultTickInterval)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 2 {
		t.Fatalf("poll after a failed delivery reviewCalls = %d, want 2: the unacknowledged review must be read and delivered again", provider.reviewCalls)
	}
	if len(lc.observed) != 1 {
		t.Fatalf("delivered = %d, want the review observation delivered once lifecycle succeeds", len(lc.observed))
	}

	now = now.Add(DefaultTickInterval)
	if err := obs.Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if provider.reviewCalls != 2 {
		t.Fatalf("poll after a successful delivery reviewCalls = %d, want 2: the recheck interval applies again", provider.reviewCalls)
	}
}
