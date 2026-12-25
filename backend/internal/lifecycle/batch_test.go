package lifecycle

import (
	"context"
	"errors"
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
	if items := batchItems(got); len(items) != 2 {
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

func exitedChat(id domain.SessionID) domain.SessionRecord {
	rec := working(id)
	rec.Mode = domain.SessionModeChat
	rec.Activity.State = domain.ActivityExited
	return rec
}

func wakeWith(st *fakeStore, calls *int, err error) func(context.Context, domain.SessionID) error {
	return func(_ context.Context, id domain.SessionID) error {
		*calls++
		if err != nil {
			return err
		}
		rec := st.sessions[id]
		rec.Activity.State = domain.ActivityIdle
		st.sessions[id] = rec
		return nil
	}
}

func TestReviewFeedbackWakesAnExitedChatAgent(t *testing.T) {
	failing := []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}
	requested := ports.PRObservation{Fetched: true, URL: "pr1", Review: domain.ReviewChangesRequest}
	summaryOnly := func(st *fakeStore) {
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", Review: domain.ReviewChangesRequest}}
		st.reviews["pr1"] = []domain.PullRequestReview{{ID: "r1", Author: "alice", State: domain.ReviewChangesRequest, Body: "rework this", AutoInjectReview: true}}
	}
	cases := []struct {
		name  string
		setup func(*fakeStore)
		rec   func(*domain.SessionRecord)
		obs   ports.PRObservation
		want  string
	}{
		{name: "inline thread", obs: requested, want: "fix this",
			setup: func(st *fakeStore) { st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")} }},
		{name: "thread started by the PR author's account", obs: requested, want: "fix this",
			setup: func(st *fakeStore) {
				st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", Author: "alice"}}
				st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
			}},
		{name: "summary without threads", obs: requested, want: "rework this", setup: summaryOnly},
		{name: "failing CI and a conflict only",
			obs: ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: failing, Mergeability: domain.MergeConflicting}},
		{name: "auto-inject off", obs: requested, setup: summaryOnly, rec: func(r *domain.SessionRecord) { r.AutoInjectReview = false }},
		{name: "terminated", obs: requested, setup: summaryOnly, rec: func(r *domain.SessionRecord) { r.IsTerminated = true }},
		{name: "terminal session", obs: requested, setup: summaryOnly, rec: func(r *domain.SessionRecord) { r.Mode = domain.SessionModeTUI }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, st, msg := newManager()
			rec := exitedChat("mer-1")
			if tc.rec != nil {
				tc.rec(&rec)
			}
			st.sessions["mer-1"] = rec
			if tc.setup != nil {
				tc.setup(st)
			}
			wakes := 0
			m.SetAgentWaker(wakeWith(st, &wakes, nil))
			for range 2 {
				if err := m.ApplyPRObservation(ctx, "mer-1", tc.obs); err != nil {
					t.Fatal(err)
				}
			}
			got := strings.Join(msg.sent(), "\n")
			if tc.want == "" {
				if wakes != 0 || got != "" {
					t.Fatalf("wakes = %d, sent %q; want the agent left alone", wakes, got)
				}
				return
			}
			if wakes != 1 || strings.Count(got, tc.want) != 1 {
				t.Fatalf("wakes = %d, sent %q; want one wake and the review once", wakes, got)
			}
		})
	}
}

func TestFailedWakeKeepsTheReviewAndStopsRetrying(t *testing.T) {
	m, st, msg := newManager()
	now := time.Now()
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = exitedChat("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
	wakes := 0
	m.SetAgentWaker(wakeWith(st, &wakes, errors.New("usage limited")))
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err == nil {
		t.Fatal("a failed wake should surface")
	}
	_ = m.flushFeedback(ctx, "mer-1")
	if wakes != 1 {
		t.Fatalf("wakes = %d, want no retry before the pause ends", wakes)
	}
	for range 2 * maxAgentWakes {
		now = now.Add(agentWakeRetryDelay)
		_ = m.flushFeedback(ctx, "mer-1")
	}
	if wakes != maxAgentWakes || len(msg.sent()) != 0 {
		t.Fatalf("wakes = %d, sent %q; want %d wakes and nothing sent", wakes, msg.sent(), maxAgentWakes)
	}

	if err := m.MarkSpawned(ctx, "mer-1", domain.SessionMetadata{}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for len(msg.sent()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "fix this") {
		t.Fatalf("resumed by hand: want the kept review, got %q", got)
	}
}

func TestStoppingAResumedAgentDoesNotWakeItForHeldReview(t *testing.T) {
	m, st, _ := newManager()
	now := time.Now()
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = exitedChat("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
	wakes := 0
	m.SetAgentWaker(wakeWith(st, &wakes, errors.New("usage limited")))
	_ = m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"})

	for _, state := range []domain.ActivityState{domain.ActivityWaitingInput, domain.ActivityExited} {
		rec := st.sessions["mer-1"]
		rec.Activity.State = state
		st.sessions["mer-1"] = rec
		now = now.Add(agentWakeRetryDelay)
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}
	}
	if wakes != 1 {
		t.Fatalf("wakes = %d, want none after the user stopped the agent", wakes)
	}
}

func TestReplayedObservationPreservesExhaustedWakeBudget(t *testing.T) {
	m, st, _ := newManager()
	now := time.Now()
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = exitedChat("mer-1")
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
	wakes := 0
	m.SetAgentWaker(wakeWith(st, &wakes, errors.New("usage limited")))

	_ = m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"})
	for range maxAgentWakes {
		now = now.Add(agentWakeRetryDelay)
		_ = m.flushFeedback(ctx, "mer-1")
	}
	if wakes != maxAgentWakes {
		t.Fatalf("wakes = %d, want %d", wakes, maxAgentWakes)
	}

	now = now.Add(agentWakeRetryDelay)
	ciObs := ports.PRObservation{
		Fetched: true,
		URL:     "pr1",
		CI:      domain.CIFailing,
		Checks:  []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", ciObs); err != nil {
		t.Fatalf("replayed observation returned unexpected err: %v", err)
	}
	if wakes != maxAgentWakes {
		t.Fatalf("replayed observation refilled budget: wakes = %d, want %d", wakes, maxAgentWakes)
	}

	st.comments["pr1"] = append(st.comments["pr1"], comment("2", "also fix that"))
	now = now.Add(agentWakeRetryDelay)
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err == nil {
		t.Fatal("new review feedback should attempt a fresh wake and surface its error")
	}
	if wakes != maxAgentWakes+1 {
		t.Fatalf("wakes = %d, want %d after new review comment", wakes, maxAgentWakes+1)
	}
}

func TestClosedOrResolvedPRDoesNotWakeOnRetry(t *testing.T) {
	t.Run("closed PR observation drops pending wake", func(t *testing.T) {
		m, st, _ := newManager()
		now := time.Now()
		m.clock = func() time.Time { return now }
		rec := exitedChat("mer-1")
		rec.TerminateOnPRMerge = false
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
		wakes := 0
		m.SetAgentWaker(wakeWith(st, &wakes, errors.New("usage limited")))

		_ = m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"})
		if wakes != 1 {
			t.Fatalf("wakes = %d, want 1", wakes)
		}
		st.prs["mer-1"][0].Closed = true
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Closed: true}); err != nil {
			t.Fatal(err)
		}
		now = now.Add(agentWakeRetryDelay)
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}
		if wakes != 1 {
			t.Fatalf("wakes = %d, want no retry after PR closed", wakes)
		}
	})

	t.Run("stored PR closed or thread resolved stops retry before observation", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			mutate func(*fakeStore)
		}{
			{name: "pr closed in store", mutate: func(st *fakeStore) { st.prs["mer-1"][0].Closed = true }},
			{name: "thread resolved in store", mutate: func(st *fakeStore) { st.comments["pr1"][0].Resolved = true }},
		} {
			t.Run(tc.name, func(t *testing.T) {
				m, st, _ := newManager()
				now := time.Now()
				m.clock = func() time.Time { return now }
				rec := exitedChat("mer-1")
				rec.TerminateOnPRMerge = false
				st.sessions["mer-1"] = rec
				st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
				st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
				wakes := 0
				m.SetAgentWaker(wakeWith(st, &wakes, errors.New("usage limited")))

				_ = m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"})
				tc.mutate(st)
				now = now.Add(agentWakeRetryDelay)
				if err := m.flushFeedback(ctx, "mer-1"); err != nil {
					t.Fatal(err)
				}
				if wakes != 1 {
					t.Fatalf("wakes = %d, want 1 (no retry once stale)", wakes)
				}
			})
		}
	})

	t.Run("reopened thread wakes again", func(t *testing.T) {
		for _, viaObs := range []bool{false, true} {
			name := "via stale retry"
			if viaObs {
				name = "via resolved observation"
			}
			t.Run(name, func(t *testing.T) {
				m, st, msg := newManager()
				now := time.Now()
				m.clock = func() time.Time { return now }
				st.sessions["mer-1"] = exitedChat("mer-1")
				st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
				st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
				wakes := 0
				wakeErr := errors.New("usage limited")
				m.SetAgentWaker(func(_ context.Context, id domain.SessionID) error {
					wakes++
					if wakeErr != nil {
						return wakeErr
					}
					rec := st.sessions[id]
					rec.Activity.State = domain.ActivityIdle
					st.sessions[id] = rec
					return nil
				})

				_ = m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"})
				st.comments["pr1"][0].Resolved = true
				now = now.Add(agentWakeRetryDelay)
				if viaObs {
					if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
						t.Fatal(err)
					}
				} else if err := m.flushFeedback(ctx, "mer-1"); err != nil {
					t.Fatal(err)
				}

				wakeErr = nil
				st.comments["pr1"][0].Resolved = false
				now = now.Add(agentWakeRetryDelay)
				if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
					t.Fatal(err)
				}
				if wakes != 2 {
					t.Fatalf("wakes = %d, want 2 after thread reopened", wakes)
				}
				if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "fix this") {
					t.Fatalf("reopened thread: want review delivered, got %q", got)
				}
			})
		}
	})
}

func TestHeldReviewBeforeExitDoesNotWakeOnCIUpdateAndDeliversOnResume(t *testing.T) {
	m, st, msg := newManager()
	rec := working("mer-1")
	rec.Mode = domain.SessionModeChat
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["mer-1"] = rec
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
	wakes := 0
	m.SetAgentWaker(wakeWith(st, &wakes, nil))

	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
		t.Fatal(err)
	}
	if wakes != 0 || len(msg.sent()) != 0 {
		t.Fatalf("while waiting input: wakes = %d, sent = %q; want held", wakes, msg.sent())
	}

	rec.Activity.State = domain.ActivityExited
	st.sessions["mer-1"] = rec
	ciObs := ports.PRObservation{
		Fetched: true,
		URL:     "pr1",
		CI:      domain.CIFailing,
		Checks:  []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", ciObs); err != nil {
		t.Fatal(err)
	}
	if wakes != 0 || len(msg.sent()) != 0 {
		t.Fatalf("after exit + CI update: wakes = %d, sent = %q; want no wake", wakes, msg.sent())
	}

	rec.Activity.State = domain.ActivityIdle
	st.sessions["mer-1"] = rec
	if err := m.flushFeedback(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if wakes != 0 {
		t.Fatalf("manual resume triggered wake: wakes = %d", wakes)
	}
	if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "fix this") {
		t.Fatalf("manual resume: want held review delivered, got %q", got)
	}
}

type wakeHookStore struct {
	*fakeStore
	listCommentsErr error
	onListComments  func()
	afterGetSession func(domain.SessionRecord)
}

func (s *wakeHookStore) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, ok, err := s.fakeStore.GetSession(ctx, id)
	if err == nil && ok && s.afterGetSession != nil {
		fn := s.afterGetSession
		s.afterGetSession = nil
		fn(rec)
	}
	return rec, ok, err
}

func (s *wakeHookStore) ListPRComments(ctx context.Context, prURL string) ([]domain.PullRequestComment, error) {
	if s.onListComments != nil {
		fn := s.onListComments
		s.onListComments = nil
		fn()
	}
	if s.listCommentsErr != nil {
		return nil, s.listCommentsErr
	}
	return s.fakeStore.ListPRComments(ctx, prURL)
}

func stopBatchTimer(t *testing.T, m *Manager, id domain.SessionID) {
	t.Helper()
	t.Cleanup(func() {
		m.batch.mu.Lock()
		if sb := m.batch.sessions[id]; sb != nil && sb.timer != nil {
			sb.timer.Stop()
		}
		m.batch.mu.Unlock()
	})
}

func TestWakeForReviewGuardsConcurrentUpdatesAndReadErrors(t *testing.T) {
	t.Run("concurrent review during stale check stays armed", func(t *testing.T) {
		m, st, msg := newManager()
		hs := &wakeHookStore{fakeStore: st}
		m.store = hs
		now := time.Now()
		m.clock = func() time.Time { return now }
		m.SetBatchWindow(time.Hour)
		stopBatchTimer(t, m, "mer-1")

		st.sessions["mer-1"] = exitedChat("mer-1")
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "old thread")}
		wakes := 0
		wakeErr := errors.New("usage limited")
		m.SetAgentWaker(func(_ context.Context, id domain.SessionID) error {
			wakes++
			if wakeErr != nil {
				return wakeErr
			}
			rec := st.sessions[id]
			rec.Activity.State = domain.ActivityIdle
			st.sessions[id] = rec
			return nil
		})

		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
			t.Fatal(err)
		}
		if err := m.flushFeedback(ctx, "mer-1"); err == nil {
			t.Fatal("first wake should fail")
		}

		st.comments["pr1"][0].Resolved = true
		hs.onListComments = func() {
			st.comments["pr1"] = append(st.comments["pr1"], comment("2", "new thread"))
			if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
				t.Errorf("concurrent ApplyPRObservation: %v", err)
			}
		}
		now = now.Add(agentWakeRetryDelay)
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}

		wakeErr = nil
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}
		if wakes != 2 {
			t.Fatalf("wakes = %d, want 2 (new thread woke agent)", wakes)
		}
		if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "new thread") {
			t.Fatalf("want new thread delivered, got %q", got)
		}
	})

	t.Run("transient read error reschedules retry without using wake budget", func(t *testing.T) {
		m, st, msg := newManager()
		hs := &wakeHookStore{fakeStore: st}
		m.store = hs
		now := time.Now()
		m.clock = func() time.Time { return now }
		m.SetBatchWindow(time.Hour)
		stopBatchTimer(t, m, "mer-1")

		st.sessions["mer-1"] = exitedChat("mer-1")
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "fix this")}
		wakes := 0
		wakeErr := errors.New("usage limited")
		m.SetAgentWaker(func(_ context.Context, id domain.SessionID) error {
			wakes++
			if wakeErr != nil {
				return wakeErr
			}
			rec := st.sessions[id]
			rec.Activity.State = domain.ActivityIdle
			st.sessions[id] = rec
			return nil
		})

		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
			t.Fatal(err)
		}
		if err := m.flushFeedback(ctx, "mer-1"); err == nil {
			t.Fatal("first wake should fail")
		}

		m.batch.mu.Lock()
		sb := m.batch.sessions["mer-1"]
		sb.due = time.Time{}
		m.batch.mu.Unlock()
		hs.listCommentsErr = errors.New("sqlite busy")
		now = now.Add(agentWakeRetryDelay)
		if err := m.flushFeedback(ctx, "mer-1"); err == nil {
			t.Fatal("transient validation read error should surface")
		}
		m.batch.mu.Lock()
		gotWakes, gotDue := sb.wakes, sb.due
		m.batch.mu.Unlock()
		if wakes != 1 || gotWakes != 1 {
			t.Fatalf("wakes = %d, sb.wakes = %d; want 1 (read error must not spend budget)", wakes, gotWakes)
		}
		if gotDue.IsZero() {
			t.Fatal("expected retry flush to be rescheduled after transient read error")
		}

		hs.listCommentsErr = nil
		wakeErr = nil
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}
		if wakes != 2 {
			t.Fatalf("wakes = %d, want 2 after read error clears", wakes)
		}
		if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "fix this") {
			t.Fatalf("want review delivered after read error clears, got %q", got)
		}
	})

	t.Run("earlier idle snapshot does not clear a newer wake arm", func(t *testing.T) {
		m, st, msg := newManager()
		hs := &wakeHookStore{fakeStore: st}
		m.store = hs
		m.SetBatchWindow(time.Hour)
		stopBatchTimer(t, m, "mer-1")

		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityIdle
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
		wakes := 0
		m.SetAgentWaker(wakeWith(st, &wakes, nil))

		hs.afterGetSession = func(domain.SessionRecord) {
			st.sessions["mer-1"] = exitedChat("mer-1")
			st.comments["pr1"] = []domain.PullRequestComment{comment("1", "arrived after exit")}
			if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
				t.Errorf("concurrent ApplyPRObservation: %v", err)
			}
		}
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}
		if wakes != 1 {
			t.Fatalf("wakes = %d, want 1", wakes)
		}
		if got := msg.sent(); len(got) != 1 || !strings.Contains(got[0], "arrived after exit") {
			t.Fatalf("want feedback delivered after wake, got %q", got)
		}
	})

	t.Run("failed wake from an older generation does not spend a newer wake budget", func(t *testing.T) {
		m, st, _ := newManager()
		now := time.Now()
		m.clock = func() time.Time { return now }
		m.SetBatchWindow(time.Hour)
		stopBatchTimer(t, m, "mer-1")

		st.sessions["mer-1"] = exitedChat("mer-1")
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
		st.comments["pr1"] = []domain.PullRequestComment{comment("1", "old review")}
		wakes := 0
		m.SetAgentWaker(func(_ context.Context, _ domain.SessionID) error {
			wakes++
			if wakes == 1 {
				st.comments["pr1"] = append(st.comments["pr1"], comment("2", "newer review"))
				if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
					t.Errorf("concurrent ApplyPRObservation: %v", err)
				}
			}
			return errors.New("usage limited")
		})

		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
			t.Fatal(err)
		}
		if err := m.flushFeedback(ctx, "mer-1"); err == nil {
			t.Fatal("first wake should fail")
		}
		m.batch.mu.Lock()
		sb := m.batch.sessions["mer-1"]
		gotWakes, gotAfter := sb.wakes, sb.wakeAfter
		m.batch.mu.Unlock()
		if gotWakes != 0 || !gotAfter.IsZero() {
			t.Fatalf("new generation bookkeeping tainted: wakes = %d, wakeAfter = %v; want 0 and zero", gotWakes, gotAfter)
		}
	})

	t.Run("closing wake-triggering PR does not wake agent for older held PR", func(t *testing.T) {
		m, st, msg := newManager()
		now := time.Now().UTC()
		m.clock = func() time.Time { return now }
		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityWaitingInput
		rec.TerminateOnPRMerge = false
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{
			{URL: "prA", SessionID: "mer-1"},
			{URL: "prB", SessionID: "mer-1"},
		}
		st.comments["prA"] = []domain.PullRequestComment{comment("1", "held before exit")}
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "prA"}); err != nil {
			t.Fatal(err)
		}

		// Agent exits with prA's held review still in the batch; prB gets a fresh review after exit.
		rec.Activity.State = domain.ActivityExited
		st.sessions["mer-1"] = rec
		st.comments["prB"] = []domain.PullRequestComment{comment("2", "fresh after exit")}
		wakes := 0
		wakeErr := errors.New("usage limited")
		m.SetAgentWaker(func(_ context.Context, id domain.SessionID) error {
			wakes++
			if wakeErr != nil {
				return wakeErr
			}
			r := st.sessions[id]
			r.Activity.State = domain.ActivityIdle
			st.sessions[id] = r
			return nil
		})
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "prB"}); err == nil {
			t.Fatal("first wake failure should surface")
		}
		if wakes != 1 {
			t.Fatalf("wakes = %d, want 1", wakes)
		}

		// prB closes before retry: prA's older held review must not wake the stopped agent.
		wakeErr = nil
		st.prs["mer-1"][1].Closed = true
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "prB", Closed: true}); err != nil {
			t.Fatal(err)
		}
		now = now.Add(agentWakeRetryDelay)
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}
		if wakes != 1 || len(msg.sent()) != 0 {
			t.Fatalf("wakes = %d, sent = %q; closing prB must not wake agent for held prA review", wakes, msg.sent())
		}
	})

	t.Run("comment-only discussion review wakes exited agent and stops on PR close", func(t *testing.T) {
		m, st, msg := newManager()
		now := time.Now().UTC()
		m.clock = func() time.Time { return now }
		rec := exitedChat("mer-1")
		rec.CreatedAt = now.Add(-time.Hour)
		rec.TerminateOnPRMerge = false
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1"}}
		// Prime the PR's discussion cutoff before the review arrives.
		wakes := 0
		wakeErr := errors.New("usage limited")
		m.SetAgentWaker(func(_ context.Context, id domain.SessionID) error {
			wakes++
			if wakeErr != nil {
				return wakeErr
			}
			r := st.sessions[id]
			r.Activity.State = domain.ActivityIdle
			st.sessions[id] = r
			return nil
		})
		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Minute)
		st.reviews["pr1"] = []domain.PullRequestReview{{
			ID:               "r-comment",
			Author:           "alice",
			State:            domain.ReviewNone,
			Body:             "please rename this helper",
			SubmittedAt:      now,
			AutoInjectReview: true,
		}}

		if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1"}); err == nil {
			t.Fatal("failed wake for comment-only review should surface")
		}
		if wakes != 1 {
			t.Fatalf("wakes = %d, want 1", wakes)
		}

		// Closing the PR in the store stops retries even for multi-colon discussion keys.
		st.prs["mer-1"][0].Closed = true
		now = now.Add(agentWakeRetryDelay)
		if err := m.flushFeedback(ctx, "mer-1"); err != nil {
			t.Fatal(err)
		}
		if wakes != 1 || len(msg.sent()) != 0 {
			t.Fatalf("wakes = %d, sent = %q; want no retry after PR closed", wakes, msg.sent())
		}
	})
}
