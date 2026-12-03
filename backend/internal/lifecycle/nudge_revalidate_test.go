package lifecycle

import (
	"context"
	"strings"
	"testing"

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
		id := prNudgeClientID(key, uniqueNudgeDiscriminator())
		if !strings.HasPrefix(id, prNudgeClientIDPrefix) {
			t.Fatalf("id %q lacks the PR nudge prefix", id)
		}
		got, ok := prNudgeKeyFromClientID(id)
		if !ok || got != key {
			t.Fatalf("prNudgeKeyFromClientID(%q) = %q, %v; want %q", id, got, ok, key)
		}
	}
	first, second := prNudgeClientID("ci:x", uniqueNudgeDiscriminator()), prNudgeClientID("ci:x", uniqueNudgeDiscriminator())
	if first == second {
		t.Fatal("two CI sends share a client message id; Chat would drop the second as a duplicate")
	}
	for _, id := range []string{"", "review-done:run-1:0", "review-feedback:abc:0", "pr-nudge:", "pr-nudge:%%%:x", "pr-nudge::x"} {
		if key, ok := prNudgeKeyFromClientID(id); ok {
			t.Fatalf("prNudgeKeyFromClientID(%q) = %q, want no key", id, key)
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
	if got, ok := prNudgeKeyFromClientID(reviewFeedbackClientID(key, "sig", 0)); !ok || got != key {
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
	commentKey := commentNudgeKey(donePR, ports.PRCommentObservation{ID: "c1", ThreadID: "T1"})

	for _, tc := range []struct {
		name       string
		key        string
		pr         domain.PullRequest
		comments   []domain.PullRequestComment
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
		{name: "changes still requested", key: reviewKey, pr: open(nil)},
		{name: "changes no longer requested", key: reviewKey, pr: open(func(pr *domain.PullRequest) { pr.Review = domain.ReviewApproved }), wantStale: true, wantReason: "no longer requested"},
		{name: "comment unresolved", key: commentKey, pr: open(nil), comments: unresolved},
		{name: "comment thread resolved", key: commentKey, pr: open(nil), comments: resolved, wantStale: true, wantReason: "thread was resolved"},
		{name: "comment thread seen resolved at send time", key: commentKey, pr: open(nil), comments: unresolved, threadSeen: true, wantStale: true, wantReason: "thread was resolved"},
		{name: "comment gone", key: commentKey, pr: open(nil), wantStale: true, wantReason: "no longer on the PR"},
		{name: "merged PR", key: ciKey, pr: open(func(pr *domain.PullRequest) { pr.Merged = true }), wantStale: true, wantReason: "merged"},
		{name: "closed PR", key: commentKey, pr: open(func(pr *domain.PullRequest) { pr.Closed = true }), comments: unresolved, wantStale: true, wantReason: "closed"},
		{name: "PR moved to another session", key: ciKey, pr: open(func(pr *domain.PullRequest) { pr.SessionID = "w-2" }), wantStale: true, wantReason: "another session"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, _ := newManager()
			st.prs["w-1"] = []domain.PullRequest{tc.pr}
			st.comments[donePR] = tc.comments
			if tc.threadSeen {
				m.react.resolvedThreads[donePR] = map[string]bool{"T1": true}
			}
			stale, reason, err := m.QueuedNudgeStale(context.Background(), "w-1", prNudgeClientID(tc.key, "d"))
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
	key, ok := prNudgeKeyFromClientID(relay.ids[0])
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
