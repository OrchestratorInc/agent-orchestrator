package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func (f *fakeStore) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	out := make([]domain.SessionRecord, 0, len(f.sessions))
	for _, rec := range f.sessions {
		out = append(out, rec)
	}
	return out, nil
}

func conflictingPR(head string) domain.PullRequest {
	return domain.PullRequest{URL: "pr1", SessionID: "mer-1", Number: 7, Title: "fix it", Author: "agent-bot", HeadSHA: head, Mergeability: domain.MergeConflicting}
}

func openPR(head string) domain.PullRequest {
	return domain.PullRequest{URL: "pr1", SessionID: "mer-1", Number: 7, Title: "fix it", Author: "agent-bot", HeadSHA: head, Mergeability: domain.MergeMergeable}
}

func withActivity(rec domain.SessionRecord, state domain.ActivityState) domain.SessionRecord {
	rec.Activity.State = state
	return rec
}

func botComment(id, thread string, at time.Time) domain.PullRequestComment {
	return domain.PullRequestComment{
		ID: id, ThreadID: thread, Author: "wopr-review", IsBot: true, File: "a.go", Line: 3,
		Body: "<!-- meta -->Check for nil here.", URL: "pr1#" + id, CreatedAt: at, AutoInjectReview: true,
	}
}

// delivered writes the nudge record the reactions left on the ImmyBot PRs:
// each comment raised once, with no send time or head recorded.
func delivered(t *testing.T, st *fakeStore, comments ...domain.PullRequestComment) {
	t.Helper()
	log := domain.NudgeLog{Seen: map[string]string{}, Attempts: map[string]int{}}
	for _, c := range comments {
		observed := prCommentObservations([]domain.PullRequestComment{c})
		key := commentNudgeKey("pr1", observed[0])
		log.Seen[key] = reviewCommentsSignature(observed)
		log.Attempts[key] = 1
	}
	raw, err := json.Marshal(log)
	if err != nil {
		t.Fatal(err)
	}
	st.signatures["pr1"] = string(raw)
}

type sweepFixture struct {
	m     *Manager
	st    *fakeStore
	msg   *fakeMessenger
	now   time.Time
	calls []domain.SessionID
}

// idleWithDeliveredThread is #11824's state: an idle agent whose open PR has a
// bot thread AO delivered once, long ago, and nobody answered.
func idleWithDeliveredThread(t *testing.T) *sweepFixture {
	t.Helper()
	m, st, msg := newManager()
	f := &sweepFixture{m: m, st: st, msg: msg, now: time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)}
	m.clock = func() time.Time { return f.now }
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityIdle)
	st.prs["mer-1"] = []domain.PullRequest{openPR("head-1")}
	thread := botComment("c1", "T1", f.now.Add(-48*time.Hour))
	st.comments["pr1"] = []domain.PullRequestComment{thread}
	delivered(t, st, thread)
	return f
}

func (f *sweepFixture) sweep(t *testing.T) {
	t.Helper()
	resume := func(_ context.Context, id domain.SessionID) error {
		f.calls = append(f.calls, id)
		f.st.sessions[id] = withActivity(f.st.sessions[id], domain.ActivityIdle)
		return nil
	}
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
}

func (f *sweepFixture) log() domain.NudgeLog { return domain.ParseNudgeLog(f.st.signatures["pr1"]) }

func TestSweepPRFollowUpsRemindsAnIdleAgentOfADeliveredThread(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("want one reminder, got %v", f.msg.msgs)
	}
	got := f.msg.msgs[0]
	for _, want := range []string{"Still outstanding", "PR #7", "Review thread from @wopr-review on a.go:3: Check for nil here.", "pr1#c1", "PR: pr1"} {
		if !strings.Contains(got, want) {
			t.Fatalf("reminder lacks %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "meta") {
		t.Fatalf("reminder carries the comment's markup:\n%s", got)
	}

	f.now = f.now.Add(followUpAfter - time.Minute)
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("reminded again before %v: %v", followUpAfter, f.msg.msgs)
	}
	f.now = f.now.Add(time.Minute)
	f.sweep(t)
	if len(f.msg.msgs) != 2 {
		t.Fatalf("want a second reminder %v later, got %v", followUpAfter, f.msg.msgs)
	}
}

// An agent that answered a thread, even to decline it, is not asked again.
func TestSweepPRFollowUpsLeavesAThreadTheAgentAnswered(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.st.comments["pr1"] = append(f.st.comments["pr1"], domain.PullRequestComment{
		ID: "c2", ThreadID: "T1", Author: "agent-bot", File: "a.go", Line: 3, Body: "Leaving this: nil is impossible here.",
		CreatedAt: f.now.Add(-time.Hour), AutoInjectReview: true,
	})
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("reminded about an answered thread: %v", f.msg.msgs)
	}
}

func TestSweepPRFollowUpsLeavesAWorkingAgentAlone(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityActive, domain.ActivityWaitingInput} {
		f := idleWithDeliveredThread(t)
		f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], state)
		f.sweep(t)
		if len(f.msg.msgs) != 0 || len(f.calls) != 0 {
			t.Fatalf("%s: msgs=%v resumes=%v", state, f.msg.msgs, f.calls)
		}
	}
}

// After domain.PRFollowUpLimit reminders on one head AO stops, and the record
// says so for the board.
func TestSweepPRFollowUpsStopsAtTheLimit(t *testing.T) {
	f := idleWithDeliveredThread(t)
	for range domain.PRFollowUpLimit + 2 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if len(f.msg.msgs) != domain.PRFollowUpLimit {
		t.Fatalf("sent %d reminders, want %d", len(f.msg.msgs), domain.PRFollowUpLimit)
	}
	if !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("record does not say follow-ups ran out: %s", f.st.signatures["pr1"])
	}
}

// A push is the agent acting: the count starts again on the new head, after a
// fresh wait.
func TestSweepPRFollowUpsStartsAgainOnANewHead(t *testing.T) {
	f := idleWithDeliveredThread(t)
	for range domain.PRFollowUpLimit {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	f.st.prs["mer-1"] = []domain.PullRequest{openPR("head-2")}
	f.sweep(t)
	if len(f.msg.msgs) != domain.PRFollowUpLimit {
		t.Fatalf("reminded right after a push: %v", f.msg.msgs)
	}
	if f.log().FollowUpsExhausted("pr1", "head-2") {
		t.Fatal("a new head is still counted as exhausted")
	}
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if len(f.msg.msgs) != domain.PRFollowUpLimit+1 {
		t.Fatalf("no reminder on the new head after %v: %d msgs", followUpAfter, len(f.msg.msgs))
	}
}

// A session a restart left stopped is started on the first pass, then told
// about all of its open work in one message.
func TestSweepPRFollowUpsResumesAStoppedAgentThenListsEverything(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	pr := openPR("head-1")
	pr.CI = domain.CIFailing
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	log := f.log()
	log.Seen["ci:pr1"] = "failing:head-1"
	raw, _ := json.Marshal(log)
	f.st.signatures["pr1"] = string(raw)

	f.sweep(t)
	if len(f.calls) != 1 || len(f.msg.msgs) != 0 {
		t.Fatalf("first pass should only start the agent: resumes=%v msgs=%v", f.calls, f.msg.msgs)
	}
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("want one combined reminder, got %v", f.msg.msgs)
	}
	for _, want := range []string{"CI is failing.", "Review thread from @wopr-review"} {
		if !strings.Contains(f.msg.msgs[0], want) {
			t.Fatalf("reminder lacks %q:\n%s", want, f.msg.msgs[0])
		}
	}
}

// #11723's last thread: a bot comment whose line GitHub dropped once the code
// moved past it was never delivered. It is now, by the sweep if not before.
func TestSweepPRFollowUpsDeliversAnOutdatedBotThread(t *testing.T) {
	f := idleWithDeliveredThread(t)
	outdated := botComment("c1", "T1", f.now.Add(-time.Hour))
	outdated.Line = 0
	f.st.comments["pr1"] = []domain.PullRequestComment{outdated}
	f.st.signatures["pr1"] = ""
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "on a.go: Check for nil here.") {
		t.Fatalf("outdated bot thread not delivered: %v", f.msg.msgs)
	}
	f.now = f.now.Add(time.Minute)
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("delivered twice: %v", f.msg.msgs)
	}
}

// A stored thread the provider has since resolved is not raised, and is not
// re-read from the provider on every pass.
func TestSweepPRFollowUpsSkipsAThreadResolvedSinceThePoll(t *testing.T) {
	f := idleWithDeliveredThread(t)
	reader := &fakeReviewThreads{review: ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{{ID: "T1", Resolved: true}}}}
	f.m.SetReviewThreadReader(reader)
	f.sweep(t)
	f.now = f.now.Add(time.Minute)
	f.sweep(t)
	if len(f.msg.msgs) != 0 || reader.calls != 1 {
		t.Fatalf("msgs=%v reads=%d, want no reminder and one read", f.msg.msgs, reader.calls)
	}
}

// A conflict first seen while the agent was stopped got no nudge, and the
// observer never reacts again to an unchanged PR. The sweep starts the agent,
// and once it is back, tells it about the conflict, once.
func TestSweepPRFollowUpsResumesAStoppedAgentThenRaisesTheConflict(t *testing.T) {
	m, st, msg := newManager()
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityExited)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	var resumed []domain.SessionID
	resume := func(_ context.Context, id domain.SessionID) error {
		resumed = append(resumed, id)
		st.sessions[id] = withActivity(st.sessions[id], domain.ActivityIdle)
		return nil
	}

	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if len(resumed) != 1 || len(msg.msgs) != 0 {
		t.Fatalf("first pass should only start the agent: resumed=%v msgs=%v", resumed, msg.msgs)
	}
	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "merge conflicts on PR #7") {
		t.Fatalf("second pass should nudge the resumed agent once, got %v", msg.msgs)
	}
	// The record says when, for the board.
	got := domain.ParseNudgeLog(st.signatures["pr1"]).MergeConflictNudgedAt("pr1", "head-1")
	if !got.Equal(now) {
		t.Fatalf("conflict nudged at %v, want %v", got, now)
	}

	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if len(resumed) != 1 || len(msg.msgs) != 1 {
		t.Fatalf("a later pass repeated itself: resumed=%v msgs=%v", resumed, msg.msgs)
	}
}

// A conflict the agent was told about and then stopped on is picked up again
// once it has waited followUpAfter: the agent is started, then reminded.
func TestSweepPRFollowUpsPicksUpAConflictTheAgentLeft(t *testing.T) {
	m, st, msg := newManager()
	now := time.Date(2026, 12, 5, 17, 28, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = working("mer-1")
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}); err != nil {
		t.Fatal(err)
	}
	st.sessions["mer-1"] = withActivity(st.sessions["mer-1"], domain.ActivityExited)
	resumes := 0
	resume := func(_ context.Context, id domain.SessionID) error {
		resumes++
		st.sessions[id] = withActivity(st.sessions[id], domain.ActivityIdle)
		return nil
	}
	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if resumes != 0 || len(msg.msgs) != 1 {
		t.Fatalf("resumes=%d msgs=%v, want only the reaction's nudge before %v", resumes, msg.msgs, followUpAfter)
	}
	now = now.Add(followUpAfter)
	for range 2 {
		if err := m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if resumes != 1 || len(msg.msgs) != 2 || !strings.Contains(msg.msgs[1], "Merge conflicts with the base branch") {
		t.Fatalf("resumes=%d msgs=%v, want a resume then a reminder", resumes, msg.msgs)
	}
}

// The sweep follows the reaction's rules: nothing with the CI auto-fix switch
// off, and a stopped agent that will not stay up is started a few times only.
func TestSweepPRFollowUpsHonoursTheSwitchAndBoundsResumes(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityExited)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	resumes := 0
	resume := func(context.Context, domain.SessionID) error { resumes++; return nil }

	st.prPolicies["pr1"] = false
	if err := m.SweepPRFollowUps(ctx, resume); err != nil || resumes != 0 || len(msg.msgs) != 0 {
		t.Fatalf("switch off: err=%v resumes=%d msgs=%v", err, resumes, msg.msgs)
	}
	st.prPolicies["pr1"] = true
	for range 5 {
		if err := m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if resumes != followUpResumeAttempts {
		t.Fatalf("resumes = %d, want %d for an agent that never comes back", resumes, followUpResumeAttempts)
	}
	// Once AO stops starting it, the board is told a person has to look, and
	// a restart (a fresh resume budget) does not start it again for this head.
	if !domain.ParseNudgeLog(st.signatures["pr1"]).FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("record does not say AO stopped: %s", st.signatures["pr1"])
	}
	m.react = newReactionState()
	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if resumes != followUpResumeAttempts {
		t.Fatalf("started again after a restart: %d resumes", resumes)
	}
}

// A move to AO Cloud that is still pending is a person's to finish or roll
// back: the sweep does not start the agent, which would end the move.
func TestSweepPRFollowUpsLeavesASessionWithAPendingMove(t *testing.T) {
	m, st, msg := newManager()
	rec := withActivity(working("mer-1"), domain.ActivityExited)
	rec.MoveStarted = "move-1"
	st.sessions["mer-1"] = rec
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	resumes := 0
	if err := m.SweepPRFollowUps(ctx, func(context.Context, domain.SessionID) error { resumes++; return nil }); err != nil {
		t.Fatal(err)
	}
	if resumes != 0 || len(msg.msgs) != 0 {
		t.Fatalf("resumes=%d msgs=%v, want the session left alone", resumes, msg.msgs)
	}
}

// A PR stacked on an open PR another session owns is followed up too: its
// conflict is with the parent's branch, and the parent landing never clears
// it, so its agent is started to rebase onto that branch.
func TestSweepPRFollowUpsFollowsUpAPRStackedOnAnotherSessionsOpenPR(t *testing.T) {
	m, st, msg := newManager()
	child := conflictingPR("head-1")
	child.Host, child.Repo, child.SourceBranch, child.TargetBranch = "github.com", "o/r", "feat-child", "feat-parent"
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityExited)
	st.prs["mer-1"] = []domain.PullRequest{child}
	parent := domain.PullRequest{URL: "pr2", SessionID: "mer-2", Number: 6, Host: "github.com", Repo: "O/R", HeadSHA: "head-p", SourceBranch: "feat-parent", TargetBranch: "main", Mergeability: domain.MergeMergeable}
	st.sessions["mer-2"] = withActivity(working("mer-2"), domain.ActivityIdle)
	st.prs["mer-2"] = []domain.PullRequest{parent}
	resumes := 0
	resume := func(context.Context, domain.SessionID) error { resumes++; return nil }
	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if resumes != 1 || len(msg.msgs) != 0 {
		t.Fatalf("resumes=%d msgs=%v, want the stacked child's agent started", resumes, msg.msgs)
	}
	// Back up, it is told to rebase onto the parent's branch.
	st.sessions["mer-1"] = withActivity(st.sessions["mer-1"], domain.ActivityIdle)
	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "Rebase onto its base branch, feat-parent, and resolve them.") {
		t.Fatalf("msgs = %v, want the conflict raised toward the parent's branch", msg.msgs)
	}
}

// A nudge whose record could not be written is not lost: the next pass writes
// the record without sending the nudge again, so the board still learns when
// the conflict was raised.
func TestSweepPRFollowUpsRetriesARecordItCouldNotWrite(t *testing.T) {
	m, st, msg := newManager()
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityIdle)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	st.signatureWriteErr = errors.New("disk full")
	if err := m.SweepPRFollowUps(ctx, nil); err == nil {
		t.Fatal("want the failed write reported")
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("want the conflict raised once, got %v", msg.msgs)
	}
	st.signatureWriteErr = nil
	if err := m.SweepPRFollowUps(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("raised again: %v", msg.msgs)
	}
	if got := domain.ParseNudgeLog(st.signatures["pr1"]).MergeConflictNudgedAt("pr1", "head-1"); !got.Equal(now) {
		t.Fatalf("recorded conflict time = %v, want %v", got, now)
	}
}

// Failing CI the reaction never raised is raised by the sweep once, then
// followed up like any other item, not resent every pass.
func TestSweepPRFollowUpsRaisesUnraisedCIOnce(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.st.comments["pr1"] = nil
	pr := openPR("head-1")
	pr.CI = domain.CIFailing
	pr.CIObservedAt = f.now.Add(-time.Hour)
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	f.st.signatures["pr1"] = ""
	f.sweep(t)
	f.now = f.now.Add(time.Minute)
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "CI is failing.") {
		t.Fatalf("want CI raised once, got %v", f.msg.msgs)
	}
	for range domain.PRFollowUpLimit + 1 {
		f.now = f.now.Add(followUpAfter)
		f.sweep(t)
	}
	if len(f.msg.msgs) != 1+domain.PRFollowUpLimit || !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("sent %d, exhausted=%v", len(f.msg.msgs), f.log().FollowUpsExhausted("pr1", "head-1"))
	}
}

// A conflict that cleared and came back is new work: the agent that would not
// stay up for the first one is started again for it.
func TestSweepPRFollowUpsRestartsTheResumeBudgetWhenAConflictClears(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityExited)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	resumes := 0
	resume := func(context.Context, domain.SessionID) error { resumes++; return nil }
	for range followUpResumeAttempts + 1 {
		if err := m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if resumes != followUpResumeAttempts {
		t.Fatalf("resumes = %d, want %d", resumes, followUpResumeAttempts)
	}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}); err != nil {
		t.Fatal(err)
	}
	if err := m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if resumes != followUpResumeAttempts+1 {
		t.Fatalf("resumes = %d, want the returned conflict to start the agent again", resumes)
	}
}

// A conflict nudge built from an older read of the PR does not replace the
// record of the head the PR is on now.
func TestSendOnceDropsAConflictNudgeForAHeadThePRLeft(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityIdle)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-2")}
	stale := mergeConflictSignature(domain.MergeConflicting, "head-1")
	if _, err := m.sendOnce(ctx, "mer-1", "pr1", mergeConflictKey("pr1"), stale, "rebase", 0, true, feedbackFacts{}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 || m.seenSig(mergeConflictKey("pr1")) != "" {
		t.Fatalf("stale conflict sent: msgs=%v seen=%q", msg.msgs, m.seenSig(mergeConflictKey("pr1")))
	}
	current := mergeConflictSignature(domain.MergeConflicting, "head-2")
	if _, err := m.sendOnce(ctx, "mer-1", "pr1", mergeConflictKey("pr1"), current, "rebase", 0, true, feedbackFacts{}); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 {
		t.Fatalf("the current head's conflict was not sent: %v", msg.msgs)
	}
}

// Follow-ups that ran out on work since done do not count: a thread followed
// up as often as AO will and then resolved does not make the board read
// failing CI on the same head as given up on.
func TestSweepPRFollowUpsForgetsFollowUpsOfWorkThatIsDone(t *testing.T) {
	f := idleWithDeliveredThread(t)
	for range domain.PRFollowUpLimit {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatal("setup: the thread's follow-ups did not run out")
	}
	f.st.comments["pr1"] = nil // resolved
	pr := openPR("head-1")
	pr.CI = domain.CIFailing
	pr.CIObservedAt = f.now
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	f.sweep(t)
	if f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("the resolved thread still counts as given up on: %s", f.st.signatures["pr1"])
	}
}

// sweepThreadReader is a provider re-read for the sweep: a window, the
// threads a by-id read returns, and a hook run during the window read.
type sweepThreadReader struct {
	review ports.SCMReviewObservation
	byID   []ports.SCMReviewThreadObservation
	onRead func()
}

func (r *sweepThreadReader) ReviewThreads(context.Context, ports.SCMObservation) (ports.SCMReviewObservation, error) {
	if r.onRead != nil {
		r.onRead()
	}
	return r.review, nil
}

func (r *sweepThreadReader) ReviewThreadsByID(context.Context, ports.SCMObservation, []string) ([]ports.SCMReviewThreadObservation, error) {
	return r.byID, nil
}

// stoppedWithDeliveredThread is idleWithDeliveredThread with the agent stopped,
// and a resume that counts and leaves it stopped.
func stoppedWithDeliveredThread(t *testing.T) (*sweepFixture, func(context.Context, domain.SessionID) error, *int) {
	t.Helper()
	f := idleWithDeliveredThread(t)
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	resumes := 0
	return f, func(context.Context, domain.SessionID) error { resumes++; return nil }, &resumes
}

// A stopped agent is not started for a stored thread the provider has since
// resolved: the threads are checked before the resume, not after.
func TestSweepPRFollowUpsDoesNotStartAStoppedAgentForAResolvedThread(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	f.m.SetReviewThreadReader(&sweepThreadReader{review: ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{{ID: "T1", Resolved: true}}}})
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if *resumes != 0 {
		t.Fatalf("resumes = %d, want the agent left stopped", *resumes)
	}
}

// Each item has its own resume budget: a thread raised after another ran out
// starts the agent again, and the one that ran out stays given up on.
func TestSweepPRFollowUpsBudgetsResumesPerItem(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	for range followUpResumeAttempts + 1 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if *resumes != followUpResumeAttempts || !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("setup: resumes = %d, exhausted = %v", *resumes, f.log().FollowUpsExhausted("pr1", "head-1"))
	}
	second := botComment("c2", "T2", f.now.Add(-time.Hour))
	f.st.comments["pr1"] = append(f.st.comments["pr1"], second)
	log := f.log()
	observed := prCommentObservations([]domain.PullRequestComment{second})
	log.Seen[commentNudgeKey("pr1", observed[0])] = reviewCommentsSignature(observed)
	raw, _ := json.Marshal(log)
	f.st.signatures["pr1"] = string(raw)
	f.m.react = newReactionState()
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if *resumes != followUpResumeAttempts+1 {
		t.Fatalf("resumes = %d, want the new thread to start the agent", *resumes)
	}
	first := commentNudgeKey("pr1", prCommentObservations([]domain.PullRequestComment{botComment("c1", "T1", time.Time{})})[0])
	if got := f.log().FollowUps[first].Count; got != domain.PRFollowUpLimit {
		t.Fatalf("first thread's count = %d, want it still given up on", got)
	}
}

// Failing CI reads unstable, and every unstable poll re-arms the conflict
// nudge. That must not hand the CI work a fresh resume budget each time.
func TestSweepPRFollowUpsKeepsTheCIResumeBudgetThroughUnstablePolls(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	f.st.comments["pr1"] = nil
	pr := openPR("head-1")
	pr.CI = domain.CIFailing
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	f.st.signatures["pr1"] = `{"seen":{"ci:pr1":"failing:head-1"}}`
	for range followUpResumeAttempts + 2 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
		if err := f.m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Mergeability: domain.MergeUnstable}); err != nil {
			t.Fatal(err)
		}
	}
	if *resumes != followUpResumeAttempts {
		t.Fatalf("resumes = %d, want %d", *resumes, followUpResumeAttempts)
	}
}

// Work given up on before it was ever raised (the agent would not stay up)
// stays given up on after a restart.
func TestSweepPRFollowUpsKeepsUnraisedWorkGivenUpOnAfterARestart(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	f.st.comments["pr1"] = nil
	pr := openPR("head-1")
	pr.CI = domain.CIFailing
	pr.CIObservedAt = f.now.Add(-time.Hour)
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	f.st.signatures["pr1"] = ""
	for range followUpResumeAttempts + 1 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	f.m.react = newReactionState()
	f.now = f.now.Add(2 * followUpAfter)
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if *resumes != followUpResumeAttempts {
		t.Fatalf("resumes = %d, want no start after the restart", *resumes)
	}
}

// A partial review read can leave out a thread that is still open: it is read
// by id, not taken as resolved.
func TestSweepPRFollowUpsReadsAThreadAPartialReadLeftOutByID(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.m.SetReviewThreadReader(&sweepThreadReader{
		review: ports.SCMReviewObservation{Partial: true},
		byID:   []ports.SCMReviewThreadObservation{{ID: "T1"}},
	})
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("want the open thread reminded, got %v", f.msg.msgs)
	}
}

// An agent that started a turn while the sweep re-read its threads is not
// reminded mid-turn.
func TestSweepPRFollowUpsDoesNotRemindAnAgentThatJustStarted(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.m.SetReviewThreadReader(&sweepThreadReader{
		review: ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{{ID: "T1"}}},
		onRead: func() { f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityActive) },
	})
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("reminded a working agent: %v", f.msg.msgs)
	}
}

// A reminder that failed to send is not counted against the limit.
func TestSweepPRFollowUpsDoesNotCountAFailedSend(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.msg.err = errors.New("pane gone")
	if err := f.m.SweepPRFollowUps(ctx, nil); err == nil {
		t.Fatal("want the failed send reported")
	}
	for key, followUp := range f.log().FollowUps {
		if followUp.Count != 0 {
			t.Fatalf("%s counted %d reminders for a failed send", key, followUp.Count)
		}
	}
}

// pushingMessenger stands for a push that lands while a nudge is sent.
type pushingMessenger struct{ st *fakeStore }

func (p pushingMessenger) Send(context.Context, domain.SessionID, string) error {
	p.st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-2")}
	return nil
}

// A nudge records the head it was checked against, not one a push moved the
// PR to during the send.
func TestSendOnceRecordsTheHeadItChecked(t *testing.T) {
	st := newFakeStore()
	m := New(st, pushingMessenger{st})
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityIdle)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	sig := mergeConflictSignature(domain.MergeConflicting, "head-1")
	if _, err := m.sendOnce(ctx, "mer-1", "pr1", mergeConflictKey("pr1"), sig, "rebase", 0, true, feedbackFacts{}); err != nil {
		t.Fatal(err)
	}
	if got := m.sentHead(mergeConflictKey("pr1")); got != "head-1" {
		t.Fatalf("sent head = %q, want head-1", got)
	}
}

// Failing CI AO stopped following up stays given up on while a rerun is
// pending, and while the CI switch is off: neither says the CI passed, so a
// failure on the same head does not get a fresh set of reminders.
func TestSweepPRFollowUpsKeepsTheCICountWhileARerunIsPendingOrTheSwitchIsOff(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.st.comments["pr1"] = nil
	failing := openPR("head-1")
	failing.CI = domain.CIFailing
	f.st.prs["mer-1"] = []domain.PullRequest{failing}
	f.st.signatures["pr1"] = `{"seen":{"ci:pr1":"failing:head-1"}}`
	for range domain.PRFollowUpLimit + 1 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if len(f.msg.msgs) != domain.PRFollowUpLimit || !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("setup: sent %d, exhausted = %v", len(f.msg.msgs), f.log().FollowUpsExhausted("pr1", "head-1"))
	}
	pending := failing
	pending.CI = domain.CIPending
	f.st.prs["mer-1"] = []domain.PullRequest{pending}
	f.sweep(t)
	f.st.prs["mer-1"] = []domain.PullRequest{failing}
	f.st.prPolicies["pr1"] = false
	f.sweep(t)
	f.st.prPolicies["pr1"] = true
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if len(f.msg.msgs) != domain.PRFollowUpLimit {
		t.Fatalf("sent %d reminders, want no more after the rerun failed again on the same head", len(f.msg.msgs))
	}
}

// A thread AO stopped following up stays given up on while the review switch
// is off: turning it off does not answer the thread.
func TestSweepPRFollowUpsKeepsAThreadCountWhileTheSwitchIsOff(t *testing.T) {
	f := idleWithDeliveredThread(t)
	for range domain.PRFollowUpLimit {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	rec := f.st.sessions["mer-1"]
	rec.AutoInjectReview = false
	f.st.sessions["mer-1"] = rec
	f.sweep(t)
	rec.AutoInjectReview = true
	f.st.sessions["mer-1"] = rec
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if len(f.msg.msgs) != domain.PRFollowUpLimit || !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("sent %d, exhausted = %v; want the thread still given up on", len(f.msg.msgs), f.log().FollowUpsExhausted("pr1", "head-1"))
	}
}

// A thread the agent answered since the stored snapshot is not open work: a
// stopped agent is not started for it, from the window read or the by-id one.
func TestSweepPRFollowUpsDoesNotStartAStoppedAgentForAThreadItAnsweredSince(t *testing.T) {
	answered := func(at time.Time) ports.SCMReviewThreadObservation {
		return ports.SCMReviewThreadObservation{ID: "T1", Comments: []ports.SCMReviewCommentObservation{
			{ID: "c1", Author: "wopr-review", IsBot: true, CreatedAt: at.Add(-48 * time.Hour)},
			{ID: "c2", Author: "Agent-Bot", Body: "Fixed in abc123.", CreatedAt: at.Add(-time.Minute)},
		}}
	}
	for name, reader := range map[string]func(time.Time) *sweepThreadReader{
		"window": func(at time.Time) *sweepThreadReader {
			return &sweepThreadReader{review: ports.SCMReviewObservation{Threads: []ports.SCMReviewThreadObservation{answered(at)}}}
		},
		"by id": func(at time.Time) *sweepThreadReader {
			return &sweepThreadReader{review: ports.SCMReviewObservation{Partial: true}, byID: []ports.SCMReviewThreadObservation{answered(at)}}
		},
	} {
		f, resume, resumes := stoppedWithDeliveredThread(t)
		f.m.SetReviewThreadReader(reader(f.now))
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
		if *resumes != 0 {
			t.Fatalf("%s: resumes = %d, want the agent left stopped", name, *resumes)
		}
	}
}

// A resume the session refused without starting anything (a move export
// holds it) is not counted against the work's budget: once the session is
// free, the agent still gets every attempt.
func TestSweepPRFollowUpsDoesNotCountARefusedResume(t *testing.T) {
	f, _, _ := stoppedWithDeliveredThread(t)
	refuse, starts := true, 0
	resume := func(context.Context, domain.SessionID) error {
		if refuse {
			return errors.Join(ErrResumeRefused, errors.New("export in progress"))
		}
		starts++
		return nil
	}
	for range followUpResumeAttempts + 2 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatalf("a refused resume is reported: %v", err)
		}
	}
	if f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatal("refused resumes used up the budget")
	}
	refuse = false
	for range followUpResumeAttempts + 1 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if starts != followUpResumeAttempts {
		t.Fatalf("starts = %d, want %d once the session was free", starts, followUpResumeAttempts)
	}
}

// A draft its agent stopped on is unfinished work, followed up like any PR:
// immybot-322's conflicting draft, whose agent exited, gets it started, and
// immybot-325's idle agent is reminded of a thread it has not answered.
func TestSweepPRFollowUpsFollowsUpDrafts(t *testing.T) {
	m, st, _ := newManager()
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityExited)
	draft := conflictingPR("head-1")
	draft.Draft = true
	st.prs["mer-1"] = []domain.PullRequest{draft}
	resumes := 0
	if err := m.SweepPRFollowUps(ctx, func(context.Context, domain.SessionID) error { resumes++; return nil }); err != nil {
		t.Fatal(err)
	}
	if resumes != 1 {
		t.Fatalf("resumes = %d, want the conflicting draft's agent started", resumes)
	}

	f := idleWithDeliveredThread(t)
	pr := openPR("head-1")
	pr.Draft = true
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Review thread from @wopr-review") {
		t.Fatalf("want the draft's thread reminded, got %v", f.msg.msgs)
	}
}

// The sweep records, for the board, what it will next do about each PR and
// when: the next reminder after the one it just sent, nothing for a working
// agent, and starting a stopped one. The reminder says it comes first and
// which reminder it is.
func TestSweepPRFollowUpsRecordsItsPlanForTheBoard(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.sweep(t)
	if plan, ok := f.m.FollowUpPlan("pr1"); !ok || !plan.DueAt.Equal(f.now.Add(followUpAfter)) || plan.Reminders != 1 || plan.StartsAgent {
		t.Fatalf("after a reminder: plan = %+v (%v), want the next one in %v after one reminder", plan, ok, followUpAfter)
	}
	for _, want := range []string{"Deal with these before any other work", "(reminder 1 of 3)"} {
		if !strings.Contains(f.msg.msgs[0], want) {
			t.Fatalf("reminder lacks %q:\n%s", want, f.msg.msgs[0])
		}
	}

	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityActive)
	f.sweep(t)
	if plan, ok := f.m.FollowUpPlan("pr1"); ok {
		t.Fatalf("a working agent's PR has a plan: %+v", plan)
	}

	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	f.now = f.now.Add(followUpAfter)
	if err := f.m.SweepPRFollowUps(ctx, func(context.Context, domain.SessionID) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if plan, _ := f.m.FollowUpPlan("pr1"); !plan.StartsAgent || !plan.DueAt.Equal(f.now) {
		t.Fatalf("stopped agent: plan = %+v, want it started now", plan)
	}
}

// A PR claimed by another session since the sweep listed it is that session's:
// the stopped agent that used to own it is not started for it.
func TestSweepPRFollowUpsLeavesAPRAnotherSessionNowOwns(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	pr := openPR("head-1")
	pr.SessionID = "mer-2"
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if *resumes != 0 {
		t.Fatalf("resumes = %d, want the old owner left stopped", *resumes)
	}
	if _, ok := f.m.FollowUpPlan("pr1"); ok {
		t.Fatal("a plan was published for a PR the session no longer owns")
	}
}

// Work that finishes while the agent is working is forgotten then, not on the
// agent's next idle pass: CI that ran out of follow-ups and passed a rerun,
// then failed again on the same commit after the agent stopped, is new work.
func TestSweepPRFollowUpsForgetsFinishedWorkWhileTheAgentWorks(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	f.st.comments["pr1"] = nil
	pr := openPR("head-1")
	pr.CI = domain.CIFailing
	pr.CIObservedAt = f.now.Add(-time.Hour)
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	f.st.signatures["pr1"] = ""
	for range followUpResumeAttempts + 1 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("setup: CI not given up on: %s", f.st.signatures["pr1"])
	}
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityActive)
	pr.CI = domain.CIPassing
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("passing CI still counts as given up on: %s", f.st.signatures["pr1"])
	}
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	pr.CI = domain.CIFailing
	pr.CIObservedAt = f.now.Add(-time.Hour)
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if *resumes != followUpResumeAttempts+1 {
		t.Fatalf("resumes = %d, want the new failure to start the agent", *resumes)
	}
}

// The resume budget survives a restart: an agent started its last time just
// before the daemon restarted is not started again for the same work.
func TestSweepPRFollowUpsKeepsTheResumeBudgetAcrossARestart(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	for range followUpResumeAttempts {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if *resumes != followUpResumeAttempts || f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("setup: resumes = %d, exhausted = %v", *resumes, f.log().FollowUpsExhausted("pr1", "head-1"))
	}
	f.m.react = newReactionState()
	if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if *resumes != followUpResumeAttempts {
		t.Fatalf("resumes = %d, want no start after the restart", *resumes)
	}
	if !f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("record does not say AO stopped: %s", f.st.signatures["pr1"])
	}
}

// heldChatStore reports a usage-limit hold on every Chat conversation.
type heldChatStore struct{ *fakeStore }

func (heldChatStore) ConversationForSession(_ context.Context, id domain.SessionID) (domain.ConversationRecord, error) {
	return domain.ConversationRecord{ID: "conv-" + string(id)}, nil
}

func (heldChatStore) ConversationQueueHeld(context.Context, string, time.Time) (bool, error) {
	return true, nil
}

// A usage limit holds a Chat session's queue: a reminder sent then waits there
// instead of reaching the agent, so the sweep sends and counts none until the
// hold lifts.
func TestSweepPRFollowUpsWaitsOutAChatUsageLimit(t *testing.T) {
	f := idleWithDeliveredThread(t)
	rec := f.st.sessions["mer-1"]
	rec.Mode = domain.SessionModeChat
	f.st.sessions["mer-1"] = rec
	f.m.store = heldChatStore{f.st}
	for range domain.PRFollowUpLimit + 1 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if len(f.msg.msgs) != 0 || f.log().FollowUpsExhausted("pr1", "head-1") {
		t.Fatalf("msgs=%v record=%s, want nothing sent or counted under the hold", f.msg.msgs, f.st.signatures["pr1"])
	}
	f.m.store = f.st
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs=%v, want the reminder once the hold lifts", f.msg.msgs)
	}
}

// A start is counted on disk before it happens: when the count cannot be
// written the agent is not started, and the count is given back so the work
// keeps its whole budget for when writes work again.
func TestSweepPRFollowUpsStartsNoAgentItCouldNotCount(t *testing.T) {
	f, resume, resumes := stoppedWithDeliveredThread(t)
	f.st.signatureWriteErr = errors.New("disk full")
	if err := f.m.SweepPRFollowUps(ctx, resume); err == nil {
		t.Fatal("want the failed write reported")
	}
	if *resumes != 0 {
		t.Fatalf("resumes = %d, want no start without a recorded count", *resumes)
	}
	f.st.signatureWriteErr = nil
	for range followUpResumeAttempts + 1 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if *resumes != followUpResumeAttempts {
		t.Fatalf("resumes = %d, want the whole budget of %d", *resumes, followUpResumeAttempts)
	}
}

// claimsStore reports each session's report claims.
type claimsStore struct {
	*fakeStore
	claims map[domain.SessionID]domain.ReportClaims
}

func (c claimsStore) ListReportClaims(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.ReportClaims, error) {
	out := map[domain.SessionID]domain.ReportClaims{}
	for _, id := range ids {
		if claims, ok := c.claims[id]; ok {
			out[id] = claims
		}
	}
	return out, nil
}

// immybot-451: an agent that asked something is waiting on an answer, not
// leaving work, so the sweep sends it nothing and does not start it. A later
// checkpoint restating the hold keeps it; a message from a person or another
// session (its orchestrator answering) ends it.
type usageLimitStore struct {
	*fakeStore
	resumes map[domain.SessionID]time.Time
}

func (u usageLimitStore) ListFailedLatestTurns(context.Context, []domain.SessionID) (map[domain.SessionID]domain.LatestTurnFacts, error) {
	out := map[domain.SessionID]domain.LatestTurnFacts{}
	for id, at := range u.resumes {
		out[id] = domain.LatestTurnFacts{Error: "You've hit your limit", UsageLimitResumesAt: at}
	}
	return out, nil
}

// lateLimitStore reports a usage-limit resume only from its second read on: a
// limit that refused a prompt after the pass read the sessions.
type lateLimitStore struct {
	*fakeStore
	reads int
	at    time.Time
}

func (u *lateLimitStore) ListFailedLatestTurns(context.Context, []domain.SessionID) (map[domain.SessionID]domain.LatestTurnFacts, error) {
	u.reads++
	if u.reads == 1 {
		return nil, nil
	}
	return map[domain.SessionID]domain.LatestTurnFacts{"mer-1": {UsageLimitResumesAt: u.at}}, nil
}

type failingLimitStore struct {
	*fakeStore
	reads int
}

func (u *failingLimitStore) ListFailedLatestTurns(context.Context, []domain.SessionID) (map[domain.SessionID]domain.LatestTurnFacts, error) {
	u.reads++
	if u.reads == 1 {
		return nil, nil
	}
	return nil, errors.New("database is locked")
}

// A check that cannot read the schedule starts nothing and spends nothing.
func TestSweepPRFollowUpsStartsNothingWhenTheLimitCheckFails(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	store := &failingLimitStore{fakeStore: f.st}
	f.m.store = store
	f.now = f.now.Add(followUpAfter)
	resume := func(_ context.Context, id domain.SessionID) error {
		f.calls = append(f.calls, id)
		return nil
	}
	if err := f.m.SweepPRFollowUps(context.Background(), resume); err == nil {
		t.Fatal("sweep hid the failed read")
	}
	if store.reads != 2 || len(f.calls) != 0 {
		t.Fatalf("reads = %d, resumes = %v, want the agent left stopped", store.reads, f.calls)
	}
}

func TestSweepPRFollowUpsChecksTheLimitAgainBeforeStartingAnAgent(t *testing.T) {
	f := idleWithDeliveredThread(t)
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	store := &lateLimitStore{fakeStore: f.st, at: f.now.Add(3 * time.Hour)}
	f.m.store = store
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if store.reads != 2 || len(f.calls) != 0 {
		t.Fatalf("reads = %d, resumes = %v, want the limit read again and the agent left stopped", store.reads, f.calls)
	}
}

// An agent a usage limit stopped is resumed by AO at the reset: until then the
// sweep neither reminds it nor starts it, which would only meet the limit again.
func TestSweepPRFollowUpsLeavesAnAgentWaitingOutAUsageLimit(t *testing.T) {
	f := idleWithDeliveredThread(t)
	store := usageLimitStore{fakeStore: f.st, resumes: map[domain.SessionID]time.Time{"mer-1": f.now.Add(3 * time.Hour)}}
	f.m.store = store
	for range domain.PRFollowUpLimit + 1 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want nothing sent while it waits out its limit", f.msg.msgs)
	}
	if _, ok := f.m.FollowUpPlan("pr1"); ok {
		t.Fatal("a follow-up was planned for an agent waiting out its limit")
	}
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	f.sweep(t)
	if len(f.calls) != 0 {
		t.Fatalf("resumes = %v, want the limited agent left stopped", f.calls)
	}
	delete(store.resumes, "mer-1")
	f.sweep(t)
	if len(f.calls) != 1 {
		t.Fatalf("resumes = %v, want the follow-up once no resume is scheduled", f.calls)
	}
}

func TestSweepPRFollowUpsLeavesAnAgentWaitingOnAPersonsAnswer(t *testing.T) {
	f := idleWithDeliveredThread(t)
	asked := f.now.Add(-2 * time.Hour)
	question := domain.ReportRecord{State: domain.ReportNeedsInput, Note: "Push?", CreatedAt: asked}
	store := claimsStore{fakeStore: f.st, claims: map[domain.SessionID]domain.ReportClaims{"mer-1": {Latest: question, Hold: question}}}
	f.m.store = store
	for range domain.PRFollowUpLimit + 1 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want nothing sent while it waits on a person", f.msg.msgs)
	}
	if _, ok := f.m.FollowUpPlan("pr1"); ok {
		t.Fatal("a follow-up was planned for an agent waiting on a person")
	}
	stopped := f.st.sessions["mer-1"]
	f.st.sessions["mer-1"] = withActivity(stopped, domain.ActivityExited)
	f.sweep(t)
	if len(f.calls) != 0 {
		t.Fatalf("resumes = %v, want a waiting agent left stopped", f.calls)
	}
	f.st.sessions["mer-1"] = stopped
	// A checkpoint restating the hold does not end it.
	store.claims["mer-1"] = domain.ReportClaims{Latest: domain.ReportRecord{State: domain.ReportCheckpoint, Note: "Still holding", CreatedAt: asked.Add(time.Hour)}, Hold: question}
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want a restated hold to keep the agent left alone", f.msg.msgs)
	}
	// Its orchestrator answered, and the agent has not reported since.
	store.claims["mer-1"] = domain.ReportClaims{Latest: question, Hold: question, Answered: true}
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the follow-up once the hold ended", f.msg.msgs)
	}
}
