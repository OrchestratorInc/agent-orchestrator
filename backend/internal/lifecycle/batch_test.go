package lifecycle

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var batchSeparator = regexp.MustCompile(`\n\n---\n\n|\n*## [^\n]*\n\n`)

// batchItems splits sent messages back into the feedback items they carry: a
// batch's items, or a single message as it is.
func batchItems(msgs []string) []string {
	var items []string
	for _, m := range msgs {
		m = strings.TrimPrefix(m, conflictFirst+"\n\n")
		if head, rest, ok := strings.Cut(m, "\n\n"); ok && strings.Contains(head, " updates on ") && strings.HasSuffix(head, ":") {
			m = rest
		}
		for _, item := range batchSeparator.Split(m, -1) {
			if item != "" {
				items = append(items, item)
			}
		}
	}
	return items
}

func awaitSent(t *testing.T, msg *fakeMessenger, n int) []string {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for len(msg.sent()) < n && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond) // and nothing more arrives
	got := msg.sent()
	if len(got) != n {
		t.Fatalf("sends = %d, want %d: %q", len(got), n, got)
	}
	return got
}

func comment(id, body string) domain.PullRequestComment {
	return domain.PullRequestComment{ID: id, ThreadID: "T" + id, Author: "alice", File: "a.go", Line: 1, Body: body, AutoInjectReview: true}
}

func TestFeedbackFromTwoPRsCheckedTogetherGoesInOnePaste(t *testing.T) {
	m, st, msg := newManager()
	m.SetBatchWindow(time.Hour) // the flush below runs it, not the timer
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "finding one")}
	st.comments["pr2"] = []domain.PullRequestComment{comment("2", "finding two")}
	for i, url := range []string{"pr1", "pr2"} {
		o := ports.PRObservation{Fetched: true, URL: url, Number: 10 + i}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
	}
	if got := msg.sent(); len(got) != 0 {
		t.Fatalf("sent before the window closed: %q", got)
	}
	if err := m.flushFeedback(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	got := msg.sent()
	if len(got) != 1 {
		t.Fatalf("sends = %d, want 1: %q", len(got), got)
	}
	if !strings.HasPrefix(got[0], "2 updates on 2 PRs:") || !strings.Contains(got[0], "## PR #10") || !strings.Contains(got[0], "## PR #11") {
		t.Fatalf("paste should group both PRs:\n%s", got[0])
	}
	if items := batchItems(got); len(items) != 2 || !strings.Contains(items[0], "finding one") || !strings.Contains(items[1], "finding two") {
		t.Fatalf("items = %q", items)
	}
}

func TestConflictCarriesTheOtherItemsToAWaitingAgent(t *testing.T) {
	gate := WithUrgentNudgeGate(func(h domain.AgentHarness) bool { return h == "claude-code" })
	observe := func(state domain.ActivityState) []string {
		m, st, msg := newManager(gate)
		rec := working("mer-1")
		rec.Activity.State, rec.Harness = state, "claude-code"
		st.sessions["mer-1"] = rec
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
		o := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting, CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		return msg.sent()
	}
	got := observe(domain.ActivityWaitingInput)
	if len(got) != 1 || !strings.HasPrefix(got[0], conflictFirst) {
		t.Fatalf("waiting_input: want one paste opening with the conflict line, got %q", got)
	}
	items := batchItems(got)
	if len(items) != 3 || !strings.Contains(items[0], "merge conflicts") {
		t.Fatalf("waiting_input: want the conflict first, then CI and the comment: %q", items)
	}
	if got := observe(domain.ActivityBlocked); len(got) != 0 {
		t.Fatalf("blocked: a permission dialog is on screen, nothing may be pasted: %q", got)
	}
}

func TestHeldFeedbackGoesWhenTheAgentChangesState(t *testing.T) {
	m, st, msg := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["mer-1"] = rec
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "first"), comment("2", "second")}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
		t.Fatal(err)
	}
	if got := msg.sent(); len(got) != 0 {
		t.Fatalf("an agent waiting on the user got %q", got)
	}
	rec.Activity.State = domain.ActivityActive
	st.sessions["mer-1"] = rec
	_ = m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: time.Now()})
	got := awaitSent(t, msg, 1)
	if !strings.Contains(got[0], "first") || !strings.Contains(got[0], "second") {
		t.Fatalf("both held comments should go in one paste: %q", got)
	}
}

type fakeChatQueue struct {
	mu       sync.Mutex
	draft    bool
	releases int
}

func (q *fakeChatQueue) ReleaseQueued(context.Context, domain.SessionID) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.releases++
	return nil
}

func (q *fakeChatQueue) HasComposerDraft(domain.SessionID) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.draft
}

func (q *fakeChatQueue) released() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.releases
}

func TestChatFeedbackParksAndReleasesOnce(t *testing.T) {
	for _, tc := range []struct {
		name         string
		draft        bool
		state        domain.ActivityState
		wantReleases int
	}{
		{"idle agent", false, domain.ActivityIdle, 1},
		{"user typing", true, domain.ActivityIdle, 0},
		{"agent waiting on the user", false, domain.ActivityWaitingInput, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, msg := newManager()
			queue := &fakeChatQueue{draft: tc.draft}
			m.SetChatQueue(queue)
			rec := working("mer-1")
			rec.Mode, rec.Activity.State = domain.SessionModeChat, tc.state
			st.sessions["mer-1"] = rec
			st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
			o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing,
				Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
			if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
				t.Fatal(err)
			}
			if got := msg.sent(); len(got) != 2 {
				t.Fatalf("each item relays parked on its own, got %d relays: %q", len(got), got)
			}
			if got := queue.released(); got != tc.wantReleases {
				t.Fatalf("releases = %d, want %d", got, tc.wantReleases)
			}
			if tc.wantReleases == 0 {
				queue.mu.Lock()
				queue.draft = false
				queue.mu.Unlock()
				rec.Activity.State = domain.ActivityIdle
				st.sessions["mer-1"] = rec
				m.KickFeedback("mer-1")
				deadline := time.Now().Add(2 * time.Second)
				for queue.released() == 0 && time.Now().Before(deadline) {
					time.Sleep(5 * time.Millisecond)
				}
				if queue.released() != 1 {
					t.Fatal("parked feedback was never released once the hold ended")
				}
				if got := msg.sent(); len(got) != 2 {
					t.Fatalf("the release must not relay again: %q", got)
				}
			}
		})
	}
}

func TestLongFeedbackGoesToAFile(t *testing.T) {
	m, st, msg := newManager()
	m.dataDir = t.TempDir()
	workspace := t.TempDir()
	rec := working("mer-1")
	rec.Metadata.WorkspacePath = workspace
	st.sessions["mer-1"] = rec
	long := strings.Repeat("x", 2000)
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", long), comment("2", long), comment("3", long)}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
		t.Fatal(err)
	}
	got := msg.sent()
	if len(got) != 1 || len(got[0]) > attachmentstore.AgentTextLimit || !strings.Contains(got[0], "Read .ao/attachments/attachment-updates-") {
		t.Fatalf("want one short paste pointing at the file, got %d sends, first %d chars", len(got), len(got[0]))
	}
	files, _ := filepath.Glob(filepath.Join(workspace, ".ao", "attachments", "attachment-updates-*.md"))
	if len(files) != 1 {
		t.Fatalf("overflow files = %v", files)
	}
	data, _ := os.ReadFile(files[0])
	if strings.Count(string(data), long) != 3 {
		t.Fatal("the file should hold all three comments in full")
	}
}

func TestBatchBookkeeping(t *testing.T) {
	observe := func(m *Manager, st *fakeStore) {
		t.Helper()
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
		o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("no messenger sends nothing and does not panic", func(t *testing.T) {
		st := newFakeStore()
		m := New(st, nil)
		st.sessions["mer-1"] = working("mer-1")
		observe(m, st)
	})

	t.Run("an unconfirmed paste counts as delivered", func(t *testing.T) {
		m, st, msg := newManager()
		st.sessions["mer-1"] = working("mer-1")
		msg.err = ports.ErrDeliveryUnconfirmed
		observe(m, st)
		msg.err = nil
		observe(m, st)
		if got := msg.sent(); len(got) != 0 {
			t.Fatalf("the unconfirmed batch was pasted again: %q", got)
		}
	})

	t.Run("every item of a PR is persisted, not just the first", func(t *testing.T) {
		m, st, msg := newManager()
		st.sessions["mer-1"] = working("mer-1")
		observe(m, st)
		if len(msg.sent()) != 1 {
			t.Fatalf("sends = %q", msg.sent())
		}
		fresh := New(st, msg) // a restart reads the persisted record
		observe(fresh, st)
		if got := msg.sent(); len(got) != 1 {
			t.Fatalf("a restart re-sent delivered feedback: %q", got[1:])
		}
	})

	t.Run("a failed chat release is retried", func(t *testing.T) {
		m, st, msg := newManager()
		queue := &failingOnceChatQueue{}
		m.SetChatQueue(queue)
		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityIdle
		st.sessions["mer-1"] = rec
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err == nil {
			t.Fatal("want the failed release surfaced")
		}
		m.KickFeedback("mer-1")
		deadline := time.Now().Add(2 * time.Second)
		for queue.released() == 0 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if queue.released() != 1 || len(msg.sent()) != 1 {
			t.Fatalf("releases = %d, relays = %d; want the release retried without relaying again", queue.released(), len(msg.sent()))
		}
	})
}

type failingOnceChatQueue struct{ fakeChatQueue }

func (q *failingOnceChatQueue) ReleaseQueued(ctx context.Context, id domain.SessionID) error {
	q.mu.Lock()
	failed := q.draft // reused as "already failed once"
	q.draft = true
	q.mu.Unlock()
	if !failed {
		return context.DeadlineExceeded
	}
	return q.fakeChatQueue.ReleaseQueued(ctx, id)
}

func (q *failingOnceChatQueue) HasComposerDraft(domain.SessionID) bool { return false }

func TestConflictLineCountsAgainstTheLimit(t *testing.T) {
	m, st, msg := newManager()
	m.dataDir = t.TempDir()
	rec := working("mer-1")
	rec.Metadata.WorkspacePath = t.TempDir()
	st.sessions["mer-1"] = rec
	// Large enough that the paste only fits once the conflict line is counted.
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", strings.Repeat("x", attachmentstore.AgentTextLimit-500))}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	got := msg.sent()
	if len(got) != 1 || !strings.HasPrefix(got[0], conflictFirst) || len(got[0]) > attachmentstore.AgentTextLimit {
		t.Fatalf("want one paste opening with the conflict line within the limit, got %d sends, %d chars", len(got), len(got[0]))
	}
}

// The reviewer's scenario: the agent was already told about the conflict, then
// waits on the user, then new review comments arrive. The comments are not
// urgent, so they wait instead of landing in the waiting prompt.
func TestDeliveredConflictDoesNotMakeLaterFeedbackUrgent(t *testing.T) {
	gate := WithUrgentNudgeGate(func(h domain.AgentHarness) bool { return h == "claude-code" })
	conflicting := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}

	t.Run("terminal", func(t *testing.T) {
		m, st, msg := newManager(gate)
		rec := working("mer-1")
		rec.Harness = "claude-code"
		st.sessions["mer-1"] = rec
		if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}
		if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "merge conflicts") {
			t.Fatalf("first send = %q, want the conflict", got)
		}
		rec.Activity.State = domain.ActivityWaitingInput
		st.sessions["mer-1"] = rec
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "first"), comment("2", "second")}
		if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}
		if got := msg.sent(); len(got) != 1 {
			t.Fatalf("comments reached a waiting agent: %q", got[1:])
		}
	})

	t.Run("chat", func(t *testing.T) {
		m, st, msg := newManager(gate)
		queue := &fakeChatQueue{}
		m.SetChatQueue(queue)
		rec := working("mer-1")
		rec.Mode, rec.Harness, rec.Activity.State = domain.SessionModeChat, "claude-code", domain.ActivityIdle
		st.sessions["mer-1"] = rec
		if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}
		if got := msg.sent(); len(got) != 1 || strings.HasPrefix(got[0], conflictFirst) {
			t.Fatalf("a lone conflict should go without the conflict-first line: %q", got)
		}
		releases := queue.released()
		rec.Activity.State = domain.ActivityWaitingInput
		st.sessions["mer-1"] = rec
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "first")}
		if err := m.ApplyPRObservation(ctx, "mer-1", conflicting); err != nil {
			t.Fatal(err)
		}
		if got := queue.released(); got != releases {
			t.Fatalf("a delivered conflict released the comment to a waiting agent (%d releases, want %d)", got, releases)
		}
	})
}

func TestConflictPRGoesFirstInAPaste(t *testing.T) {
	m, st, msg := newManager()
	m.SetBatchWindow(time.Hour)
	st.sessions["mer-1"] = working("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
	for _, o := range []ports.PRObservation{
		{Fetched: true, URL: "pr1", Number: 10},
		{Fetched: true, URL: "pr2", Number: 11, Mergeability: domain.MergeConflicting},
	} {
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.flushFeedback(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	got := msg.sent()
	if len(got) != 1 {
		t.Fatalf("sends = %q", got)
	}
	if items := batchItems(got); len(items) != 2 || !strings.Contains(items[0], "merge conflicts") {
		t.Fatalf("the conflict on PR #11 should open the paste: %q", items)
	}
}

func TestChatConflictGoesThroughAHeldDraft(t *testing.T) {
	m, st, _ := newManager()
	queue := &fakeChatQueue{draft: true}
	m.SetChatQueue(queue)
	rec := working("mer-1")
	rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityIdle
	st.sessions["mer-1"] = rec
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}); err != nil {
		t.Fatal(err)
	}
	if queue.released() != 1 {
		t.Fatal("a new conflict should not wait behind the user's draft")
	}
}

func TestBatchLeavesOutReviewFeedbackWhileAutoInjectIsOff(t *testing.T) {
	m, st, msg := newManager()
	rec := working("mer-1")
	rec.AutoInjectReview = false
	st.sessions["mer-1"] = rec
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
	o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing,
		Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	got := msg.sent()
	if len(got) != 1 || !strings.Contains(got[0], "boom") || strings.Contains(got[0], "fix this") {
		t.Fatalf("want the CI failure alone, got %q", got)
	}
}

// A PR's review items in one paste go as one block: comments grouped under the
// review they were submitted with, an AO pass's summary left out, and a closing
// count of the PR's open threads. Other items stay entries of their own, a
// comment-only review's body included, which so reaches the worker once.
func TestPasteGroupsAPRsReviewFeedbackUnderItsReviews(t *testing.T) {
	st := &aoRunStore{fakeStore: newFakeStore()}
	msg := &fakeMessenger{}
	m := New(st, msg)
	st.sessions["mer-1"] = working("mer-1")
	st.runs = []domain.ReviewRun{{ID: "run-1", SessionID: "mer-1", PRURL: "pr1", Status: domain.ReviewRunCompleted, GithubReviewID: "77"}}
	st.reviews["pr1"] = []domain.PullRequestReview{
		{ID: "PRR_ao", Author: "me", State: domain.ReviewChangesRequest, URL: "https://github.com/o/r/pull/1#pullrequestreview-77", Body: "Optional: rename x.", AutoInjectReview: true},
		{ID: "PRR_human", Author: "alice", State: domain.ReviewNone, URL: "https://github.com/o/r/pull/1#pullrequestreview-88", Body: "Human summary.", SubmittedAt: time.Now().Add(time.Hour), AutoInjectReview: true},
	}
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "c1", ThreadID: "T1", ReviewID: "77", Author: "me", File: "a.go", Line: 4, Body: "nil check", AutoInjectReview: true},
		{ID: "c2", ThreadID: "T2", ReviewID: "77", Author: "me", File: "a.go", Line: 9, Body: "close the file", AutoInjectReview: true},
		{ID: "c3", ThreadID: "T3", ReviewID: "88", Author: "alice", File: "b.go", Line: 2, Body: "typo", AutoInjectReview: true},
		{ID: "c4", ThreadID: "T4", Author: "bob", Body: "general remark", AutoInjectReview: true},
	}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Number: 1, Review: domain.ReviewChangesRequest, CI: domain.CIFailing,
		Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	got := msg.sent()
	if len(got) != 1 || !strings.HasPrefix(got[0], "3 updates on PR #1:") {
		t.Fatalf("want one paste with CI, the review block and the comment-only review, got %q", got)
	}
	ci, rest, _ := strings.Cut(got[0], "\n\n---\n\n")
	block, discussion, _ := strings.Cut(rest, "\n\n---\n\n")
	if !strings.Contains(ci, "boom") || !strings.HasPrefix(discussion, "A review comment from @alice is on PR #1.") {
		t.Fatalf("want CI, the review block, then the comment-only review:\n%s", got[0])
	}
	if strings.Count(got[0], "Human summary.") != 1 || !strings.Contains(discussion, "Review body:\nHuman summary.") {
		t.Fatalf("want the comment-only review's body once, in its own entry:\n%s", got[0])
	}
	if !strings.HasPrefix(block, "The following review feedback is on PR #1 as of just now: 1 changes-requested review(s) and 4 unresolved review comment(s).") {
		t.Fatalf("block opening:\n%s", block)
	}
	order := []string{
		"Review from @me (changes requested):",
		"1. a.go:4 (@me):\nnil check",
		"2. a.go:9 (@me):\nclose the file",
		"Review from @alice, submitted at",
		"3. b.go:2 (@alice):\ntypo",
		"Other review comments:",
		"4. (general) (@bob):\ngeneral remark",
		"4 unresolved review thread(s) are open on this PR. Address all of them, push once",
		"\nPR: pr1",
	}
	at := 0
	for _, want := range order {
		i := strings.Index(block[at:], want)
		if i < 0 {
			t.Fatalf("block missing %q after offset %d:\n%s", want, at, block)
		}
		at += i + len(want)
	}
	if strings.Contains(block, "Optional: rename x.") {
		t.Fatalf("block carried the AO review summary:\n%s", block)
	}

	// Every item was recorded as delivered: a second check sends nothing.
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if n := len(msg.sent()); n != 1 {
		t.Fatalf("second check re-sent feedback: %d sends", n)
	}
}

// A comment still eligible for injection does not carry the body of a parent
// review whose own delivery is off; the comment and the review header stay.
func TestPasteReviewBodyFollowsItsOwnDeliverySetting(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.reviews["pr1"] = []domain.PullRequestReview{{
		ID: "PRR_off", Author: "alice", State: domain.ReviewChangesRequest,
		URL: "https://github.com/o/r/pull/1#pullrequestreview-55", Body: "Body not to deliver.", AutoInjectReview: false,
	}}
	st.comments["pr1"] = []domain.PullRequestComment{
		{ID: "c1", ThreadID: "T1", ReviewID: "55", Author: "alice", File: "a.go", Line: 1, Body: "inline one", AutoInjectReview: true},
		{ID: "c2", ThreadID: "T2", ReviewID: "55", Author: "alice", File: "a.go", Line: 2, Body: "inline two", AutoInjectReview: true},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
		t.Fatal(err)
	}
	got := msg.sent()
	if len(got) != 1 {
		t.Fatalf("want one paste, got %q", got)
	}
	for _, want := range []string{"Review from @alice (changes requested):", "inline one", "inline two", "Thread ID: T2", "2 unresolved review thread(s)"} {
		if !strings.Contains(got[0], want) {
			t.Fatalf("paste missing %q:\n%s", want, got[0])
		}
	}
	if strings.Contains(got[0], "Body not to deliver.") {
		t.Fatalf("paste carried the body of a review with delivery off:\n%s", got[0])
	}
}
