package lifecycle

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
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

func TestSweepWaitsAfterACombinedPaste(t *testing.T) {
	m, st, msg := newManager()
	f := &sweepFixture{m: m, st: st, msg: msg, now: time.Date(2026, 12, 28, 15, 0, 0, 0, time.UTC)}
	m.clock = func() time.Time { return f.now }
	m.SetBatchWindow(time.Hour)
	st.sessions["mer-1"] = working("mer-1")
	st.prs["mer-1"] = []domain.PullRequest{openPR("head-1")}
	st.comments["pr1"] = []domain.PullRequestComment{comment("1", "finding one")}
	o := ports.PRObservation{Fetched: true, URL: "pr1", Number: 7, CI: domain.CIFailing, Checks: []ports.PRCheckObservation{
		{Name: "build", CommitHash: "head-1", Status: domain.PRCheckFailed, URL: "https://ci/run/1"},
	}}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if err := m.flushFeedback(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if got := msg.sent(); len(got) != 1 || !strings.HasPrefix(got[0], "2 updates on ") {
		t.Fatalf("want one combined paste, got %q", got)
	}
	st.sessions["mer-1"] = withActivity(st.sessions["mer-1"], domain.ActivityIdle)
	f.now = f.now.Add(time.Minute)
	f.sweep(t)
	if got := msg.sent(); len(got) != 1 {
		t.Fatalf("reminded a minute after the paste: %q", got[1:])
	}
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if got := msg.sent(); len(got) != 2 || !strings.Contains(got[1], "finding one") {
		t.Fatalf("want one reminder after followUpAfter, got %q", got)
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

func TestHeldTerminalFeedbackSkipsPRsClosedSince(t *testing.T) {
	m, st, msg := newManager()
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{{URL: "closed"}, {URL: "merged"}, {URL: "open"}}
	for _, url := range []string{"closed", "merged", "open"} {
		o := ports.PRObservation{Fetched: true, URL: url, CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build-" + url, CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
	}
	if got := msg.sent(); len(got) != 0 {
		t.Fatalf("an agent waiting on the user got %q", got)
	}
	watch := pendingNudge{key: "sub:closed:w1", sig: "w1", msg: "your watched PR closed"}
	st.prs["mer-1"][0].Closed, st.prs["mer-1"][1].Merged = true, true
	m.batch.mu.Lock()
	m.batch.sessions["mer-1"].prs[0].nudges = append(m.batch.sessions["mer-1"].prs[0].nudges, watch)
	m.batch.mu.Unlock()
	rec.Activity.State = domain.ActivityActive
	st.sessions["mer-1"] = rec
	if err := m.flushFeedback(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	got := strings.Join(msg.sent(), "\n")
	if strings.Contains(got, "build-closed") || strings.Contains(got, "build-merged") {
		t.Fatalf("asked to fix a PR that is no longer open:\n%s", got)
	}
	if !strings.Contains(got, "build-open") || !strings.Contains(got, watch.msg) {
		t.Fatalf("the open PR's failure and the watch must still go:\n%s", got)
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

	t.Run("an unconfirmed single paste counts as delivered while Background CI is on", func(t *testing.T) {
		m, st, msg := newManager()
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		st.sessions["mer-1"] = working("mer-1")
		o := ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}}}
		for _, err := range []error{ports.ErrDeliveryUnconfirmed, nil} {
			msg.err = err
			if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
				t.Fatal(err)
			}
		}
		if got := msg.sent(); len(got) != 0 {
			t.Fatalf("the unconfirmed nudge was pasted again: %q", got)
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

type fakeSteerChatQueue struct {
	fakeChatQueue
	msg     *fakeMessenger
	steered bool
	err     error
	calls   int
	claimed int
	// during runs after the claim, before the steer returns.
	during func(claimed []string)
}

func (*fakeSteerChatQueue) CanSteerCI(context.Context, domain.SessionID) bool { return true }

func (q *fakeSteerChatQueue) SteerQueuedCI(_ context.Context, _ domain.SessionID, before func([]string) bool) (bool, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.calls++
	if !q.steered {
		return false, q.err
	}
	q.msg.mu.Lock()
	claimed := slices.Clone(q.msg.clientIDs[q.claimed:])
	q.claimed = len(q.msg.clientIDs)
	q.msg.mu.Unlock()
	if !before(claimed) {
		return false, nil
	}
	if q.during != nil {
		q.during(claimed)
	}
	return true, q.err
}

func (q *fakeSteerChatQueue) steerCalls() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.calls
}

func TestChatCISteersActiveTurnAndFallsBackToQueue(t *testing.T) {
	for _, tc := range []struct {
		name         string
		steered      bool
		steerErr     error
		wantSteers   int
		wantReleases int
	}{
		{"steered active turn", true, nil, 1, 0},
		{"refused falls back to queue", false, nil, 1, 1},
		{"accepted steer with record error skips queue release", true, context.Canceled, 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, msg := newManager()
			queue := &fakeSteerChatQueue{msg: msg, steered: tc.steered, err: tc.steerErr}
			m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
			m.SetChatQueue(queue)
			rec := working("mer-1")
			rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
			st.sessions["mer-1"] = rec
			st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing}}
			o := ports.PRObservation{
				Fetched: true, URL: "pr1", CI: domain.CIFailing,
				Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
			}
			if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
				t.Fatal(err)
			}
			if queue.steerCalls() != tc.wantSteers || queue.released() != tc.wantReleases {
				t.Fatalf("steers=%d releases=%d, want %d/%d", queue.steerCalls(), queue.released(), tc.wantSteers, tc.wantReleases)
			}
		})
	}
}

func TestCISteerCoalesceWindowSurvivesActiveToolSignals(t *testing.T) {
	m, st, msg := newManager()
	queue := &fakeSteerChatQueue{msg: msg, steered: true}
	m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
	m.SetChatQueue(queue)
	m.SetBatchWindow(10 * time.Millisecond)
	m.SetCISteerWindow(time.Hour)

	rec := working("mer-1")
	rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
	st.sessions["mer-1"] = rec

	o := ports.PRObservation{
		Fetched: true, URL: "pr1", CI: domain.CIFailing,
		Checks: []ports.PRCheckObservation{{Name: "lint", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "unused"}},
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	_ = m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: time.Now()})
	time.Sleep(40 * time.Millisecond)
	if queue.steerCalls() != 0 {
		t.Fatalf("mid-turn active signal cut short the CI coalesce window: steers=%d", queue.steerCalls())
	}

	rec.Activity.State = domain.ActivityIdle
	st.sessions["mer-1"] = rec
	_ = m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: domain.ActivityIdle, Timestamp: time.Now()})
	deadline := time.Now().Add(2 * time.Second)
	for queue.released() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if queue.released() != 1 {
		t.Fatalf("turning idle should flush coalesced CI promptly; releases=%d", queue.released())
	}
}

func TestVerifySteeredCISendsOneFollowUpWhenUnpushedAndSkipsWhenPushed(t *testing.T) {
	setup := func(preSHA, postSHA string, postCI domain.CIState) ([]string, *Manager, *fakeMessenger, string) {
		m, st, msg := newManager()
		queue := &fakeSteerChatQueue{msg: msg, steered: true}
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(queue)
		curSHA := preSHA
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return curSHA }

		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		rec.Metadata.WorkspacePath = "/tmp/wt"
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, SourceBranch: "feat/x"}}

		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		m.ciSteer.mu.Lock()
		var clientID string
		for id := range m.ciSteer.pending {
			clientID = id
		}
		m.ciSteer.mu.Unlock()
		if clientID == "" {
			t.Fatal("expected pre-steer CI snapshot to be recorded")
		}

		curSHA = postSHA
		rec.Activity.State = domain.ActivityIdle
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: postCI, SourceBranch: "feat/x"}}
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		return msg.sent()[before:], m, msg, clientID
	}

	t.Run("unpushed failing CI triggers exactly one follow-up", func(t *testing.T) {
		got, m, msg, clientID := setup("sha-1", "sha-1", domain.CIFailing)
		if len(got) != 1 || !strings.Contains(got[0], "Follow-up:") || !strings.Contains(got[0], "boom") {
			t.Fatalf("follow-up = %q, want one CI follow-up", got)
		}
		// Re-arming the same snapshot must not loop past the single fallback cap.
		m.ciSteer.mu.Lock()
		m.ciSteer.pending[clientID] = steeredCISnapshot{
			prURL: "pr1", key: "ci:pr1", sig: m.react.seen["ci:pr1"], msg: "CI failed",
			sourceBranch: "feat/x", preRemoteSHA: "sha-1", steeredAt: time.Now(),
		}
		m.ciSteer.mu.Unlock()
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		if len(msg.sent()) != before {
			t.Fatalf("duplicate follow-up sent: %d extra", len(msg.sent())-before)
		}
	})

	t.Run("pushed commit skips follow-up", func(t *testing.T) {
		got, _, _, _ := setup("sha-1", "sha-2", domain.CIFailing)
		if len(got) != 0 {
			t.Fatalf("pushed commit should skip follow-up, got %q", got)
		}
	})

	t.Run("stale passing CI skips follow-up", func(t *testing.T) {
		got, _, _, _ := setup("sha-1", "sha-1", domain.CIPassing)
		if len(got) != 0 {
			t.Fatalf("passing CI should skip follow-up, got %q", got)
		}
	})

	t.Run("disabled auto-inject CI skips follow-up", func(t *testing.T) {
		m, st, msg := newManager()
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true})
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "sha-1" }
		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		rec.Metadata.WorkspacePath = "/tmp/wt"
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, SourceBranch: "feat/x"}}
		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		m.ciSteer.mu.Lock()
		var clientID string
		for id := range m.ciSteer.pending {
			clientID = id
		}
		m.ciSteer.mu.Unlock()
		st.prPolicies["pr1"] = false
		rec.Activity.State = domain.ActivityIdle
		st.sessions["mer-1"] = rec
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		if len(msg.sent()) != before {
			t.Fatalf("disabled AutoInjectCI should skip follow-up, got %q", msg.sent()[before:])
		}
	})

	t.Run("superseded failure snapshot skips follow-up when check clears on same commit", func(t *testing.T) {
		m, st, msg := newManager()
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true})
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "sha-1" }
		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		rec.Metadata.WorkspacePath = "/tmp/wt"
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, HeadSHA: "c1", SourceBranch: "feat/x"}}
		st.checks["pr1"] = []domain.PullRequestCheck{
			{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/build-1", LogTail: "boom"},
		}
		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/build-1", LogTail: "boom"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		m.ciSteer.mu.Lock()
		var clientID string
		for id := range m.ciSteer.pending {
			clientID = id
		}
		m.ciSteer.mu.Unlock()
		st.checks["pr1"] = []domain.PullRequestCheck{
			{Name: "build", CommitHash: "c1", Status: domain.PRCheckPassed, URL: "https://ci/build-2"},
			{Name: "lint", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/lint-1", LogTail: "lint err"},
		}
		rec.Activity.State = domain.ActivityIdle
		st.sessions["mer-1"] = rec
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		if len(msg.sent()) != before {
			t.Fatalf("superseded failure snapshot should skip follow-up, got %q", msg.sent()[before:])
		}
	})

	t.Run("unchanged failing check on same commit stays eligible for follow-up", func(t *testing.T) {
		m, st, msg := newManager()
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true})
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "sha-1" }
		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		rec.Metadata.WorkspacePath = "/tmp/wt"
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, HeadSHA: "c1", SourceBranch: "feat/x"}}
		st.checks["pr1"] = []domain.PullRequestCheck{
			{Name: "unit", CommitHash: "c1", Status: domain.PRCheckPassed, URL: "https://ci/unit-1"},
			{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/build-1", LogTail: "boom"},
		}
		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/build-1", LogTail: "boom"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		m.ciSteer.mu.Lock()
		var clientID string
		for id := range m.ciSteer.pending {
			clientID = id
		}
		m.ciSteer.mu.Unlock()
		rec.Activity.State = domain.ActivityIdle
		st.sessions["mer-1"] = rec
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		got := msg.sent()[before:]
		if len(got) != 1 || !strings.Contains(got[0], "Follow-up:") || !strings.Contains(got[0], "boom") {
			t.Fatalf("unchanged failure follow-up = %q, want one CI follow-up", got)
		}
	})

	t.Run("superseded check with control bytes in log tail still skips follow-up", func(t *testing.T) {
		m, st, msg := newManager()
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true})
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "sha-1" }
		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		rec.Metadata.WorkspacePath = "/tmp/wt"
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, HeadSHA: "c1", SourceBranch: "feat/x"}}
		st.checks["pr1"] = []domain.PullRequestCheck{
			{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/build-1", LogTail: "a\x01b\x00c"},
		}
		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/build-1", LogTail: "a\x01b\x00c"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		m.ciSteer.mu.Lock()
		var clientID string
		for id := range m.ciSteer.pending {
			clientID = id
		}
		m.ciSteer.mu.Unlock()
		st.checks["pr1"] = []domain.PullRequestCheck{
			{Name: "build", CommitHash: "c1", Status: domain.PRCheckPassed, URL: "https://ci/build-2"},
			{Name: "lint", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/lint-1", LogTail: "lint err"},
		}
		rec.Activity.State = domain.ActivityIdle
		st.sessions["mer-1"] = rec
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		if len(msg.sent()) != before {
			t.Fatalf("superseded failure with control bytes in log tail should skip follow-up, got %q", msg.sent()[before:])
		}
	})

	t.Run("extra optional failed check and collapsed same-name checks stay eligible", func(t *testing.T) {
		m, st, msg := newManager()
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(&fakeSteerChatQueue{msg: msg, steered: true})
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "sha-1" }
		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		rec.Metadata.WorkspacePath = "/tmp/wt"
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, HeadSHA: "c1", SourceBranch: "feat/x"}}
		st.checks["pr1"] = []domain.PullRequestCheck{
			{Name: "lint", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/lint-2", LogTail: "lint 2"},
			{Name: "optional-e2e", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/opt-1", LogTail: "allowed"},
		}
		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{
				{Name: "lint", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/lint-1", LogTail: "lint 1"},
				{Name: "lint", CommitHash: "c1", Status: domain.PRCheckFailed, URL: "https://ci/lint-2", LogTail: "lint 2"},
			},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		m.ciSteer.mu.Lock()
		var clientID string
		for id := range m.ciSteer.pending {
			clientID = id
		}
		m.ciSteer.mu.Unlock()
		rec.Activity.State = domain.ActivityIdle
		st.sessions["mer-1"] = rec
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		got := msg.sent()[before:]
		if len(got) != 1 || !strings.Contains(got[0], "Follow-up:") {
			t.Fatalf("optional + collapsed same-name failure follow-up = %q, want one follow-up", got)
		}
	})
}

func TestChatCIUncertainSteerErrorKeepsSnapshotAndReArmsWithoutSnapshot(t *testing.T) {
	t.Run("keeps snapshot for post-turn verification when upstream SHA exists", func(t *testing.T) {
		m, st, msg := newManager()
		queue := &fakeSteerChatQueue{msg: msg, steered: true, err: context.DeadlineExceeded}
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(queue)
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "sha-1" }

		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		rec.Metadata.WorkspacePath = "/tmp/wt"
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, SourceBranch: "feat/x"}}

		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		if queue.released() != 0 {
			t.Fatalf("uncertain steer should not fall back to ReleaseQueued; releases=%d", queue.released())
		}
		m.ciSteer.mu.Lock()
		var clientID string
		for id := range m.ciSteer.pending {
			clientID = id
		}
		m.ciSteer.mu.Unlock()
		if clientID == "" {
			t.Fatal("expected pre-steer snapshot to remain armed after uncertain steer error")
		}

		rec.Activity.State = domain.ActivityIdle
		st.sessions["mer-1"] = rec
		before := len(msg.sent())
		m.VerifySteeredCI(ctx, "mer-1", []string{clientID})
		got := msg.sent()[before:]
		if len(got) != 1 || !strings.Contains(got[0], "Follow-up:") {
			t.Fatalf("follow-up after uncertain steer = %q, want one follow-up", got)
		}
	})

	t.Run("re-arms dedup when no upstream SHA exists to cover uncertain steer", func(t *testing.T) {
		m, st, msg := newManager()
		queue := &fakeSteerChatQueue{msg: msg, steered: true, err: context.DeadlineExceeded}
		m.SetBackgroundCIEnabled(func(context.Context) bool { return true })
		m.SetChatQueue(queue)
		m.ciSteer.remoteSHA = func(context.Context, string, string) string { return "" }

		rec := working("mer-1")
		rec.Mode, rec.Activity.State = domain.SessionModeChat, domain.ActivityActive
		st.sessions["mer-1"] = rec
		st.prs["mer-1"] = []domain.PullRequest{{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, SourceBranch: "feat/x"}}

		o := ports.PRObservation{
			Fetched: true, URL: "pr1", CI: domain.CIFailing,
			Checks: []ports.PRCheckObservation{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed, LogTail: "boom"}},
		}
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
		if queue.released() != 0 {
			t.Fatalf("uncertain steer should not fall back to ReleaseQueued; releases=%d", queue.released())
		}
		m.react.mu.Lock()
		_, stillSeen := m.react.seen["ci:pr1"]
		m.react.mu.Unlock()
		if stillSeen {
			t.Fatal("expected dedup signature to be re-armed when uncertain steer has no pre-steer snapshot")
		}
	})
}

func TestClaimedCIGoesBackToTheQueueWhenTheFailureNoLongerStands(t *testing.T) {
	failing := domain.PullRequest{URL: "pr1", SessionID: "mer-1", CI: domain.CIFailing, HeadSHA: "c1"}
	for name, change := range map[string]func(*fakeStore){
		"new head":           func(st *fakeStore) { st.prs["mer-1"][0].HeadSHA = "c2" },
		"check rerun passed": func(st *fakeStore) { st.checks["pr1"][0].Status = domain.PRCheckPassed },
		"checks unreadable":  func(st *fakeStore) { st.listChecksErr = context.DeadlineExceeded },
		"auto-inject off":    func(st *fakeStore) { st.prPolicies["pr1"] = false },
	} {
		t.Run(name, func(t *testing.T) {
			m, st, _ := newManager()
			st.prs["mer-1"] = []domain.PullRequest{failing}
			st.checks["pr1"] = []domain.PullRequestCheck{{Name: "build", CommitHash: "c1", Status: domain.PRCheckFailed}}
			candidate := steeredCICandidate{
				clientID: sendOnceNudgeClientID("ci:pr1", "sig"), prURL: "pr1", key: "ci:pr1",
				checks: []ciCheckRef{{name: "build", commitHash: "c1"}},
			}
			if !m.ciStillSteerable(ctx, "mer-1", candidate) {
				t.Fatal("a standing failure must be steerable")
			}
			change(st)
			if m.ciStillSteerable(ctx, "mer-1", candidate) {
				t.Fatal("a failure that no longer stands was steered")
			}
		})
	}
}
