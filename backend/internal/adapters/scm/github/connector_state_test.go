package github

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
)

func baseState() prItem {
	return prItem{
		Ref: "o/r#1", HeadSHA: "aaaaaaaa", State: prOpen, ReviewDecision: "review_required", CI: "pending",
		UpdatedAt:          time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC),
		RequestedReviewers: []string{"me"},
		Reviews:            []prReview{{ID: "r1", Author: "me", State: "COMMENTED", Commit: "aaaaaaaa"}},
		Threads: []prThread{
			{ID: "t-mine", RootAuthor: "me", Comments: []prComment{{ID: "c1", Author: "me"}}},
			{ID: "t-other", RootAuthor: "bob", Comments: []prComment{{ID: "c2", Author: "bob"}}},
		},
	}
}

func TestDiffPREmitsEachKindOnceWhenItChanges(t *testing.T) {
	cases := []struct {
		kind        string
		aboutViewer bool
		change      func(*prItem)
	}{
		{kindCommitsPushed, false, func(s *prItem) { s.HeadSHA = "bbbbbbbb" }},
		{kindReviewSubmitted, false, func(s *prItem) {
			s.Reviews = append(s.Reviews, prReview{ID: "r2", Author: "bob", State: "APPROVED"})
		}},
		{kindThreadResolved, true, func(s *prItem) { s.Threads[0].Resolved = true }},
		{kindThreadReply, false, func(s *prItem) {
			s.Threads[1].Comments = append(s.Threads[1].Comments, prComment{ID: "c3", Author: "alice"})
		}},
		{kindThreadOutdated, true, func(s *prItem) { s.Threads[0].Outdated = true }},
		{kindReviewRequested, false, func(s *prItem) { s.RequestedReviewers = append(s.RequestedReviewers, "carol") }},
		{kindReviewDecisionChanged, false, func(s *prItem) { s.ReviewDecision = "approved" }},
		{kindCIChanged, false, func(s *prItem) { s.CI = "failing" }},
		{kindStateChanged, false, func(s *prItem) { s.State = prMerged }},
		{kindMergeConflict, false, func(s *prItem) { s.Conflict = true }},
	}
	for _, tc := range cases {
		t.Run(tc.kind, func(t *testing.T) {
			old, next := baseState(), baseState()
			tc.change(&next)
			changes := diffPR(old, next, "me")
			if len(changes) != 1 || changes[0].Kind != tc.kind || changes[0].AboutViewer != tc.aboutViewer {
				t.Fatalf("changes = %+v, want one %s about_viewer=%v", changes, tc.kind, tc.aboutViewer)
			}
			if again := diffPR(next, next, "me"); len(again) != 0 {
				t.Fatalf("an unchanged poll emitted %+v", again)
			}
		})
	}
}

func TestDiffPRReRequestAfterViewersReviewIsAboutViewer(t *testing.T) {
	old := baseState()
	old.RequestedReviewers = nil
	next := baseState()
	changes := diffPR(old, next, "me")
	if len(changes) != 1 || changes[0].Kind != kindReviewRequested || !changes[0].AboutViewer || changes[0].Summary != "review requested again after an earlier review" {
		t.Fatalf("changes = %+v, want a re-request about the viewer", changes)
	}
	if changes[0].State != "me@r1" {
		t.Fatalf("re-request state = %q, want it tied to the earlier review", changes[0].State)
	}
}

func TestDiffPRUnresolveAndOwnership(t *testing.T) {
	old, next := baseState(), baseState()
	old.Threads[1].Resolved = true
	if changes := diffPR(old, next, "me"); len(changes) != 1 || changes[0].Kind != kindThreadUnresolved || changes[0].AboutViewer {
		t.Fatalf("changes = %+v, want thread_unresolved not about the viewer", changes)
	}
	old, next = baseState(), baseState()
	next.Threads[0].Comments = append(next.Threads[0].Comments, prComment{ID: "c9", Author: "alice"})
	if changes := diffPR(old, next, "me"); len(changes) != 1 || changes[0].Kind != kindThreadReply || !changes[0].AboutViewer {
		t.Fatalf("changes = %+v, want a reply on the viewer's thread marked as about the viewer", changes)
	}
	owner := domain.PROwner{SessionID: "w1", Live: true, Worker: true, AutoFixCI: true}
	if !ownerHandles(external.Change{Kind: kindCIChanged, Payload: map[string]any{"result": "failing"}}, owner) {
		t.Fatal("a CI failure on a worker's PR with CI fixing on is not marked as the worker's")
	}
	if ownerHandles(external.Change{Kind: kindCIChanged, Payload: map[string]any{"result": "passing"}}, owner) ||
		ownerHandles(external.Change{Kind: kindReviewSubmitted}, owner) || ownerHandles(external.Change{Kind: kindCommitsPushed}, owner) {
		t.Fatal("news the worker does not get was marked as the worker's")
	}
}
