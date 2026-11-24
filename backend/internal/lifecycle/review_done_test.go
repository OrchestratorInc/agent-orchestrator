package lifecycle

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// noticeStore adds the durable "review done" queue to the lifecycle fake.
type noticeStore struct {
	*fakeStore
	runs []domain.ReviewRun
}

func (s *noticeStore) ListPendingReviewRunNotices(_ context.Context, id domain.SessionID) ([]domain.ReviewRun, error) {
	var out []domain.ReviewRun
	for _, run := range s.runs {
		if run.RequesterSessionID == id && run.WorkerNotice == domain.ReviewWorkerNoticePending && run.WorkerNoticeAttempts < domain.ReviewWorkerNoticeMaxAttempts {
			out = append(out, run)
		}
	}
	return out, nil
}

func (s *noticeStore) ListSessionsWithPendingReviewRunNotices(context.Context) ([]domain.SessionID, error) {
	seen := map[domain.SessionID]bool{}
	var out []domain.SessionID
	for _, run := range s.runs {
		if run.WorkerNotice == domain.ReviewWorkerNoticePending && run.WorkerNoticeAttempts < domain.ReviewWorkerNoticeMaxAttempts && !seen[run.RequesterSessionID] {
			seen[run.RequesterSessionID] = true
			out = append(out, run.RequesterSessionID)
		}
	}
	return out, nil
}

func (s *noticeStore) MarkReviewRunNoticeSent(_ context.Context, id string) (bool, error) {
	for i := range s.runs {
		if s.runs[i].ID == id && s.runs[i].WorkerNotice == domain.ReviewWorkerNoticePending {
			s.runs[i].WorkerNotice = domain.ReviewWorkerNoticeSent
			return true, nil
		}
	}
	return false, nil
}

func (s *noticeStore) RecordReviewRunNoticeFailure(_ context.Context, id, sendErr string, at time.Time) (bool, error) {
	for i := range s.runs {
		if s.runs[i].ID == id && s.runs[i].WorkerNotice == domain.ReviewWorkerNoticePending {
			s.runs[i].WorkerNoticeAttempts++
			s.runs[i].WorkerNoticeError = sendErr
			s.runs[i].WorkerNoticeAttemptedAt = &at
			return true, nil
		}
	}
	return false, nil
}

func (s *noticeStore) run(id string) domain.ReviewRun {
	for _, run := range s.runs {
		if run.ID == id {
			return run
		}
	}
	return domain.ReviewRun{}
}

func (s *noticeStore) notice(id string) domain.ReviewWorkerNotice {
	for _, run := range s.runs {
		if run.ID == id {
			return run.WorkerNotice
		}
	}
	return ""
}

const donePR = "https://github.com/o/r/pull/7"

func newNoticeManager(t *testing.T) (*Manager, *noticeStore, *fakeMessenger) {
	t.Helper()
	st := &noticeStore{fakeStore: newFakeStore()}
	msg := &fakeMessenger{}
	m := New(st, msg)
	st.sessions["w-1"] = working("w-1")
	return m, st, msg
}

func doneRun(id string, status domain.ReviewRunStatus, verdict domain.ReviewVerdict, githubReviewID, body string) domain.ReviewRun {
	return domain.ReviewRun{
		ID: id, SessionID: "w-1", RequesterSessionID: "w-1", Harness: "codex", ReviewerModel: "gpt-5.5",
		PRURL: donePR, TargetSHA: "abc123", Status: status, Verdict: verdict,
		GithubReviewID: githubReviewID, Body: body, AutoInjectReview: true,
		WorkerNotice: domain.ReviewWorkerNoticePending,
	}
}

func observedReview(githubReviewID string) domain.PullRequestReview {
	return domain.PullRequestReview{ID: "PRR_node", Author: "me", URL: donePR + "#pullrequestreview-" + githubReviewID, AutoInjectReview: true}
}

func assertContains(t *testing.T, got string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(got, want) {
			t.Fatalf("message missing %q:\n%s", want, got)
		}
	}
}

// The reported case: a reviewer approves with only a summary (no inline
// comments), so nothing was forwarded. The worker gets one done message.
func TestReviewDoneNotice_ApprovedWithoutInlineComments(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	st.runs = []domain.ReviewRun{doneRun("run-1", domain.ReviewRunCompleted, domain.VerdictApproved, "555", "Looks good. Optional: rename x.")}
	st.reviews[donePR] = []domain.PullRequestReview{observedReview("555")}

	if err := m.DeliverReviewDoneNotices(ctx, "w-1"); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want one done message, got %d: %v", len(msg.msgs), msg.msgs)
	}
	assertContains(t, msg.msgs[0],
		"AO review done: approved",
		"PR: "+donePR,
		"Reviewed commit: abc123",
		"Reviewer: codex (model gpt-5.5)",
		"Run: run-1",
	)
	if got := st.notice("run-1"); got != domain.ReviewWorkerNoticeSent {
		t.Fatalf("notice = %q, want sent", got)
	}

	// Another delivery pass, and a restarted daemon over the same store, must
	// not repeat it.
	if err := m.DeliverReviewDoneNotices(ctx, "w-1"); err != nil {
		t.Fatal(err)
	}
	restarted := New(st, msg)
	restarted.SweepReviewDoneNotices(ctx)
	if len(msg.msgs) != 1 {
		t.Fatalf("done message repeated: %v", msg.msgs)
	}
}

func changesRequestedComments() []domain.PullRequestComment {
	return []domain.PullRequestComment{
		{ID: "c1", ThreadID: "T1", ReviewID: "777", Author: "me", File: "a.go", Line: 3, Body: "nil check", AutoInjectReview: true},
		{ID: "c2", ThreadID: "T2", ReviewID: "777", Author: "me", File: "b.go", Line: 9, Body: "missing test", AutoInjectReview: true},
	}
}

func TestReviewDoneNotice_FailedAndCancelledSendImmediately(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	st.runs = []domain.ReviewRun{
		doneRun("run-f", domain.ReviewRunFailed, domain.VerdictNone, "", "reviewer exited before submitting a result"),
		doneRun("run-c", domain.ReviewRunCancelled, domain.VerdictNone, "", "cancelled by user"),
	}
	if err := m.DeliverReviewDoneNotices(ctx, "w-1"); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 2 {
		t.Fatalf("want two done messages, got %v", msg.msgs)
	}
	assertContains(t, msg.msgs[0], "AO review done: failed", "Run: run-f", "Reason: reviewer exited before submitting a result")
	assertContains(t, msg.msgs[1], "AO review done: cancelled", "Run: run-c", "Reason: cancelled by user")
	for _, m := range msg.msgs {
		if strings.Contains(m, "Inline comments") {
			t.Fatalf("failed/cancelled notice reported inline comments:\n%s", m)
		}
	}
}

// A failed run whose detail came from the reviewer's last assistant message
// keeps the failure type and shows the detail as the reviewer's own words, so
// the worker can tell a reviewer explanation from an AO error string (#9164).
func TestReviewDoneNotice_FailedRunCombinesFailureTypeWithReviewerMessage(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	quoted := doneRun("run-q", domain.ReviewRunFailed, domain.VerdictNone, "",
		`reviewer's last message: "I could not complete the review of PR #1, so I have not posted a review."`)
	quoted.FailureReason = domain.ReviewFailureTurnEndedWithoutSubmit
	bare := doneRun("run-b", domain.ReviewRunFailed, domain.VerdictNone, "", "API Error: 400 model overloaded")
	bare.FailureReason = domain.ReviewFailureTurnEndedWithoutSubmit
	noDetail := doneRun("run-n", domain.ReviewRunFailed, domain.VerdictNone, "", "")
	noDetail.FailureReason = domain.ReviewFailureTurnEndedWithoutSubmit
	st.runs = []domain.ReviewRun{quoted, bare, noDetail}

	if err := m.DeliverReviewDoneNotices(ctx, "w-1"); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 3 {
		t.Fatalf("want three done messages, got %v", len(msg.msgs))
	}
	assertContains(t, msg.msgs[0], "AO review done: failed", "Run: run-q",
		`Reason: turn ended without submit: reviewer's last message: "I could not complete the review of PR #1, so I have not posted a review."`)
	assertContains(t, msg.msgs[1], "Run: run-b", "Reason: turn ended without submit: API Error: 400 model overloaded")
	assertContains(t, msg.msgs[2], "Run: run-n", "Reason: turn ended without submit")
	if strings.Contains(msg.msgs[2], "Reason: turn ended without submit: ") {
		t.Fatalf("empty detail added a separator: %s", msg.msgs[2])
	}
}

// A worker waiting on the user is not interrupted; the notice stays owed and
// goes out once the worker can take it.
func TestReviewDoneNotice_SuppressedSendStaysPending(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	rec := st.sessions["w-1"]
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["w-1"] = rec
	st.runs = []domain.ReviewRun{doneRun("run-1", domain.ReviewRunCancelled, domain.VerdictNone, "", "cancelled by user")}

	if err := m.DeliverReviewDoneNotices(ctx, "w-1"); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 || st.notice("run-1") != domain.ReviewWorkerNoticePending {
		t.Fatalf("suppressed notice: msgs=%v notice=%q", msg.msgs, st.notice("run-1"))
	}
	rec.Activity.State = domain.ActivityIdle
	st.sessions["w-1"] = rec
	m.SweepReviewDoneNotices(ctx)
	if len(msg.msgs) != 1 || st.notice("run-1") != domain.ReviewWorkerNoticeSent {
		t.Fatalf("notice not delivered after resume: msgs=%v notice=%q", msg.msgs, st.notice("run-1"))
	}
}

// --rerun records a second pass on the same head; each pass gets its own
// message, in the order the passes were requested.
func TestReviewDoneNotice_RerunGetsItsOwnMessage(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	first := doneRun("run-1", domain.ReviewRunCompleted, domain.VerdictApproved, "555", "first pass")
	first.WorkerNotice = domain.ReviewWorkerNoticeSent
	st.runs = []domain.ReviewRun{first, doneRun("run-2", domain.ReviewRunCompleted, domain.VerdictApproved, "556", "second pass")}
	st.reviews[donePR] = []domain.PullRequestReview{observedReview("555"), observedReview("556")}

	if err := m.DeliverReviewDoneNotices(ctx, "w-1"); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want only the rerun's message, got %v", msg.msgs)
	}
	assertContains(t, msg.msgs[0], "Run: run-2")
}

// No pending notice (feedback delivery off, --no-inject on such a session, or
// a pass from before notices existed) means no message.
func TestReviewDoneNotice_NothingOwedSendsNothing(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	run := doneRun("run-1", domain.ReviewRunCompleted, domain.VerdictApproved, "555", "LGTM")
	run.WorkerNotice = domain.ReviewWorkerNoticeNone
	st.runs = []domain.ReviewRun{run}
	st.reviews[donePR] = []domain.PullRequestReview{observedReview("555")}

	m.SweepReviewDoneNotices(ctx)
	if err := m.ApplyPRObservation(ctx, "w-1", ports.PRObservation{Fetched: true, URL: donePR}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("message sent for a pass that owes none: %v", msg.msgs)
	}
}

// A send that fails (the guard reports the messenger error as Sent plus an
// error) did not reach the worker: the notice stays pending, the error is kept
// on the run, and the sweep retries it after a doubling backoff.
func TestReviewDoneNotice_FailedSendStaysPendingAndRetriesWithBackoff(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	now := time.Date(2026, 10, 22, 12, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.runs = []domain.ReviewRun{doneRun("run-1", domain.ReviewRunCancelled, domain.VerdictNone, "", "reviewer exited before submitting a result")}
	msg.err = errors.New("no chat controller")

	if err := m.DeliverReviewDoneNotices(ctx, "w-1"); err != nil {
		t.Fatal(err)
	}
	got := st.run("run-1")
	if got.WorkerNotice != domain.ReviewWorkerNoticePending || got.WorkerNoticeAttempts != 1 || !strings.Contains(got.WorkerNoticeError, "no chat controller") || got.WorkerNoticeAttemptedAt == nil || !got.WorkerNoticeAttemptedAt.Equal(now) {
		t.Fatalf("after a failed send: %+v", got)
	}

	// Inside the first backoff nothing is tried.
	now = now.Add(reviewNoticeRetryBase - time.Second)
	m.SweepReviewDoneNotices(ctx)
	if got := st.run("run-1"); got.WorkerNoticeAttempts != 1 {
		t.Fatalf("retried inside the backoff: attempts=%d", got.WorkerNoticeAttempts)
	}
	// After it, the retry fails again and the next wait doubles.
	now = now.Add(2 * time.Second)
	m.SweepReviewDoneNotices(ctx)
	if got := st.run("run-1"); got.WorkerNoticeAttempts != 2 {
		t.Fatalf("attempts = %d, want a second try after the backoff", got.WorkerNoticeAttempts)
	}
	now = now.Add(reviewNoticeRetryBase + time.Second)
	msg.err = nil
	m.SweepReviewDoneNotices(ctx)
	if len(msg.msgs) != 0 {
		t.Fatalf("retried before the doubled backoff: %v", msg.msgs)
	}
	now = now.Add(reviewNoticeRetryBase)
	m.SweepReviewDoneNotices(ctx)
	if len(msg.msgs) != 1 || st.notice("run-1") != domain.ReviewWorkerNoticeSent {
		t.Fatalf("want the notice sent once the send works: msgs=%v notice=%q", msg.msgs, st.notice("run-1"))
	}
	if got := st.run("run-1"); got.WorkerNoticeAttempts != 2 || got.WorkerNoticeError == "" {
		t.Fatalf("the last failure should stay visible after delivery: %+v", got)
	}
}

func TestReviewDoneNotice_RetryBackoffIsCapped(t *testing.T) {
	m, _, _ := newNoticeManager(t)
	now := time.Date(2026, 10, 22, 12, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	at := now.Add(-reviewNoticeRetryMax)
	run := domain.ReviewRun{WorkerNoticeAttempts: 40, WorkerNoticeAttemptedAt: &at}
	if !m.reviewNoticeRetryDue(run) {
		t.Fatal("backoff should be capped at reviewNoticeRetryMax")
	}
	at = now.Add(-reviewNoticeRetryMax + time.Second)
	if m.reviewNoticeRetryDue(run) {
		t.Fatal("retried before the capped backoff")
	}
}

// sendCountingMessenger fails every send and counts the attempts that reached it.
type sendCountingMessenger struct{ sends int }

func (f *sendCountingMessenger) Send(context.Context, domain.SessionID, string) error {
	f.sends++
	return errors.New("no chat controller")
}

// A send that keeps failing is retried at most ReviewWorkerNoticeMaxAttempts
// times: a failed send may still have landed, so it must not re-paste
// forever. After the cap the notice keeps its last error, stops retrying, and
// no longer holds back the worker's later notices.
func TestReviewDoneNotice_GivesUpAfterMaxAttempts(t *testing.T) {
	st := &noticeStore{fakeStore: newFakeStore()}
	st.sessions["w-1"] = working("w-1")
	counting := &sendCountingMessenger{}
	m := New(st, counting)
	now := time.Date(2026, 10, 23, 12, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	first := doneRun("run-1", domain.ReviewRunCancelled, domain.VerdictNone, "", "reviewer exited before submitting a result")
	first.CreatedAt = now.Add(-time.Hour)
	st.runs = []domain.ReviewRun{first}

	for i := 0; i < 2*domain.ReviewWorkerNoticeMaxAttempts; i++ {
		m.SweepReviewDoneNotices(ctx)
		now = now.Add(reviewNoticeRetryMax)
	}
	got := st.run("run-1")
	if counting.sends != domain.ReviewWorkerNoticeMaxAttempts || got.WorkerNoticeAttempts != domain.ReviewWorkerNoticeMaxAttempts {
		t.Fatalf("sends=%d attempts=%d, want both capped at %d", counting.sends, got.WorkerNoticeAttempts, domain.ReviewWorkerNoticeMaxAttempts)
	}
	if !strings.Contains(got.WorkerNoticeError, "no chat controller") {
		t.Fatalf("last error not kept: %+v", got)
	}

	// A later pass is not blocked by the notice that gave up.
	msg := &fakeMessenger{}
	m2 := New(st, msg)
	m2.clock = m.clock
	st.runs = append(st.runs, doneRun("run-2", domain.ReviewRunCancelled, domain.VerdictNone, "", "cancelled by user"))
	m2.SweepReviewDoneNotices(ctx)
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "Run: run-2") {
		t.Fatalf("later notice blocked by a notice that gave up: %v", msg.msgs)
	}
}

// unconfirmedMessenger writes the message but cannot confirm the agent
// accepted it (the session manager's ErrDeliveryUnconfirmed).
type unconfirmedMessenger struct{ sends int }

func (f *unconfirmedMessenger) Send(_ context.Context, id domain.SessionID, _ string) error {
	f.sends++
	return fmt.Errorf("send %s: %w", id, ports.ErrDeliveryUnconfirmed)
}

// An unconfirmed delivery reached the worker's pane, so the notice counts as
// sent and is not pasted again; the warning stays on the run.
func TestReviewDoneNotice_UnconfirmedDeliveryIsNotResent(t *testing.T) {
	st := &noticeStore{fakeStore: newFakeStore()}
	st.sessions["w-1"] = working("w-1")
	unconfirmed := &unconfirmedMessenger{}
	m := New(st, unconfirmed)
	now := time.Date(2026, 10, 24, 12, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.runs = []domain.ReviewRun{doneRun("run-1", domain.ReviewRunCancelled, domain.VerdictNone, "", "reviewer exited before submitting a result")}

	for i := 0; i < 3; i++ {
		m.SweepReviewDoneNotices(ctx)
		now = now.Add(reviewNoticeRetryMax)
	}
	got := st.run("run-1")
	if unconfirmed.sends != 1 || got.WorkerNotice != domain.ReviewWorkerNoticeSent {
		t.Fatalf("sends=%d notice=%q, want one send and the notice sent", unconfirmed.sends, got.WorkerNotice)
	}
	if got.WorkerNoticeAttempts != 1 || !strings.Contains(got.WorkerNoticeError, "not acknowledged") {
		t.Fatalf("warning not kept on the run: %+v", got)
	}
}

// chatNoticeStore adds the Chat turn lookup: the client message id of each
// relayed message and its turn state.
type chatNoticeStore struct {
	*noticeStore
	turns   map[string]domain.TurnState
	errs    map[string]string
	started map[string]bool
}

func (s *chatNoticeStore) ReviewNoticeChatDelivery(_ context.Context, _ domain.SessionID, clientMessageID string) (domain.TurnState, string, bool, bool, error) {
	state, ok := s.turns[clientMessageID]
	return state, s.errs[clientMessageID], s.started[clientMessageID], ok, nil
}

// chatRelay records each relay under its client message id with the turn
// state a Chat session would give it: queued while the session sleeps.
type chatRelay struct {
	store *chatNoticeStore
	state domain.TurnState
	ids   []string
}

func (r *chatRelay) Send(ctx context.Context, _ domain.SessionID, _ string) error {
	id := ports.ClientMessageIDFromContext(ctx)
	r.ids = append(r.ids, id)
	r.store.turns[id] = r.state
	return nil
}

func newChatNoticeManager(t *testing.T, relayState domain.TurnState) (*Manager, *chatNoticeStore, *chatRelay, *time.Time) {
	t.Helper()
	st := &chatNoticeStore{noticeStore: &noticeStore{fakeStore: newFakeStore()}, turns: map[string]domain.TurnState{}, errs: map[string]string{}, started: map[string]bool{}}
	rec := working("w-1")
	rec.Mode = domain.SessionModeChat
	rec.Activity.State = domain.ActivityIdle
	st.sessions["w-1"] = rec
	relay := &chatRelay{store: st, state: relayState}
	m := New(st, relay)
	now := time.Date(2026, 10, 26, 12, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.runs = []domain.ReviewRun{doneRun("run-1", domain.ReviewRunCancelled, domain.VerdictNone, "", "reviewer exited before submitting a result")}
	return m, st, relay, &now
}

func TestQueuedReviewFeedbackIsDeliveredOnce(t *testing.T) {
	for _, tc := range []struct {
		name      string
		state     domain.TurnState
		started   bool
		wantSends int
	}{
		{"completed", domain.TurnStateCompleted, false, 1},
		{"queued_failed", domain.TurnStateFailed, false, 2},
		{"queued_interrupted", domain.TurnStateInterrupted, false, 2},
		{"cancelled", domain.TurnStateCancelled, false, 1},
		{"started_interrupted", domain.TurnStateInterrupted, true, 1},
		{"orphaned_started", domain.TurnStateFailed, true, 1},
		{"recovered", domain.TurnStateRecovered, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, relay, _ := newChatNoticeManager(t, domain.TurnStateQueued)
			st.runs = nil
			st.reviews[donePR] = []domain.PullRequestReview{observedReview("777")}
			st.comments[donePR] = changesRequestedComments()[:1]
			observation := ports.PRObservation{Fetched: true, URL: donePR}
			if err := m.ApplyPRObservation(ctx, "w-1", observation); err != nil {
				t.Fatal(err)
			}
			if len(relay.ids) != 1 {
				t.Fatalf("queued feedback sends = %v, want one", relay.ids)
			}
			m = New(st, relay)
			if err := m.ApplyPRObservation(ctx, "w-1", observation); err != nil {
				t.Fatal(err)
			}
			if len(relay.ids) != 1 {
				t.Fatalf("queued feedback repeated after restart: %v", relay.ids)
			}
			if tc.started {
				st.turns[relay.ids[0]] = domain.TurnStateRunning
				st.started[relay.ids[0]] = true
			}
			st.turns[relay.ids[0]] = tc.state
			relay.state = domain.TurnStateRunning
			if err := m.ApplyPRObservation(ctx, "w-1", observation); err != nil {
				t.Fatal(err)
			}
			if len(relay.ids) != tc.wantSends {
				t.Fatalf("feedback sends after %s = %v, want %d", tc.state, relay.ids, tc.wantSends)
			}
			for i, id := range relay.ids {
				if id == "" || strings.HasPrefix(id, "review-done:") || (i > 0 && id == relay.ids[i-1]) {
					t.Fatalf("want distinct feedback delivery ids and no completion message, got %v", relay.ids)
				}
			}
			if err := New(st, relay).ApplyPRObservation(ctx, "w-1", observation); err != nil {
				t.Fatal(err)
			}
			if len(relay.ids) != tc.wantSends {
				t.Fatalf("confirmed feedback repeated after restart: %v", relay.ids)
			}
		})
	}
}

// A Chat session gets a review's comments as one relayed turn, not one per
// comment: the batch is delivered once, survives a restart, and a comment that
// arrives later goes out alone.
func TestChatReviewFeedbackIsOneBatchedRelay(t *testing.T) {
	m, st, relay, _ := newChatNoticeManager(t, domain.TurnStateRunning)
	st.runs = nil
	st.reviews[donePR] = []domain.PullRequestReview{observedReview("777")}
	st.comments[donePR] = changesRequestedComments()
	observation := ports.PRObservation{Fetched: true, URL: donePR}
	if err := m.ApplyPRObservation(ctx, "w-1", observation); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 1 {
		t.Fatalf("two comments sent %v, want one relayed batch", relay.ids)
	}
	if err := New(st, relay).ApplyPRObservation(ctx, "w-1", observation); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 1 {
		t.Fatalf("delivered batch repeated after restart: %v", relay.ids)
	}
	st.comments[donePR] = append(st.comments[donePR], domain.PullRequestComment{ID: "c3", ThreadID: "T3", ReviewID: "777", Author: "me", File: "c.go", Line: 1, Body: "late finding", AutoInjectReview: true})
	if err := New(st, relay).ApplyPRObservation(ctx, "w-1", observation); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 2 || relay.ids[0] == relay.ids[1] {
		t.Fatalf("a later comment should go out as its own relay, got %v", relay.ids)
	}
}

// Two relays that were sent in separate batches can carry the same attempt
// count. A started relay must settle only its own items: a sibling relay that
// is still queued keeps its items pending, also after a restart.
func TestChatReviewFeedbackSettlesEachRelayOnItsOwnState(t *testing.T) {
	m, st, relay, _ := newChatNoticeManager(t, domain.TurnStateRunning)
	st.runs = nil
	itemA := nudgeItem{key: "comment:" + donePR + ":a", sig: "sig-a"}
	itemB := nudgeItem{key: "comment:" + donePR + ":b", sig: "sig-b"}
	items := []nudgeItem{itemA, itemB}
	build := func([]bool) string { return "batch" }
	m.react.loaded[donePR] = true
	m.react.attempts[itemA.key], m.react.attempts[itemB.key] = 1, 1
	m.react.relays[itemA.key] = feedbackRelay{Sig: itemA.sig, ID: "relay-a"}
	m.react.relays[itemB.key] = feedbackRelay{Sig: itemB.sig, ID: "relay-b"}
	st.turns["relay-a"], st.started["relay-a"] = domain.TurnStateRunning, true
	st.turns["relay-b"] = domain.TurnStateQueued

	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if m.react.seen[itemA.key] != itemA.sig || m.react.seen[itemB.key] == itemB.sig || len(relay.ids) != 0 {
		t.Fatalf("started relay A must settle only A and nothing is resent: seen=%v sends=%v", m.react.seen, relay.ids)
	}

	m = New(st, relay)
	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if m.react.seen[itemA.key] != itemA.sig || m.react.seen[itemB.key] == itemB.sig || len(relay.ids) != 0 {
		t.Fatalf("after a restart B must stay pending while its relay is queued: seen=%v sends=%v", m.react.seen, relay.ids)
	}

	st.turns["relay-b"], st.started["relay-b"] = domain.TurnStateRunning, true
	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if m.react.seen[itemB.key] != itemB.sig || len(relay.ids) != 0 {
		t.Fatalf("B settles once its own relay starts: seen=%v sends=%v", m.react.seen, relay.ids)
	}
}

// A review that shared a still-queued relay with a comment keeps settling
// through that relay once the comment leaves the batch (its thread resolved):
// it is neither sent a second time nor marked delivered while the relay waits.
func TestChatReviewOnlyBatchSettlesThroughItsStoredRelay(t *testing.T) {
	m, st, relay, _ := newChatNoticeManager(t, domain.TurnStateQueued)
	st.runs = nil
	comment := nudgeItem{key: "comment:" + donePR + ":c", sig: "sig-c"}
	review := nudgeItem{key: "review:" + donePR + ":r", sig: "changes_requested"}
	build := func([]bool) string { return "batch" }

	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, []nudgeItem{comment, review}, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 1 {
		t.Fatalf("shared relay sends = %v, want one", relay.ids)
	}
	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, []nudgeItem{review}, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 1 || m.react.seen[review.key] == review.sig {
		t.Fatalf("review alone resent or settled while its relay is queued: sends=%v seen=%v", relay.ids, m.react.seen)
	}

	st.turns[relay.ids[0]], st.started[relay.ids[0]] = domain.TurnStateRunning, true
	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, []nudgeItem{review}, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != 1 || m.react.seen[review.key] != review.sig {
		t.Fatalf("review should settle through the started relay: sends=%v seen=%v", relay.ids, m.react.seen)
	}
}

// strictRelay behaves like Chat's client message ids: an id that already names
// a turn is rejected, and a rejected message creates no turn.
type strictRelay struct {
	store    *chatNoticeStore
	accepted map[string]string
	tried    []string
	failWith error
	// landThenFail makes a send reach Chat and still return an error, as when
	// the turn is stored and a later step of the send fails.
	landThenFail error
}

func (r *strictRelay) Send(ctx context.Context, _ domain.SessionID, msg string) error {
	id := ports.ClientMessageIDFromContext(ctx)
	r.tried = append(r.tried, id)
	if r.landThenFail != nil {
		if _, taken := r.store.turns[id]; !taken {
			r.store.turns[id] = domain.TurnStateRunning
			r.accepted[id] = msg
		}
		return r.landThenFail
	}
	if r.failWith != nil {
		return r.failWith
	}
	if _, taken := r.store.turns[id]; taken {
		return errors.New("client message id already names another turn")
	}
	r.store.turns[id] = domain.TurnStateRunning
	r.accepted[id] = msg
	return nil
}

func newStrictRelayManager(t *testing.T) (*Manager, *chatNoticeStore, *strictRelay) {
	t.Helper()
	st := &chatNoticeStore{noticeStore: &noticeStore{fakeStore: newFakeStore()}, turns: map[string]domain.TurnState{}, errs: map[string]string{}, started: map[string]bool{}}
	rec := working("w-1")
	rec.Mode = domain.SessionModeChat
	rec.Activity.State = domain.ActivityIdle
	st.sessions["w-1"] = rec
	relay := &strictRelay{store: st, accepted: map[string]string{}}
	return New(st, relay), st, relay
}

// Attempt counts are not always durable. After a restart that lost them, a new
// batch can start from the same lead item and attempt as an earlier relay. Its
// id must still differ, or Chat rejects it and the earlier turn read back would
// mark items delivered that never reached the worker.
func TestChatReviewRelayIDChangesWithBatchMembership(t *testing.T) {
	m, st, relay := newStrictRelayManager(t)
	x := nudgeItem{key: "comment:" + donePR + ":x", sig: "sig-x"}
	y := nudgeItem{key: "comment:" + donePR + ":y", sig: "sig-y"}

	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, []nudgeItem{x}, func([]bool) string { return "only X" }, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	st.signatures = nil // the daemon restarts without the dedup state of that send
	m = New(st, relay)
	_, _ = m.sendBatchOnce(ctx, "w-1", donePR, []nudgeItem{x, y}, func([]bool) string { return "X and Y" }, reviewMaxNudge, false) // the outcome is read from the relay below

	delivered := false
	for _, msg := range relay.accepted {
		delivered = delivered || strings.Contains(msg, "Y")
	}
	if m.react.seen[y.key] == y.sig && !delivered {
		t.Fatalf("Y was marked delivered but no accepted relay carried it: accepted=%v", relay.accepted)
	}
	if !delivered {
		t.Fatalf("the batch with Y was rejected instead of sent under its own id: accepted=%v", relay.accepted)
	}
}

// A relay Chat rejects is recorded under its id but settles nothing: the
// readback finds no turn, so the items stay pending and are retried under a
// fresh id.
func TestChatReviewRejectedRelayIsRetriedUnderAFreshID(t *testing.T) {
	m, _, relay := newStrictRelayManager(t)
	relay.failWith = errors.New("chat rejected the message")
	x := nudgeItem{key: "comment:" + donePR + ":x", sig: "sig-x"}
	y := nudgeItem{key: "comment:" + donePR + ":y", sig: "sig-y"}
	items := []nudgeItem{x, y}
	build := func([]bool) string { return "X and Y" }

	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false); err == nil {
		t.Fatal("a rejected relay must surface its error")
	}
	if len(m.react.seen) != 0 || m.react.attempts[x.key] != 1 || m.react.attempts[y.key] != 1 {
		t.Fatalf("a rejected relay settled an item or missed the attempt count: seen=%v attempts=%v", m.react.seen, m.react.attempts)
	}

	relay.failWith = nil
	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if len(relay.tried) != 2 || relay.tried[0] == relay.tried[1] {
		t.Fatalf("the retry must use a fresh relay id: %v", relay.tried)
	}
	if m.react.seen[x.key] != x.sig || m.react.seen[y.key] != y.sig {
		t.Fatalf("the retried relay should settle both items: seen=%v", m.react.seen)
	}
}

// Chat rejects a relay whose id already names a turn. With ids that cover the
// whole batch, that turn can only be one that carried the same items; when it
// never started, the items stay unseen and go out under a fresh id.
func TestChatReviewConflictWithAnEarlierTurnSettlesNothing(t *testing.T) {
	m, st, relay := newStrictRelayManager(t)
	x := nudgeItem{key: "comment:" + donePR + ":x", sig: "sig-x"}
	y := nudgeItem{key: "comment:" + donePR + ":y", sig: "sig-y"}
	items := []nudgeItem{x, y}
	build := func([]bool) string { return "X and Y" }

	// The earlier relay for exactly these items failed before it started, and
	// the daemon restarted without the dedup state of that send.
	earlier := reviewFeedbackRelayID(items, []bool{true, true}, 0)
	st.turns[earlier] = domain.TurnStateFailed

	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false); err == nil {
		t.Fatal("a relay that conflicts with an earlier turn must surface its error")
	}
	if len(relay.accepted) != 0 || len(m.react.seen) != 0 {
		t.Fatalf("a conflicting relay delivered or settled items: accepted=%v seen=%v", relay.accepted, m.react.seen)
	}

	if _, err := m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false); err != nil {
		t.Fatal(err)
	}
	if len(relay.accepted) != 1 || relay.tried[len(relay.tried)-1] == earlier {
		t.Fatalf("the retry must go out once under a fresh id: tried=%v accepted=%v", relay.tried, relay.accepted)
	}
	if m.react.seen[x.key] != x.sig || m.react.seen[y.key] != y.sig {
		t.Fatalf("the fresh relay should settle both items: seen=%v", m.react.seen)
	}
}

// A send can reach Chat and still return an error. The relay is recorded, so a
// readback settles the items and the batch is not pasted again.
func TestChatReviewRelayThatLandedBeforeAnErrorIsNotResent(t *testing.T) {
	m, _, relay := newStrictRelayManager(t)
	relay.landThenFail = errors.New("send failed after the turn was stored")
	x := nudgeItem{key: "comment:" + donePR + ":x", sig: "sig-x"}
	y := nudgeItem{key: "comment:" + donePR + ":y", sig: "sig-y"}
	items := []nudgeItem{x, y}
	build := func([]bool) string { return "X and Y" }

	for i := 0; i < 2; i++ {
		_, _ = m.sendBatchOnce(ctx, "w-1", donePR, items, build, reviewMaxNudge, false) // the first pass reports the send error
	}
	if len(relay.tried) != 1 || len(relay.accepted) != 1 {
		t.Fatalf("a relay that already reached Chat was pasted again: tried=%v accepted=%v", relay.tried, relay.accepted)
	}
	if m.react.seen[x.key] != x.sig || m.react.seen[y.key] != y.sig {
		t.Fatalf("the landed relay should settle both items: seen=%v", m.react.seen)
	}
}

func TestReviewDoneNotice_FailedFeedbackLeavesCompletionNotice(t *testing.T) {
	m, st, relay, _ := newChatNoticeManager(t, domain.TurnStateFailed)
	st.runs = nil
	st.reviews[donePR] = []domain.PullRequestReview{observedReview("777")}
	st.comments[donePR] = changesRequestedComments()[:1]
	observation := ports.PRObservation{Fetched: true, URL: donePR}
	for i := 0; i <= reviewMaxNudge; i++ {
		if err := m.ApplyPRObservation(ctx, "w-1", observation); err != nil {
			t.Fatal(err)
		}
	}
	if len(relay.ids) != reviewMaxNudge {
		t.Fatalf("failed feedback sends = %v, want %d", relay.ids, reviewMaxNudge)
	}
	st.runs = []domain.ReviewRun{doneRun("run-1", domain.ReviewRunCompleted, domain.VerdictChangesRequested, "777", "Optional summary")}
	relay.state = domain.TurnStateRunning
	if err := New(st, relay).ApplyPRObservation(ctx, "w-1", observation); err != nil {
		t.Fatal(err)
	}
	if len(relay.ids) != reviewMaxNudge+1 || relay.ids[len(relay.ids)-1] != "review-done:run-1:0" {
		t.Fatalf("want one completion notice after failed feedback, got %v", relay.ids)
	}
	if got := st.notice("run-1"); got != domain.ReviewWorkerNoticeSent {
		t.Fatalf("notice = %q after its delivery, want sent", got)
	}
}

func TestReviewDoneNotice_NeverStartedQueuedNoticeRetries(t *testing.T) {
	for _, state := range []domain.TurnState{domain.TurnStateInterrupted, domain.TurnStateFailed} {
		t.Run(string(state), func(t *testing.T) {
			m, st, relay, now := newChatNoticeManager(t, domain.TurnStateQueued)
			m.SweepReviewDoneNotices(ctx)
			st.turns["review-done:run-1:0"] = state
			m.SweepReviewDoneNotices(ctx)
			if got := st.run("run-1"); got.WorkerNotice != domain.ReviewWorkerNoticePending || got.WorkerNoticeAttempts != 1 {
				t.Fatalf("unconfirmed %s turn counted as delivery: %+v", state, got)
			}
			*now = now.Add(reviewNoticeRetryBase)
			relay.state = domain.TurnStateRunning
			m.SweepReviewDoneNotices(ctx)
			if strings.Join(relay.ids, ",") != "review-done:run-1:0,review-done:run-1:1" || st.notice("run-1") != domain.ReviewWorkerNoticeSent {
				t.Fatalf("notice not retried after %s: ids=%v run=%+v", state, relay.ids, st.run("run-1"))
			}
			New(st, relay).SweepReviewDoneNotices(ctx)
			if len(relay.ids) != 2 {
				t.Fatalf("confirmed retry repeated after restart: %v", relay.ids)
			}
		})
	}
}

func TestReviewDoneNotice_StartedOrSettledChatTurnIsNotResent(t *testing.T) {
	for _, tc := range []struct {
		name    string
		state   domain.TurnState
		started bool
	}{
		{"started_interrupted", domain.TurnStateInterrupted, true},
		{"orphaned_started", domain.TurnStateFailed, true},
		{"recovered", domain.TurnStateRecovered, false},
		{"cancelled", domain.TurnStateCancelled, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, relay, now := newChatNoticeManager(t, domain.TurnStateQueued)
			m.SweepReviewDoneNotices(ctx)
			id := relay.ids[0]
			if tc.started {
				st.turns[id] = domain.TurnStateRunning
				st.started[id] = true
			}
			st.turns[id] = tc.state
			for i := 0; i <= domain.ReviewWorkerNoticeMaxAttempts; i++ {
				m = New(st, relay)
				m.clock = func() time.Time { return *now }
				m.SweepReviewDoneNotices(ctx)
				*now = now.Add(reviewNoticeRetryMax)
			}
			if got := st.run("run-1"); len(relay.ids) != 1 || got.WorkerNotice != domain.ReviewWorkerNoticeSent || got.WorkerNoticeAttempts != 0 {
				t.Fatalf("settled %s turn was retried: ids=%v run=%+v", tc.state, relay.ids, got)
			}
		})
	}
}

func TestReviewDoneNotice_NeverStartedRetriesAreBounded(t *testing.T) {
	for _, state := range []domain.TurnState{domain.TurnStateInterrupted, domain.TurnStateFailed} {
		t.Run(string(state), func(t *testing.T) {
			m, st, relay, now := newChatNoticeManager(t, domain.TurnStateQueued)
			for i := 0; i <= domain.ReviewWorkerNoticeMaxAttempts; i++ {
				m.SweepReviewDoneNotices(ctx)
				st.turns[relay.ids[len(relay.ids)-1]] = state
				m.SweepReviewDoneNotices(ctx)
				*now = now.Add(reviewNoticeRetryMax)
			}
			if len(relay.ids) != domain.ReviewWorkerNoticeMaxAttempts || st.run("run-1").WorkerNoticeAttempts != domain.ReviewWorkerNoticeMaxAttempts {
				t.Fatalf("notice retry limit: ids=%v run=%+v", relay.ids, st.run("run-1"))
			}

			m, st, relay, _ = newChatNoticeManager(t, domain.TurnStateQueued)
			st.runs = nil
			st.comments[donePR] = changesRequestedComments()[:1]
			observation := ports.PRObservation{Fetched: true, URL: donePR}
			for i := 0; i <= reviewMaxNudge; i++ {
				if err := m.ApplyPRObservation(ctx, "w-1", observation); err != nil {
					t.Fatal(err)
				}
				st.turns[relay.ids[len(relay.ids)-1]] = state
			}
			if len(relay.ids) != reviewMaxNudge {
				t.Fatalf("feedback retry limit: ids=%v, want %d", relay.ids, reviewMaxNudge)
			}
		})
	}
}

// A relay into a sleeping Chat session is queued until a background wake
// drains it. The notice counts as delivered only then, and is sent once.
func TestReviewDoneNotice_SleepingChatCountsOnceDrained(t *testing.T) {
	m, st, relay, _ := newChatNoticeManager(t, domain.TurnStateQueued)

	m.SweepReviewDoneNotices(ctx)
	if len(relay.ids) != 1 || relay.ids[0] != "review-done:run-1:0" {
		t.Fatalf("relays = %v, want one under the run's first attempt id", relay.ids)
	}
	if got := st.notice("run-1"); got != domain.ReviewWorkerNoticePending {
		t.Fatalf("notice = %q while the relay is queued, want pending", got)
	}
	m.SweepReviewDoneNotices(ctx)
	if len(relay.ids) != 1 {
		t.Fatalf("resent while the first relay was still queued: %v", relay.ids)
	}

	st.turns["review-done:run-1:0"] = domain.TurnStateCompleted
	m.SweepReviewDoneNotices(ctx)
	if got := st.run("run-1"); got.WorkerNotice != domain.ReviewWorkerNoticeSent || got.WorkerNoticeAttempts != 0 {
		t.Fatalf("after the drain: %+v, want sent with no failed attempts", got)
	}
	if len(relay.ids) != 1 {
		t.Fatalf("relays = %v, want exactly one", relay.ids)
	}
}

// When the background wake fails, the queued relay is failed. The notice
// records that failure and is retried under a new attempt id after the
// backoff, so the failed message is not duplicated.
func TestReviewDoneNotice_SleepingChatWakeFailureRetries(t *testing.T) {
	m, st, relay, now := newChatNoticeManager(t, domain.TurnStateQueued)

	m.SweepReviewDoneNotices(ctx)
	st.turns["review-done:run-1:0"] = domain.TurnStateFailed
	st.errs["review-done:run-1:0"] = "could not wake the agent: provider exited"
	m.SweepReviewDoneNotices(ctx)
	got := st.run("run-1")
	if got.WorkerNotice != domain.ReviewWorkerNoticePending || got.WorkerNoticeAttempts != 1 || !strings.Contains(got.WorkerNoticeError, "could not wake the agent") {
		t.Fatalf("after the failed wake: %+v", got)
	}
	if len(relay.ids) != 1 {
		t.Fatalf("resent inside the backoff: %v", relay.ids)
	}

	*now = now.Add(reviewNoticeRetryBase)
	relay.state = domain.TurnStateRunning
	m.SweepReviewDoneNotices(ctx)
	if strings.Join(relay.ids, ",") != "review-done:run-1:0,review-done:run-1:1" {
		t.Fatalf("relays = %v, want the retry under a new attempt id", relay.ids)
	}
	if got := st.notice("run-1"); got != domain.ReviewWorkerNoticeSent {
		t.Fatalf("notice = %q after the retry reached the agent, want sent", got)
	}
	m.SweepReviewDoneNotices(ctx)
	if len(relay.ids) != 2 {
		t.Fatalf("relays = %v after delivery, want no more", relay.ids)
	}
}

// An awake Chat session takes the relay at once; the notice is sent as before.
func TestReviewDoneNotice_AwakeChatIsSentAtOnce(t *testing.T) {
	m, st, relay, _ := newChatNoticeManager(t, domain.TurnStateRunning)
	m.SweepReviewDoneNotices(ctx)
	if len(relay.ids) != 1 || st.notice("run-1") != domain.ReviewWorkerNoticeSent {
		t.Fatalf("relays=%v notice=%q, want one relay and the notice sent", relay.ids, st.notice("run-1"))
	}
}

func TestReviewCompletionGoesToRequesterEvenAfterFeedback(t *testing.T) {
	m, st, msg := newNoticeManager(t)
	st.sessions["orchestrator"] = working("orchestrator")
	run := doneRun("run", domain.ReviewRunCompleted, domain.VerdictChangesRequested, "777", "Optional summary")
	run.RequesterSessionID = "orchestrator"
	st.runs = []domain.ReviewRun{run}
	st.reviews[donePR] = []domain.PullRequestReview{observedReview("777")}
	if err := m.DeliverReviewDoneNotices(ctx, run.SessionID); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatal("completion went to the PR owner")
	}
	m.SweepReviewDoneNotices(ctx)
	m.SweepReviewDoneNotices(ctx)
	if len(msg.msgs) != 1 || msg.ids[0] != "orchestrator" || !strings.Contains(msg.msgs[0], "AO review done: changes requested") || strings.Contains(msg.msgs[0], run.Body) {
		t.Fatalf("unexpected requester notices: %v", msg.msgs)
	}
}

func TestReviewDoneChangesRequestedBeforeSCMObservation(t *testing.T) {
	for _, observed := range []bool{true, false} {
		t.Run(fmt.Sprintf("observed_%t", observed), func(t *testing.T) {
			m, st, msg := newNoticeManager(t)
			ended := time.Now()
			now := ended
			m.clock = func() time.Time { return now }
			run := doneRun("run", domain.ReviewRunCompleted, domain.VerdictChangesRequested, "777", "summary")
			run.EndedAt = &ended
			st.runs = []domain.ReviewRun{run}
			st.reviews[donePR] = []domain.PullRequestReview{observedReview("888")}
			if err := m.DeliverReviewDoneNotices(ctx, run.RequesterSessionID); err != nil {
				t.Fatal(err)
			}
			if len(msg.msgs) != 0 || st.notice(run.ID) != domain.ReviewWorkerNoticePending {
				t.Fatal("announced unobserved review on submit")
			}
			// A restarted daemon honors the original deadline and the exact review ID.
			m = New(st, msg)
			m.clock = func() time.Time { return now }
			now = ended.Add(reviewNoticeObserveGrace - time.Second)
			m.SweepReviewDoneNotices(ctx)
			if len(msg.msgs) != 0 {
				t.Fatal("announced before observation grace expired")
			}
			if observed {
				st.reviews[donePR] = append(st.reviews[donePR], observedReview("777"))
				st.comments[donePR] = append(changesRequestedComments(), domain.PullRequestComment{ReviewID: "888"})
				if err := m.ApplyPRObservation(ctx, run.SessionID, ports.PRObservation{Fetched: true, URL: donePR}); err != nil {
					t.Fatal(err)
				}
			} else {
				now = ended.Add(reviewNoticeObserveGrace)
			}
			m.SweepReviewDoneNotices(ctx)
			m.SweepReviewDoneNotices(ctx)
			var done []string
			for _, message := range msg.msgs {
				if strings.HasPrefix(message, "AO review done:") {
					done = append(done, message)
				}
			}
			if len(done) != 1 || st.notice(run.ID) != domain.ReviewWorkerNoticeSent {
				t.Fatalf("messages=%v notice=%s", msg.msgs, st.notice(run.ID))
			}
			assertContains(t, done[0], "changes requested", donePR+"#pullrequestreview-777")
			if observed {
				assertContains(t, done[0], "Inline comments observed: 2")
			} else {
				assertContains(t, done[0], "Inline comments: unknown", "Check the review")
			}
		})
	}
}
