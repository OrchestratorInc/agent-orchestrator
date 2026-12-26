package lifecycle

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestPRNudgeClientIDRoundTripsItsKey(t *testing.T) {
	for _, key := range []string{
		"ci:https://github.com/o/r/pull/7",
		"merge-conflict:https://github.com/o/r/pull/7",
		"review:https://github.com/o/r/pull/7:PRR_kwDO",
		"comment:https://gitlab.example.com:8443/g/sub/app/-/merge_requests/3:note_99",
	} {
		id := domain.PRNudgeClientID(key, uniqueNudgeDiscriminator())
		if !strings.HasPrefix(id, domain.PRNudgeClientIDPrefix) {
			t.Fatalf("id %q lacks the PR nudge prefix", id)
		}
		got, ok := domain.PRNudgeKeyFromClientID(id)
		if !ok || got != key {
			t.Fatalf("domain.PRNudgeKeyFromClientID(%q) = %q, %v; want %q", id, got, ok, key)
		}
	}
	first, second := domain.PRNudgeClientID("ci:x", uniqueNudgeDiscriminator()), domain.PRNudgeClientID("ci:x", uniqueNudgeDiscriminator())
	if first == second {
		t.Fatal("two CI sends share a client message id; Chat would drop the second as a duplicate")
	}
	for _, id := range []string{"", "review-done:run-1:0", "review-feedback:abc:0", "pr-nudge:", "pr-nudge:%%%:x", "pr-nudge::x"} {
		if key, ok := domain.PRNudgeKeyFromClientID(id); ok {
			t.Fatalf("domain.PRNudgeKeyFromClientID(%q) = %q, want no key", id, key)
		}
	}
}

func TestReviewFeedbackClientIDIsDeterministicPerAttempt(t *testing.T) {
	key := commentNudgeKey(donePR, ports.PRCommentObservation{ID: "c1"})
	attempt0, again := reviewFeedbackClientID(key, "sig", 0), reviewFeedbackClientID(key, "sig", 0)
	if attempt0 != again {
		t.Fatal("the same attempt must map to the same id, so its delivery can be read back")
	}
	if reviewFeedbackClientID(key, "sig", 0) == reviewFeedbackClientID(key, "sig", 1) {
		t.Fatal("a retry must not reuse the previous attempt's id")
	}
	if got, ok := domain.PRNudgeKeyFromClientID(reviewFeedbackClientID(key, "sig", 0)); !ok || got != key {
		t.Fatalf("review feedback id names key %q, %v; want %q", got, ok, key)
	}
}

func TestParseNudgeKeyCoversEveryReaction(t *testing.T) {
	for _, tc := range []struct {
		key  string
		want nudgeTarget
	}{
		{"ci:" + donePR, nudgeTarget{kind: "ci", prURL: donePR}},
		{mergeConflictKey(donePR), nudgeTarget{kind: "merge-conflict", prURL: donePR}},
		{"review:" + donePR + ":r9", nudgeTarget{kind: "review", prURL: donePR, detail: "r9"}},
		{commentNudgeKey(donePR, ports.PRCommentObservation{ID: "c1", ThreadID: "T1"}), nudgeTarget{kind: "comment", prURL: donePR, detail: "c1"}},
		{commentNudgeKey(donePR, ports.PRCommentObservation{ThreadID: "T1"}), nudgeTarget{kind: "comment", prURL: donePR, detail: "T1"}},
	} {
		got, ok := parseNudgeKey(tc.key)
		if !ok || got != tc.want {
			t.Fatalf("parseNudgeKey(%q) = %+v, %v; want %+v", tc.key, got, ok, tc.want)
		}
	}
	for _, key := range []string{"", "ci:", "review-done:x", "comment:nocolon"} {
		if got, ok := parseNudgeKey(key); ok {
			t.Fatalf("parseNudgeKey(%q) = %+v, want rejected", key, got)
		}
	}
}

func TestQueuedNudgeStaleRevalidatesAgainstStoredPRFacts(t *testing.T) {
	open := func(mutate func(*domain.PullRequest)) domain.PullRequest {
		pr := domain.PullRequest{URL: donePR, SessionID: "w-1", CI: domain.CIFailing, Mergeability: domain.MergeConflicting, Review: domain.ReviewChangesRequest}
		if mutate != nil {
			mutate(&pr)
		}
		return pr
	}
	unresolved := []domain.PullRequestComment{{ID: "c1", ThreadID: "T1", Body: "nil check"}}
	resolved := []domain.PullRequestComment{{ID: "c1", ThreadID: "T1", Body: "nil check", Resolved: true}}
	ciKey := "ci:" + donePR
	conflictKey := mergeConflictKey(donePR)
	reviewKey := "review:" + donePR + ":r1"
	t0 := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	ann := domain.PullRequestReview{ID: "r1", Author: "ann", State: domain.ReviewChangesRequest, SubmittedAt: t0}
	bob := domain.PullRequestReview{ID: "r2", Author: "bob", State: domain.ReviewChangesRequest, SubmittedAt: t0.Add(time.Hour)}
	commentKey := commentNudgeKey(donePR, ports.PRCommentObservation{ID: "c1", ThreadID: "T1"})

	for _, tc := range []struct {
		name       string
		key        string
		pr         domain.PullRequest
		comments   []domain.PullRequestComment
		reviews    []domain.PullRequestReview
		threadSeen bool // a send-time re-read already saw the thread resolved
		wantStale  bool
		wantReason string
	}{
		{name: "ci still failing", key: ciKey, pr: open(nil)},
		{name: "ci passing", key: ciKey, pr: open(func(pr *domain.PullRequest) { pr.CI = domain.CIPassing }), wantStale: true, wantReason: "no longer failing"},
		{name: "ci pending on a new head", key: ciKey, pr: open(func(pr *domain.PullRequest) { pr.CI = domain.CIPending }), wantStale: true, wantReason: "no longer failing"},
		{name: "conflict still there", key: conflictKey, pr: open(nil)},
		{name: "conflict mergeability unknown", key: conflictKey, pr: open(func(pr *domain.PullRequest) { pr.Mergeability = domain.MergeUnknown })},
		{name: "conflict resolved", key: conflictKey, pr: open(func(pr *domain.PullRequest) { pr.Mergeability = domain.MergeMergeable }), wantStale: true, wantReason: "no longer has merge conflicts"},
		{name: "conflict resolved, review still required", key: conflictKey, pr: open(func(pr *domain.PullRequest) {
			pr.Mergeability, pr.ProviderMergeable, pr.ProviderMergeStateStatus = domain.MergeBlocked, "MERGEABLE", "BLOCKED"
		}), wantStale: true, wantReason: "no longer has merge conflicts"},
		{name: "blocked before the provider computed mergeability", key: conflictKey, pr: open(func(pr *domain.PullRequest) {
			pr.Mergeability, pr.ProviderMergeable, pr.ProviderMergeStateStatus = domain.MergeBlocked, "UNKNOWN", "BLOCKED"
		})},
		{name: "changes still requested", key: reviewKey, pr: open(nil), reviews: []domain.PullRequestReview{ann}},
		{name: "another reviewer's newer review does not replace it", key: reviewKey, pr: open(nil), reviews: []domain.PullRequestReview{ann, bob}},
		// The stored list holds only the latest reviews, so a missing review may
		// have been pushed out by later comments rather than dismissed.
		{name: "named review missing from a possibly truncated list is delivered", key: reviewKey, pr: open(nil), reviews: []domain.PullRequestReview{bob}},
		{name: "named review no longer requests changes", key: reviewKey, pr: open(nil), reviews: []domain.PullRequestReview{{ID: "r1", Author: "ann", State: domain.ReviewNone, SubmittedAt: t0}, bob}, wantStale: true, wantReason: "no longer requests changes"},
		{name: "reviewer later approved while another still requests changes", key: reviewKey, pr: open(nil), reviews: []domain.PullRequestReview{ann, bob, {ID: "r3", Author: "@Ann", State: domain.ReviewApproved, SubmittedAt: t0.Add(2 * time.Hour)}}, wantStale: true, wantReason: "newer review"},
		{name: "reviewer's later comment does not replace the change request", key: reviewKey, pr: open(nil), reviews: []domain.PullRequestReview{ann, {ID: "r4", Author: "ann", State: domain.ReviewNone, SubmittedAt: t0.Add(2 * time.Hour)}}},
		{name: "changes no longer requested", key: reviewKey, pr: open(func(pr *domain.PullRequest) { pr.Review = domain.ReviewApproved }), wantStale: true, wantReason: "no longer requested"},
		{name: "comment unresolved", key: commentKey, pr: open(nil), comments: unresolved},
		{name: "comment thread resolved", key: commentKey, pr: open(nil), comments: resolved, wantStale: true, wantReason: "thread was resolved"},
		// The send-time cache has no observation time, so it must not override a
		// stored row that says the thread is (again) unresolved.
		{name: "cached resolution does not override a stored unresolved thread", key: commentKey, pr: open(nil), comments: unresolved, threadSeen: true},
		{name: "comment gone", key: commentKey, pr: open(nil), wantStale: true, wantReason: "no longer on the PR"},
		{name: "merged PR", key: ciKey, pr: open(func(pr *domain.PullRequest) { pr.Merged = true }), wantStale: true, wantReason: "merged"},
		{name: "closed PR", key: commentKey, pr: open(func(pr *domain.PullRequest) { pr.Closed = true }), comments: unresolved, wantStale: true, wantReason: "closed"},
		{name: "PR moved to another session", key: ciKey, pr: open(func(pr *domain.PullRequest) { pr.SessionID = "w-2" }), wantStale: true, wantReason: "another session"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			st.prs["w-1"] = []domain.PullRequest{tc.pr}
			st.comments[donePR] = tc.comments
			st.reviews[donePR] = tc.reviews
			if tc.threadSeen {
				m.react.resolvedThreads[donePR] = map[string]bool{"T1": true}
			}
			stale, reason, err := m.QueuedNudgeStale(context.Background(), "w-1", domain.PRNudgeClientID(tc.key, "d"))
			if err != nil {
				t.Fatal(err)
			}
			if stale != tc.wantStale || !strings.Contains(reason, tc.wantReason) {
				t.Fatalf("QueuedNudgeStale = %v, %q; want %v containing %q", stale, reason, tc.wantStale, tc.wantReason)
			}
		})
	}
}

func TestQueuedNudgeStaleIgnoresMessagesThatAreNotPRNudges(t *testing.T) {
	m, st, _ := newManager()
	st.prs["w-1"] = []domain.PullRequest{{URL: donePR, SessionID: "w-1", Merged: true}}
	for _, id := range []string{"", "review-done:run-1:0", "client-123", legacyReviewFeedbackClientID("comment:"+donePR+":c1", "s", 0)} {
		stale, _, err := m.QueuedNudgeStale(context.Background(), "w-1", id)
		if err != nil || stale {
			t.Fatalf("QueuedNudgeStale(%q) = %v, %v; want delivered as before", id, stale, err)
		}
	}
}

// idCapturingMessenger records the client message id each send carries.
type idCapturingMessenger struct{ ids []string }

func (m *idCapturingMessenger) Send(ctx context.Context, _ domain.SessionID, _ string) error {
	m.ids = append(m.ids, ports.ClientMessageIDFromContext(ctx))
	return nil
}

func TestCIFailureNudgeCarriesAnIDTheQueueCanRevalidate(t *testing.T) {
	st := newFakeStore()
	st.sessions["w-1"] = working("w-1")
	st.prs["w-1"] = []domain.PullRequest{{URL: donePR, SessionID: "w-1", CI: domain.CIFailing}}
	relay := &idCapturingMessenger{}
	m := New(st, relay)
	observation := ports.PRObservation{
		Fetched: true, URL: donePR, CI: domain.CIFailing,
		Checks: []ports.PRCheckObservation{{Name: "build", Status: domain.PRCheckFailed, URL: "https://ci/1"}},
	}
	if err := m.ApplyPRObservation(context.Background(), "w-1", observation); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 1 {
		t.Fatalf("sends = %v, want one CI nudge", relay.ids)
	}
	key, ok := domain.PRNudgeKeyFromClientID(relay.ids[0])
	if !ok || key != "ci:"+donePR {
		t.Fatalf("CI nudge id %q names key %q, %v; want ci:%s", relay.ids[0], key, ok, donePR)
	}
	if stale, _, err := m.QueuedNudgeStale(context.Background(), "w-1", relay.ids[0]); err != nil || stale {
		t.Fatalf("while CI still fails the queued nudge must be delivered: stale=%v err=%v", stale, err)
	}
	// CI goes green while the nudge waits behind a long turn.
	st.prs["w-1"][0].CI = domain.CIPassing
	if stale, reason, err := m.QueuedNudgeStale(context.Background(), "w-1", relay.ids[0]); err != nil || !stale {
		t.Fatalf("after CI passed the queued nudge must be dropped: stale=%v reason=%q err=%v", stale, reason, err)
	}
}

func TestChatReviewFeedbackStateReadsALegacyQueuedAttempt(t *testing.T) {
	st := &chatNoticeStore{noticeStore: &noticeStore{fakeStore: newFakeStore()}, turns: map[string]domain.TurnState{}, errs: map[string]string{}, started: map[string]bool{}}
	key := commentNudgeKey(donePR, ports.PRCommentObservation{ID: "c1"})
	// An older daemon queued attempt 0 under the legacy id.
	st.turns[legacyReviewFeedbackClientID(key, "sig", 0)] = domain.TurnStateQueued
	delivered, queued, err := chatReviewFeedbackState(context.Background(), st, "w-1", key, "sig", 0)
	if err != nil || delivered || !queued {
		t.Fatalf("legacy queued attempt: delivered=%v queued=%v err=%v; want queued", delivered, queued, err)
	}
	// The current id wins when both exist.
	st.turns[reviewFeedbackClientID(key, "sig", 0)] = domain.TurnStateCompleted
	delivered, queued, err = chatReviewFeedbackState(context.Background(), st, "w-1", key, "sig", 0)
	if err != nil || !delivered || queued {
		t.Fatalf("current attempt: delivered=%v queued=%v err=%v; want delivered", delivered, queued, err)
	}
}

func ciFailingObservation() ports.PRObservation {
	return ports.PRObservation{
		Fetched: true, URL: donePR, CI: domain.CIFailing,
		Checks: []ports.PRCheckObservation{{Name: "build", Status: domain.PRCheckFailed, URL: "https://ci/1"}},
	}
}

func newCINudgeManager(relay ports.AgentMessenger) (*Manager, *fakeStore) {
	st := newFakeStore()
	st.sessions["w-1"] = working("w-1")
	st.prs["w-1"] = []domain.PullRequest{{URL: donePR, SessionID: "w-1", CI: domain.CIFailing}}
	return New(st, relay), st
}

func TestDroppedCINudgeLetsTheSameFailureNudgeAgain(t *testing.T) {
	relay := &idCapturingMessenger{}
	m, _ := newCINudgeManager(relay)
	ctx := context.Background()
	if err := m.ApplyPRObservation(ctx, "w-1", ciFailingObservation()); err != nil {
		t.Fatal(err)
	}
	if err := m.ApplyPRObservation(ctx, "w-1", ciFailingObservation()); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 1 {
		t.Fatalf("sends = %d, want the same failure deduplicated while its nudge stands", len(relay.ids))
	}
	// Chat cancelled the queued nudge (CI went pending), so it never reached
	// the agent. The same failure coming back must be told again.
	if err := m.QueuedNudgeDropped(ctx, "w-1", relay.ids[0]); err != nil {
		t.Fatal(err)
	}
	if err := m.ApplyPRObservation(ctx, "w-1", ciFailingObservation()); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 2 {
		t.Fatalf("sends after the nudge was dropped = %d, want the failure nudged again", len(relay.ids))
	}
	if relay.ids[0] == relay.ids[1] {
		t.Fatal("the re-sent nudge reused the dropped message's client id; Chat would ignore it as a duplicate")
	}
	// After restart, the dedup state reloads from the store and still holds.
	m2 := New(m.store, relay)
	if err := m2.ApplyPRObservation(ctx, "w-1", ciFailingObservation()); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 2 {
		t.Fatalf("sends after restart = %d, want the delivered nudge still deduplicated", len(relay.ids))
	}
}

func TestDroppingAnOlderNudgeKeepsTheNewerSignature(t *testing.T) {
	relay := &idCapturingMessenger{}
	m, _ := newCINudgeManager(relay)
	ctx := context.Background()
	if err := m.ApplyPRObservation(ctx, "w-1", ciFailingObservation()); err != nil {
		t.Fatal(err)
	}
	newer := ciFailingObservation()
	newer.Checks = append(newer.Checks, ports.PRCheckObservation{Name: "lint", Status: domain.PRCheckFailed, URL: "https://ci/2"})
	if err := m.ApplyPRObservation(ctx, "w-1", newer); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 2 {
		t.Fatalf("sends = %d, want both signatures nudged", len(relay.ids))
	}
	// The older message is dropped after the newer one was sent.
	if err := m.QueuedNudgeDropped(ctx, "w-1", relay.ids[0]); err != nil {
		t.Fatal(err)
	}
	if err := m.ApplyPRObservation(ctx, "w-1", newer); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 2 {
		t.Fatalf("sends = %d, want the newer, delivered signature kept", len(relay.ids))
	}
}

func TestQueuedNudgeDroppedIgnoresCommentAndForeignIDs(t *testing.T) {
	m, _, _ := newManager()
	key := commentNudgeKey(donePR, ports.PRCommentObservation{ID: "c1"})
	m.react.seen[key] = "sig"
	m.react.attempts[key] = 1
	m.react.loaded[donePR] = true
	for _, id := range []string{reviewFeedbackClientID(key, "sig", 0), "review-done:run:0", "", "pr-nudge:bad"} {
		if err := m.QueuedNudgeDropped(context.Background(), "w-1", id); err != nil {
			t.Fatalf("QueuedNudgeDropped(%q): %v", id, err)
		}
	}
	if m.react.seen[key] != "sig" || m.react.attempts[key] != 1 {
		t.Fatalf("comment dedup changed: seen=%q attempts=%d", m.react.seen[key], m.react.attempts[key])
	}
}

// reentrantMessenger reports the drop from inside the send, the way a Chat
// send can drain the queue and cancel a stale nudge for the same key.
type reentrantMessenger struct {
	m     *Manager
	ids   []string
	drops int
}

func (r *reentrantMessenger) Send(ctx context.Context, id domain.SessionID, _ string) error {
	cid := ports.ClientMessageIDFromContext(ctx)
	r.ids = append(r.ids, cid)
	if len(r.ids) == 1 {
		return nil
	}
	r.drops++
	return r.m.QueuedNudgeDropped(ctx, id, r.ids[0])
}

func TestQueuedNudgeDroppedDuringASendDoesNotDeadlock(t *testing.T) {
	relay := &reentrantMessenger{}
	m, _ := newCINudgeManager(relay)
	relay.m = m
	ctx := context.Background()
	if err := m.ApplyPRObservation(ctx, "w-1", ciFailingObservation()); err != nil {
		t.Fatal(err)
	}
	newer := ciFailingObservation()
	newer.Checks = append(newer.Checks, ports.PRCheckObservation{Name: "lint", Status: domain.PRCheckFailed, URL: "https://ci/2"})
	done := make(chan error, 1)
	go func() { done <- m.ApplyPRObservation(ctx, "w-1", newer) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("reporting a dropped nudge from inside the send deadlocked on the per-key lock")
	}
	if relay.drops != 1 {
		t.Fatalf("drops = %d, want the re-entrant report exercised", relay.drops)
	}
}
