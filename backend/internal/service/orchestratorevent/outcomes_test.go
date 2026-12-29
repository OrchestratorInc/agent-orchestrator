package orchestratorevent

import (
	"cmp"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

type outcomeRig struct {
	*flow
	o *Outcomes
	h *HealthLoop
	// notes are the tells shown in the chat.
	notes    []domain.OrchestratorMessage
	shown    []domain.OrchestratorMessage
	attended bool
	// alerts are the notifications sent, and wants is which messages send one.
	alerts []ports.NotificationIntent
	wants  domain.OrchestratorNotifications
	// notifyErr fails the next notification.
	notifyErr error
	// replies is what the orchestrator ended each turn by saying, by turn id.
	replies map[string]string
	users   map[string][]string
	// resent is the turn a stopped wake's input was sent again in, by turn id.
	resent map[string]string
	// turnOver ends every turn the orchestrator was given; until then each wake's turn is running.
	turnOver *bool
	// turnState is how those turns ended; empty means completed.
	turnState *domain.TurnState
	// questions are the cards turns left unanswered, by turn id.
	questions map[string]string
	// subagentTurns are the turns that brought a subagent's results.
	subagentTurns map[string]bool
	// sessionMessageTurns are turns opened by another session's direct message.
	sessionMessageTurns map[string]bool
	sessionMsgErr       *error
	replyErr            *error
	questionErr         *error
	// recordErr fails the next chat message.
	recordErr error
}

type replyStore struct {
	OutcomeStore
	replies         map[string]string
	turnOver        *bool
	turnState       *domain.TurnState
	users           map[string][]string
	resent          map[string]string
	open            map[string]string
	subagents       map[string]bool
	sessionMessages map[string]bool
	sessionMsgErr   *error
	replyErr        *error
	questionErr     *error
}

func (s replyStore) TurnFromSubagent(_ context.Context, turnID string) (bool, error) {
	return s.subagents[turnID], nil
}

func (s replyStore) TurnFromSessionMessage(ctx context.Context, turnID string) (bool, error) {
	if s.sessionMsgErr != nil && *s.sessionMsgErr != nil {
		err := *s.sessionMsgErr
		*s.sessionMsgErr = nil
		return false, err
	}
	if s.sessionMessages[turnID] {
		return true, nil
	}
	return s.OutcomeStore.TurnFromSessionMessage(ctx, turnID)
}

func (s replyStore) OpenQuestionText(_ context.Context, turnID string) (string, error) {
	if s.questionErr != nil && *s.questionErr != nil {
		err := *s.questionErr
		*s.questionErr = nil
		return "", err
	}
	return s.open[turnID], nil
}

func (s replyStore) WakeTurnReply(_ context.Context, turnID string) (domain.TurnState, string, error) {
	if s.replyErr != nil && *s.replyErr != nil {
		err := *s.replyErr
		*s.replyErr = nil
		return "", "", err
	}
	if !*s.turnOver {
		return "", "", nil
	}
	if *s.turnState != "" {
		return *s.turnState, "", nil
	}
	return domain.TurnStateCompleted, s.replies[turnID], nil
}

func (s replyStore) WakeTurnUser(_ context.Context, turnID string) (string, bool, []string, error) {
	said, joined := s.users[turnID]
	return cmp.Or(s.resent[turnID], turnID), joined, said, nil
}

func newOutcomeRig(t *testing.T) *outcomeRig {
	t.Helper()
	r := &outcomeRig{flow: newFlow(t), replies: map[string]string{}, users: map[string][]string{}, resent: map[string]string{}, questions: map[string]string{}, subagentTurns: map[string]bool{}, sessionMessageTurns: map[string]bool{}, sessionMsgErr: new(error), replyErr: new(error), questionErr: new(error), turnOver: new(bool), turnState: new(domain.TurnState), wants: domain.DefaultOrchestratorNotifications()}
	// The digest tests run with the user's digest on; digest_off_test.go covers it off.
	r.editConfig(func(c *domain.ProjectConfig) { c.Digest.Enabled = true })
	r.o = NewOutcomes(OutcomeDeps{
		ArtifactDir: func(id domain.SessionID) string { return filepath.Join(r.artifacts, string(id)) },
		Store:       replyStore{OutcomeStore: r.store, replies: r.replies, turnOver: r.turnOver, turnState: r.turnState, users: r.users, resent: r.resent, open: r.questions, subagents: r.subagentTurns, sessionMessages: r.sessionMessageTurns, sessionMsgErr: r.sessionMsgErr, replyErr: r.replyErr, questionErr: r.questionErr}, Mode: func(context.Context) domain.OrchestratorMode { return r.mode },
		Record: func(_ context.Context, _ domain.SessionID, msg domain.OrchestratorMessage) error {
			if err := r.recordErr; err != nil {
				r.recordErr = nil
				return err
			}
			r.shown = append(r.shown, msg)
			if msg.Kind == domain.OrchestratorMessageTell {
				r.notes = append(r.notes, msg)
			}
			return nil
		},
		Notify: func(_ context.Context, in ports.NotificationIntent) error {
			if err := r.notifyErr; err != nil {
				r.notifyErr = nil
				return err
			}
			r.alerts = append(r.alerts, in)
			return nil
		},
		Notifications: func(context.Context) domain.OrchestratorNotifications { return r.wants },
		Attended:      func() bool { return r.attended },
		Now:           func() time.Time { return r.now },
	})
	r.coordinator.SetWakeComposer(r.o)
	r.h = r.healthLoop(domain.OrchestratorModeV2)
	r.h.AddTickHook(r.o)
	r.h.SetDigestDelivery(r.o.DeliverDigest)
	r.o.d.Poke = r.h.Poke
	return r
}

func (r *outcomeRig) endWith(reply string) wakeResult {
	r.t.Helper()
	w := openWake{Key: r.o.d.NewKey(), ProjectID: "proj", SessionID: r.orchestratorID(), StartedAt: r.now}
	res, err := r.o.endWake(r.ctx, w, reply, "final reply")
	if err != nil {
		r.t.Fatal(err)
	}
	return res
}

// endWakeTurn ends the latest wake's turn with reply, as the orchestrator's turn end does.
func (r *outcomeRig) endWakeTurn(reply string) {
	r.t.Helper()
	*r.turnOver = true
	r.replies[fmt.Sprintf("turn-%d", len(r.delivery.sent))] = reply
	rec, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		r.t.Fatal(err)
	}
	r.o.TurnEnded(r.ctx, rec)
}

// held is how many tells wait for the user to stop writing.
func (r *outcomeRig) held() int {
	r.o.mu.Lock()
	defer r.o.mu.Unlock()
	return len(r.o.held)
}

// queueDigest adds a line to the user's digest, as a paused tell or an old done report would.
func (r *outcomeRig) queueDigest(text string) {
	r.t.Helper()
	if _, err := r.o.queue(r.ctx, "proj", r.o.d.NewKey(), text); err != nil {
		r.t.Fatal(err)
	}
}

func (r *outcomeRig) pendingDigestTexts() []string {
	r.t.Helper()
	items, err := r.store.ListPendingOrchestratorDigestItems(r.ctx)
	if err != nil {
		r.t.Fatal(err)
	}
	var out []string
	for _, item := range items {
		out = append(out, item.Text)
	}
	return out
}

func (r *outcomeRig) userWrites() {
	r.t.Helper()
	rec, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		r.t.Fatal(err)
	}
	r.userSends(rec)
}

// digests are the "While you were away" messages shown in the orchestrator's chat.
func (r *outcomeRig) digests() []domain.OrchestratorMessage {
	var out []domain.OrchestratorMessage
	for _, m := range r.shown {
		if m.Kind == domain.OrchestratorMessageDigest {
			out = append(out, m)
		}
	}
	return out
}

// userSends is a message the user sent and the chat accepted, with the note going along.
func (r *outcomeRig) userSends(orchestrator domain.SessionRecord) string {
	note, accepted := r.o.UserMessage(r.ctx, orchestrator)
	accepted(true)
	return note
}

func TestDoneWithAWatchWakesNowSayingTheWatchFired(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	if _, err := r.followUps().Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), WorkerID: worker, State: "done", Instruction: "merge it"}); err != nil {
		t.Fatal(err)
	}
	rec := r.report(worker, domain.ReportDone, "PR ready")
	if got := r.get(rec.ID); got.FilterDecision != domain.ReportFilterWake || got.FilterReason != domain.ReportReasonWatchFired {
		t.Fatalf("report = %+v", got)
	}
	r.runDue()
	if len(r.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v", r.delivery.sent)
	}
	msg := r.delivery.sent[0].message
	for _, want := range []string{"Why you woke:", "Your watch on", "What's new:", "PR ready", "Status:", "after your last command"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("wake is missing %q:\n%s", want, msg)
		}
	}
	if got := r.get(rec.ID); got.WakeKey == "" {
		t.Fatalf("delivered report has no wake key: %+v", got)
	}
}

func TestDoneSatisfiesAMatchingTimerEarly(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	timer, err := r.followUps().Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), Delay: time.Hour, WorkerID: worker, Instruction: "check on the build"})
	if err != nil {
		t.Fatal(err)
	}
	rec := r.report(worker, domain.ReportDone, "build fixed")
	r.runDue()
	if got := r.followUp(timer.ID); got.Status != domain.FollowUpFired || got.FiredReportID != rec.ID {
		t.Fatalf("timer = %+v", got)
	}
	if got := r.get(rec.ID); got.FilterReason != domain.ReportReasonTimerSatisfied {
		t.Fatalf("report = %+v", got)
	}
	if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "closed early") {
		t.Fatalf("submissions = %+v", r.delivery.sent)
	}
}

func TestUnwatchedDoneRidesAlongAndReachesTheDigestWithinAnHour(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDoneReports(domain.DoneReportsLog)
	finisher, busy := r.session(domain.KindWorker), r.session(domain.KindWorker)
	r.setActivity(busy, domain.ActivityActive)
	if _, err := r.followUps().Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), Delay: 3 * time.Hour, Instruction: "unrelated check"}); err != nil {
		t.Fatal(err)
	}
	rec := r.report(finisher, domain.ReportDone, "docs updated")
	if got := r.get(rec.ID); got.FilterReason != domain.ReportReasonNoWatch {
		t.Fatalf("report = %+v", got)
	}
	r.now = r.now.Add(30 * time.Minute)
	r.settle(r.h)
	if len(r.delivery.sent) != 0 || len(r.pendingDigestTexts()) != 0 {
		t.Fatalf("woke or queued before an hour: %+v %v", r.delivery.sent, r.pendingDigestTexts())
	}
	r.now = r.now.Add(31 * time.Minute)
	r.tick(r.h)
	if texts := r.pendingDigestTexts(); len(texts) != 1 || !strings.Contains(texts[0], "docs updated") {
		t.Fatalf("digest = %v", texts)
	}
	// The user hears of it through the digest; the orchestrator still gets the note on its next wake.
	if got := r.get(rec.ID); got.DeliveryState != domain.ReportPending || got.FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("report = %+v, want still riding along", got)
	}
	r.userWrites()
	if digests := r.digests(); len(digests) != 1 || !strings.Contains(strings.Join(digests[0].Items, " "), "docs updated") {
		t.Fatalf("chat = %+v", r.shown)
	}
	if len(r.notes) != 0 {
		t.Fatalf("notifications = %+v, want the digest in the chat only", r.notes)
	}
	r.userWrites()
	r.tick(r.h)
	if len(r.digests()) != 1 || len(r.delivery.sent) != 0 {
		t.Fatalf("delivered twice or woke: %+v %+v", r.shown, r.delivery.sent)
	}
	r.report(busy, domain.ReportNeedsInput, "which region?")
	r.afterGather()
	if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "docs updated") {
		t.Fatalf("submissions = %+v, want the done note riding along on the next wake", r.delivery.sent)
	}
}

func TestHeldDoneReachesTheDigestOnceAcrossARestart(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDoneReports(domain.DoneReportsLog)
	finisher, busy := r.session(domain.KindWorker), r.session(domain.KindWorker)
	r.setActivity(busy, domain.ActivityActive)
	rec := r.report(finisher, domain.ReportDone, "shipped")
	r.tick(r.h)
	r.now = r.now.Add(2 * time.Hour)
	for range 2 {
		restarted := NewOutcomes(OutcomeDeps{Store: r.store, Mode: r.o.d.Mode, Record: r.o.d.Record, Now: r.o.d.Now})
		h := r.healthLoop(domain.OrchestratorModeV2)
		h.AddTickHook(restarted)
		r.tick(h)
	}
	if texts := r.pendingDigestTexts(); len(texts) != 1 {
		t.Fatalf("digest after restarts = %v, want one item", texts)
	}
	if got := r.get(rec.ID); got.DeliveryState != domain.ReportPending {
		t.Fatalf("report = %+v, want still waiting for the orchestrator", got)
	}
	r.userWrites()
	r.userWrites()
	if len(r.digests()) != 1 {
		t.Fatalf("chat = %+v, want the done delivered once", r.shown)
	}
}

func TestSweepNeverRetiresADoneReport(t *testing.T) {
	r := newOutcomeRig(t)
	finisher, busy := r.session(domain.KindWorker), r.session(domain.KindWorker)
	r.setActivity(busy, domain.ActivityActive)
	rec := r.report(finisher, domain.ReportDone, "shipped")
	checkpoint := r.report(finisher, domain.ReportCheckpoint, "tidying")
	r.now = r.now.Add(RideAlongLimit + time.Hour)
	r.tick(r.healthLoop(domain.OrchestratorModeV1))
	if got := r.get(rec.ID); got.DeliveryState != domain.ReportPending {
		t.Fatalf("done after the sweep = %+v", got)
	}
	if got := r.get(checkpoint.ID); got.DeliveryState != domain.ReportAcknowledged {
		t.Fatalf("checkpoint after the sweep = %+v", got)
	}
}

func (r *outcomeRig) endTurn() {
	r.t.Helper()
	*r.turnOver = true
	r.now = r.now.Add(WakeSettle + time.Second)
	r.setActivity(r.orchestratorID(), domain.ActivityIdle)
	r.tick(r.h)
}

func TestWakeEndedWithNoReplyIsSilentEvenForABlockedWorker(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportBlocked, "Which region should I deploy to?")
	r.afterGather()
	if len(r.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v", r.delivery.sent)
	}
	// The orchestrator answered the worker itself and wrote nothing for the user.
	r.endTurn()
	if len(r.notes) != 0 || len(r.pendingDigestTexts()) != 0 || len(r.o.open) != 0 {
		t.Fatalf("notes = %+v digest = %v open = %+v, want the wake ended silently", r.notes, r.pendingDigestTexts(), r.o.open)
	}
}

// A wake whose turn gave no answer tells the user what the worker needs, in plain facts.
func TestWakeWithoutAnAnswerTellsTheFacts(t *testing.T) {
	for _, state := range []domain.TurnState{domain.TurnStateFailed, domain.TurnStateInterrupted, domain.TurnStateRecovered} {
		t.Run(string(state), func(t *testing.T) {
			r := newOutcomeRig(t)
			r.report(r.session(domain.KindWorker), domain.ReportBlocked, "Which region?")
			r.afterGather()
			*r.turnState = state
			r.endWakeTurn("Let me check B's PR.")
			if len(r.notes) != 1 || !strings.HasSuffix(r.notes[0].Text, "needs your input: Which region?") {
				t.Fatalf("notes = %+v, want the blocked worker's question", r.notes)
			}
		})
	}
	t.Run("no turn recorded, as in a terminal", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.report(r.session(domain.KindWorker), domain.ReportBlocked, "Which region?")
		r.afterGather()
		r.o.mu.Lock()
		for _, wakes := range r.o.open {
			for _, w := range wakes {
				w.TurnID = ""
			}
		}
		r.o.mu.Unlock()
		r.endTurn()
		if len(r.notes) != 1 || len(r.o.open) != 0 {
			t.Fatalf("notes = %+v open = %+v, want the facts told once", r.notes, r.o.open)
		}
	})
	t.Run("nothing needs the user", func(t *testing.T) {
		r := newOutcomeRig(t)
		worker := r.session(domain.KindWorker)
		if _, err := r.followUps().Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), WorkerID: worker, State: string(domain.ReportDone), Instruction: "start C"}); err != nil {
			t.Fatal(err)
		}
		r.report(worker, domain.ReportDone, "merged")
		r.afterGather()
		if len(r.o.open) != 1 {
			t.Fatalf("open = %+v, want the watched done to wake", r.o.open)
		}
		*r.turnState = domain.TurnStateFailed
		r.endWakeTurn("")
		if len(r.notes) != 0 || len(r.o.open) != 0 {
			t.Fatalf("notes = %+v open = %+v, want it silent", r.notes, r.o.open)
		}
	})
}

func TestTimerWakeEndedWithNoReplyIsOnlyLogged(t *testing.T) {
	r := newOutcomeRig(t)
	if _, err := r.followUps().Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), Delay: 10 * time.Minute, Instruction: "check CI"}); err != nil {
		t.Fatal(err)
	}
	r.now = r.now.Add(11 * time.Minute)
	r.tick(r.h)
	if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "Timer 'check CI' fired.") {
		t.Fatalf("submissions = %+v", r.delivery.sent)
	}
	r.endTurn()
	if len(r.notes) != 0 || len(r.o.open) != 0 {
		t.Fatalf("notes = %+v, open = %+v", r.notes, r.o.open)
	}
}

func TestWakeEndingTellsTheUserTheFinalReply(t *testing.T) {
	cases := map[string]struct {
		reply string
		tell  bool
	}{
		"a question is told":     {reply: "PR is ready. Should I release it?", tell: true},
		"a statement is told":    {reply: "Merged the docs PR.", tell: true},
		"no reply sends nothing": {},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			r := newOutcomeRig(t)
			worker := r.session(domain.KindWorker)
			if _, err := r.followUps().Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), WorkerID: worker, State: "done", Instruction: "release it"}); err != nil {
				t.Fatal(err)
			}
			r.report(worker, domain.ReportDone, "PR ready")
			r.runDue()
			if len(r.delivery.sent) != 1 {
				t.Fatalf("submissions = %+v", r.delivery.sent)
			}
			r.replies["turn-1"] = tc.reply
			r.endTurn()
			if got := len(r.notes) == 1 && r.notes[0].Text == tc.reply && len(r.shown) == 1; got != tc.tell {
				t.Fatalf("notifications = %+v chat = %+v, want tell=%v", r.notes, r.shown, tc.tell)
			}
			if !tc.tell && (len(r.notes) != 0 || len(r.shown) != 0) {
				t.Fatalf("sent with no reply: notes %+v chat %+v", r.notes, r.shown)
			}
			if digest := r.pendingDigestTexts(); len(digest) != 0 {
				t.Fatalf("digest = %v, want nothing digested", digest)
			}
		})
	}
}

func TestDigestMarkedReplyGoesToTheDigestOnlyWhenItIsOn(t *testing.T) {
	for _, on := range []bool{true, false} {
		r := newOutcomeRig(t)
		r.editConfig(func(c *domain.ProjectConfig) { c.Digest.Enabled = on })
		res := r.endWith("[Digest]  A merged the schema change.")
		digest := r.pendingDigestTexts()
		if on && (len(digest) != 1 || digest[0] != "A merged the schema change." || res.Outcome != domain.WakeOutcomeDigest) {
			t.Fatalf("digest on: pending %v result %+v, want the line without its marker", digest, res)
		}
		told := len(r.notes) == 1 && r.notes[0].Text == "A merged the schema change."
		if on && len(r.notes) != 0 || !on && !told || len(r.alerts) != 0 {
			t.Fatalf("digest on=%v: chat %+v alerts %+v, want it told only while there is no digest to keep it", on, r.notes, r.alerts)
		}
		if !on && len(digest) != 0 {
			t.Fatalf("digest off: pending %v, want none", digest)
		}
	}
	r := newOutcomeRig(t)
	if res := r.endWith("[digest]"); res.Outcome != domain.WakeOutcomeSilent || len(r.pendingDigestTexts()) != 0 || len(r.notes) != 0 {
		t.Fatalf("a bare marker = %+v, want silent", res)
	}
	if r.endWith("See [digest] below."); len(r.notes) != 1 {
		t.Fatalf("notes = %+v, want a marker mid-reply told as written", r.notes)
	}
}

func TestDigestReplyOutsideAWakeEndsAtOnce(t *testing.T) {
	replied := func(r *outcomeRig, turnID, reply string, byUser ...bool) {
		r.t.Helper()
		orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
		if err != nil {
			r.t.Fatal(err)
		}
		r.o.TurnReplied(r.ctx, orchestrator, turnID, reply, len(byUser) > 0 && byUser[0])
	}
	for _, on := range []bool{true, false} {
		r := newOutcomeRig(t)
		r.setDigest(on)
		replied(r, "turn-review", "**[digest]** #12688 passed review.")
		got := r.pendingDigestTexts()
		if on && (len(got) != 1 || got[0] != "#12688 passed review.") {
			t.Fatalf("digest on: pending %v, want the line without its marker, stored before any tick", got)
		}
		if !on && len(got) != 0 {
			t.Fatalf("digest off: pending %v, want none", got)
		}
		told := len(r.shown) == 1 && r.shown[0].Text == "#12688 passed review."
		if on && len(r.shown) != 0 || !on && !told || len(r.alerts) != 0 {
			t.Fatalf("digest on=%v: chat %+v alerts %+v, want it told only while there is no digest", on, r.shown, r.alerts)
		}
	}

	early := newOutcomeRig(t)
	early.setDigest(false)
	replied(early, "turn-early", "[digest] All green.")
	w := openWake{Key: "k", ProjectID: "proj", SessionID: early.orchestratorID(), TurnID: "turn-early", StartedAt: early.now}
	if _, err := early.o.endWake(early.ctx, w, "[digest] All green.", ""); err != nil || len(early.shown) != 1 {
		t.Fatalf("chat %+v, %v; want a reply that beat its wake's registration told once", early.shown, err)
	}

	early.setPaused(true)
	early.subagentTurns["turn-sub"] = true
	replied(early, "turn-sub", "[digest] Use Decimal for money.")
	if len(early.shown) != 2 || len(early.o.held) != 0 {
		t.Fatalf("chat %+v held %+v; want a subagent's answer shown despite the pause", early.shown, early.o.held)
	}

	r := newOutcomeRig(t)
	replied(r, "turn-bare", "[digest]")
	replied(r, "turn-plain", "#12688 passed review.")
	replied(r, "turn-question", "[digest] Both pass. Merge #12688 now?")
	replied(r, "turn-ask", "\u00a0> **[Digest]** Nothing new since the merge.", true)
	if got := r.pendingDigestTexts(); len(got) != 1 || got[0] != "Nothing new since the merge." {
		t.Fatalf("pending %v, want only the marked statement, nothing from a bare marker or an unmarked reply", got)
	}
	if len(r.notes) != 1 || r.notes[0].Text != "Both pass. Merge #12688 now?" || r.notes[0].TurnID != "turn-question" {
		t.Fatalf("notes = %+v, want the question told on its turn", r.notes)
	}

	// While the user is writing, a question on a turn they did not lead is held like a wake's tell; on their own turn
	// it is told at once.
	r = newOutcomeRig(t)
	r.userWrites()
	replied(r, "turn-review-q", "[digest] Merge #12688 now?")
	replied(r, "turn-own-q", "[digest] Which branch?", true)
	if len(r.notes) != 1 || r.notes[0].TurnID != "turn-own-q" {
		t.Fatalf("notes = %+v, want only the user's own turn told at once", r.notes)
	}
	if got := r.pendingDigestTexts(); len(got) != 1 || got[0] != "Merge #12688 now?" {
		t.Fatalf("pending %v, want the held question's stand-in", got)
	}

	// A wake's reply is its wake's to end; one whose turn ended before it registered was already ended, and only once.
	r = newOutcomeRig(t)
	replied(r, "turn-1", "[digest] B picked us-east-1.")
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportBlocked, "Which region?")
	r.afterGather()
	r.endWakeTurn("[digest] B picked us-east-1.")
	replied(r, "turn-1", "[digest] B picked us-east-1.")
	r.tick(r.h)
	if got := r.pendingDigestTexts(); len(got) != 1 || got[0] != "B picked us-east-1." {
		t.Fatalf("pending %v, want the wake's line once", got)
	}
}

func TestTurnEndEndsTheWakeAtOnceAndOnlyOnce(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportBlocked, "Which region?")
	r.afterGather()
	orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	// Its turn is still running: neither the turn end of another turn nor the sweep ends it.
	r.setActivity(r.orchestratorID(), domain.ActivityIdle)
	r.now = r.now.Add(WakeSettle + time.Minute)
	r.o.TurnEnded(r.ctx, orchestrator)
	r.tick(r.h)
	if len(r.o.open) != 1 || len(r.notes) != 0 {
		t.Fatalf("open = %+v notes = %+v, want the wake still open while its turn runs", r.o.open, r.notes)
	}
	*r.turnOver = true
	r.replies["turn-1"] = "B needs a region. I recommend us-east-1; OK?"
	r.o.TurnEnded(r.ctx, orchestrator)
	if len(r.notes) != 1 || r.notes[0].Text != "B needs a region. I recommend us-east-1; OK?" {
		t.Fatalf("notes = %+v, want the reply told at the turn's end", r.notes)
	}
	r.tick(r.h)
	r.o.TurnEnded(r.ctx, orchestrator)
	if len(r.notes) != 1 || len(r.o.open) != 0 {
		t.Fatalf("notes = %+v open = %+v, want it told once", r.notes, r.o.open)
	}
}

func TestTellGuardrails(t *testing.T) {
	t.Run("no hourly cap", func(t *testing.T) {
		r := newOutcomeRig(t)
		for i := range 10 {
			res := r.endWith("ping")
			if res.Outcome != domain.WakeOutcomeTell || res.DowngradedBy != domain.WakeDowngradeNone {
				t.Fatalf("tell %d in the same hour = %+v", i+1, res)
			}
		}
		if len(r.notes) != 10 {
			t.Fatalf("notes = %d, want every tell sent", len(r.notes))
		}
	})
	t.Run("quiet window", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.userWrites()
		res := r.endWith("B needs you.")
		if !res.Held || res.DowngradedBy != domain.WakeDowngradeQuietWindow || len(r.notes) != 0 {
			t.Fatalf("tell while the user writes = %+v", res)
		}
		r.now = r.now.Add(30 * time.Second)
		r.tick(r.h)
		if len(r.notes) != 0 {
			t.Fatal("released inside the quiet window")
		}
		r.now = r.now.Add(31 * time.Second)
		r.tick(r.h)
		if len(r.notes) != 1 || r.notes[0].Text != "B needs you." {
			t.Fatalf("released = %+v", r.notes)
		}
	})
	t.Run("paused", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.setPaused(true)
		res := r.endWith("done")
		if res.Outcome != domain.WakeOutcomeDigest || res.DowngradedBy != domain.WakeDowngradePaused || len(r.notes) != 0 {
			t.Fatalf("tell while paused = %+v", res)
		}
	})
	t.Run("a long reply is folded under its first two sentences", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.endWith("B is blocked. I recommend Postgres. Details: the schema needs JSON columns and we already run it.")
		if len(r.notes) != 1 || r.notes[0].Text != "B is blocked. I recommend Postgres." || !strings.Contains(r.notes[0].Detail, "JSON columns") {
			t.Fatalf("notes = %+v", r.notes)
		}
	})
}

func TestDigestDeliveryTriggers(t *testing.T) {
	queue := func(r *outcomeRig, n int) {
		for i := range n {
			r.queueDigest(fmt.Sprintf("item %d", i))
		}
	}
	t.Run("user returns", func(t *testing.T) {
		r := newOutcomeRig(t)
		queue(r, 1)
		r.tick(r.h)
		r.attended = true
		r.tick(r.h)
		r.tick(r.h)
		if d := r.digests(); len(d) != 1 || d[0].Text != "While you were away" || len(r.notes) != 0 {
			t.Fatalf("chat = %+v notes = %+v", r.shown, r.notes)
		}
	})
	t.Run("max items", func(t *testing.T) {
		r := newOutcomeRig(t)
		queue(r, domain.DigestMaxItems-1)
		r.tick(r.h)
		if len(r.digests()) != 0 {
			t.Fatal("delivered before max items")
		}
		queue(r, 1)
		r.tick(r.h)
		r.tick(r.h)
		if len(r.digests()) != 1 || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("chat = %+v", r.shown)
		}
	})
	t.Run("max age", func(t *testing.T) {
		r := newOutcomeRig(t)
		queue(r, 1)
		r.now = r.now.Add(domain.DigestMaxAge - time.Minute)
		r.tick(r.h)
		if len(r.digests()) != 0 {
			t.Fatal("delivered before max age")
		}
		r.now = r.now.Add(2 * time.Minute)
		r.tick(r.h)
		r.tick(r.h)
		if len(r.digests()) != 1 {
			t.Fatalf("chat = %+v", r.shown)
		}
	})
	t.Run("brief routine", func(t *testing.T) {
		r := newOutcomeRig(t)
		queue(r, 1)
		if err := r.o.DeliverDigest(r.ctx, "proj", "brief routine"); err != nil {
			t.Fatal(err)
		}
		if len(r.digests()) != 1 {
			t.Fatalf("chat = %+v", r.shown)
		}
	})
}

func TestComposeWakeIsV2Only(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.mode = domain.OrchestratorModeV1
	r.report(worker, domain.ReportNeedsInput, "which API version?")
	r.runDue()
	if len(r.delivery.sent) != 1 || !strings.HasPrefix(r.delivery.sent[0].message, "Reports since your previous turn:") || strings.Contains(r.delivery.sent[0].message, "ao wake done") {
		t.Fatalf("V1 wake = %+v", r.delivery.sent)
	}
}

func TestUserFollowUps(t *testing.T) {
	nudge := func(r *outcomeRig, attempts int) domain.OrchestratorFollowUp {
		r.t.Helper()
		f, err := r.followUps().Create(r.ctx, CreateFollowUpInput{
			SessionID: r.orchestratorID(), User: true, Delay: 2 * time.Hour, Unless: string(domain.FollowUpQuestionAnswered),
			MaxAttempts: attempts, Instruction: "nudge about B's schema question", RelatedRef: "ntf_1",
		})
		if err != nil {
			r.t.Fatal(err)
		}
		return f
	}
	t.Run("a nudge fires when unanswered", func(t *testing.T) {
		r := newOutcomeRig(t)
		f := nudge(r, 1)
		r.now = r.now.Add(2*time.Hour + domain.WakeGatherWindow)
		r.tick(r.h)
		if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "Follow-up with you: no answer on \"nudge about B's schema question\"") {
			t.Fatalf("submissions = %+v", r.delivery.sent)
		}
		if got := r.followUp(f.ID); got.Status != domain.FollowUpOpen || got.Attempts != 1 {
			t.Fatalf("after the nudge = %+v", got)
		}
	})
	t.Run("a nudge closes when answered first", func(t *testing.T) {
		r := newOutcomeRig(t)
		f := nudge(r, 1)
		r.now = r.now.Add(time.Hour)
		r.userWrites()
		if got := r.followUp(f.ID); got.Status != domain.FollowUpSatisfied {
			t.Fatalf("after the answer = %+v", got)
		}
		r.now = r.now.Add(2 * time.Hour)
		r.tick(r.h)
		if len(r.delivery.sent) != 0 {
			t.Fatalf("nudged after the answer: %+v", r.delivery.sent)
		}
	})
	t.Run("max attempts, then the digest", func(t *testing.T) {
		r := newOutcomeRig(t)
		f := nudge(r, 1)
		r.now = r.now.Add(2*time.Hour + domain.WakeGatherWindow)
		r.tick(r.h)
		r.now = r.now.Add(3 * time.Hour)
		r.tick(r.h)
		r.tick(r.h)
		if len(r.delivery.sent) != 1 {
			t.Fatalf("nudged past max attempts: %+v", r.delivery.sent)
		}
		if got := r.followUp(f.ID); got.Status != domain.FollowUpTimedOut {
			t.Fatalf("exhausted nudge = %+v", got)
		}
		if texts := r.pendingDigestTexts(); len(texts) != 1 || !strings.Contains(texts[0], "Still waiting on you") {
			t.Fatalf("digest = %v", texts)
		}
	})
	t.Run("user_returned fires on presence", func(t *testing.T) {
		r := newOutcomeRig(t)
		f, err := r.followUps().Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), User: true, State: string(domain.FollowUpUserReturned), Instruction: "give the release summary"})
		if err != nil {
			t.Fatal(err)
		}
		r.tick(r.h)
		r.now = r.now.Add(time.Minute)
		r.attended = true
		r.tick(r.h)
		r.now = r.now.Add(domain.WakeGatherWindow)
		r.tick(r.h)
		if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "the user came back") {
			t.Fatalf("submissions = %+v", r.delivery.sent)
		}
		if got := r.followUp(f.ID); got.Status != domain.FollowUpFired {
			t.Fatalf("watch = %+v", got)
		}
	})
	t.Run("worker-only options are refused for the user", func(t *testing.T) {
		r := newOutcomeRig(t)
		worker := r.session(domain.KindWorker)
		for name, in := range map[string]CreateFollowUpInput{
			"user with a worker":    {SessionID: r.orchestratorID(), User: true, WorkerID: worker, Delay: time.Hour, Instruction: "x"},
			"unless without user":   {SessionID: r.orchestratorID(), Delay: time.Hour, Unless: "user_replied", Instruction: "x"},
			"unknown user event":    {SessionID: r.orchestratorID(), User: true, State: "done", Instruction: "x"},
			"attempts, no unless":   {SessionID: r.orchestratorID(), User: true, Delay: time.Hour, MaxAttempts: 3, Instruction: "x"},
			"timeout on user watch": {SessionID: r.orchestratorID(), User: true, State: "user_replied", Timeout: time.Hour, Instruction: "x"},
		} {
			if _, err := r.followUps().Create(r.ctx, in); err == nil {
				t.Errorf("%s: accepted", name)
			}
		}
	})
}

func (r *outcomeRig) addRepo(name string) {
	r.t.Helper()
	if err := r.store.AddWorkspaceRepo(r.ctx, "proj", domain.WorkspaceRepoRecord{
		Name: name, RelativePath: name, RegisteredAt: r.now, Origin: domain.WorkspaceRepoOriginAdded,
	}); err != nil {
		r.t.Fatal(err)
	}
}

func TestRepoChangesReachTheOrchestratorsNextTurn(t *testing.T) {
	r := newOutcomeRig(t)
	orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	if note := r.userSends(orchestrator); !strings.Contains(note, "Your repos now: none yet") {
		t.Fatalf("first note = %q, want the current repos", note)
	}
	if note := r.userSends(orchestrator); note != "" {
		t.Fatalf("unchanged repos noted again: %q", note)
	}
	r.addRepo("agent-orchestrator")
	if note := r.userSends(orchestrator); !strings.Contains(note, "added agent-orchestrator") {
		t.Fatalf("note after adding = %q", note)
	}
	if _, err := r.store.RemoveAddedWorkspaceRepo(r.ctx, "proj", "agent-orchestrator"); err != nil {
		t.Fatal(err)
	}
	r.addRepo("gritgirl")
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportNeedsInput, "which colour?")
	r.afterGather()
	if len(r.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v", r.delivery.sent)
	}
	msg := r.delivery.sent[0].message
	for _, want := range []string{"added gritgirl", "removed agent-orchestrator", "Your repos now: gritgirl", "Repos: gritgirl"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("wake is missing %q:\n%s", want, msg)
		}
	}
	if note := r.userSends(orchestrator); note != "" {
		t.Fatalf("a change the wake already carried was noted again: %q", note)
	}
}

func TestUserTurnCarriesReportsWithoutTheStatusSnapshot(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportCheckpoint, "halfway through the picker")
	batch, err := r.coordinator.PreparePiggyback(r.ctx, r.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	text := batch.AppendToUserMessage("hi")
	for _, want := range []string{"halfway through the picker", "not for your reply"} {
		if !strings.Contains(text, want) {
			t.Fatalf("user turn is missing %q:\n%s", want, text)
		}
	}
	for _, unwanted := range []string{"Status:", "ao wake done", "Why you woke"} {
		if strings.Contains(text, unwanted) {
			t.Fatalf("user turn carries %q:\n%s", unwanted, text)
		}
	}
}

func TestUnpauseWakeTellsWhatTheOrchestratorReplied(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.setPaused(true)
	r.settle(r.h)
	r.report(worker, domain.ReportStuck, "deploy fails")
	r.setPaused(false)
	r.settle(r.h)
	if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "unpaused") {
		t.Fatalf("submissions = %+v, want the unpause wake", r.delivery.sent)
	}
	r.replies["turn-1"] = "The deploy worker is stuck; retry it?"
	r.endTurn()
	if len(r.notes) != 1 || r.notes[0].Text != "The deploy worker is stuck; retry it?" {
		t.Fatalf("notifications = %+v, want the orchestrator's reply", r.notes)
	}
}

func TestUserMessageCountsOnlyOnceAccepted(t *testing.T) {
	r := newOutcomeRig(t)
	f, err := r.followUps().Create(r.ctx, CreateFollowUpInput{
		SessionID: r.orchestratorID(), User: true, Delay: 2 * time.Hour, Unless: string(domain.FollowUpQuestionAnswered),
		Instruction: "nudge about the schema", RelatedRef: "ntf_1",
	})
	if err != nil {
		t.Fatal(err)
	}
	orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	r.now = r.now.Add(time.Minute)
	first, _ := r.o.UserMessage(r.ctx, orchestrator)
	if got := r.followUp(f.ID); got.Status != domain.FollowUpOpen {
		t.Fatalf("follow-up closed before the message was accepted: %+v", got)
	}
	again, accepted := r.o.UserMessage(r.ctx, orchestrator)
	if first == "" || again != first {
		t.Fatalf("repo note = %q then %q, want it offered again until sent", first, again)
	}
	accepted(false)
	if got := r.followUp(f.ID); got.Status != domain.FollowUpSatisfied {
		t.Fatalf("after an accepted steer = %+v, want satisfied", got)
	}
	if note := r.userSends(orchestrator); note != first {
		t.Fatalf("note after a steer = %q, want it still owed", note)
	}
	if note := r.userSends(orchestrator); note != "" {
		t.Fatalf("note after it was sent = %q, want none", note)
	}
}

func TestHeldTellSurvivesAFailedSendAndHasADigestStandIn(t *testing.T) {
	r := newOutcomeRig(t)
	r.userWrites()
	res := r.endWith("Release is ready.")
	if !res.Held || len(r.notes) != 0 {
		t.Fatalf("result = %+v notes = %+v, want the tell held", res, r.notes)
	}
	if texts := r.pendingDigestTexts(); len(texts) != 1 || texts[0] != "Release is ready." {
		t.Fatalf("digest = %v, want the held tell's stand-in", texts)
	}
	r.recordErr = errors.New("chat write failed")
	r.now = r.now.Add(domain.TellQuietWindow + time.Minute)
	_ = r.h.Tick(r.ctx)
	if len(r.notes) != 0 {
		t.Fatalf("notes = %+v", r.notes)
	}
	r.now = r.now.Add(time.Minute)
	r.tick(r.h)
	if len(r.notes) != 1 || r.notes[0].Text != "Release is ready." {
		t.Fatalf("notes = %+v, want the held tell sent on retry", r.notes)
	}
	if texts := r.pendingDigestTexts(); len(texts) != 0 {
		t.Fatalf("digest = %v, want the stand-in marked delivered", texts)
	}
}

func TestFailedTellLeavesTheWakeOpenToRetry(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportBlocked, "Which region?")
	r.afterGather()
	r.replies["turn-1"] = "Worker needs a region."
	r.recordErr = errors.New("chat write failed")
	*r.turnOver = true
	r.setActivity(r.orchestratorID(), domain.ActivityIdle)
	_ = r.h.Tick(r.ctx)
	if len(r.notes) != 0 || len(r.o.open) != 1 {
		t.Fatalf("notes = %+v open = %+v, want the wake kept after the failed send", r.notes, r.o.open)
	}
	r.tick(r.h)
	if len(r.notes) != 1 || r.notes[0].Text != "Worker needs a region." || r.notes[0].TurnID != "turn-1" || len(r.o.open) != 0 {
		t.Fatalf("notes = %+v open = %+v, want the reply sent on retry", r.notes, r.o.open)
	}
}

func TestDigestStaysPendingWhenTheChatWriteFails(t *testing.T) {
	r := newOutcomeRig(t)
	r.queueDigest("docs merged")
	r.recordErr = errors.New("no conversation yet")
	if err := r.o.DeliverDigest(r.ctx, "proj", "user message"); err == nil {
		t.Fatal("digest delivery reported success after the chat write failed")
	}
	if texts := r.pendingDigestTexts(); len(texts) != 1 {
		t.Fatalf("digest = %v, want the line still pending", texts)
	}
	if err := r.o.DeliverDigest(r.ctx, "proj", "user message"); err != nil {
		t.Fatal(err)
	}
	if d := r.digests(); len(d) != 1 || len(r.pendingDigestTexts()) != 0 {
		t.Fatalf("chat = %+v pending = %v, want it shown once and delivered", r.shown, r.pendingDigestTexts())
	}
}

func TestReleasedHeldTellRespectsPauseAndThePingCap(t *testing.T) {
	t.Run("paused meanwhile", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.userWrites()
		r.endWith("Release is ready.")
		r.setPaused(true)
		r.now = r.now.Add(domain.TellQuietWindow + time.Minute)
		r.tick(r.h)
		if len(r.notes) != 0 {
			t.Fatalf("notes = %+v, want nothing sent while paused", r.notes)
		}
		if texts := r.pendingDigestTexts(); len(texts) != 1 {
			t.Fatalf("digest = %v, want the tell left as its digest line", texts)
		}
	})
	t.Run("every held tell is released", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.userWrites()
		r.endWith("First is ready.")
		r.endWith("Second is ready.")
		r.now = r.now.Add(domain.TellQuietWindow + time.Minute)
		r.tick(r.h)
		if len(r.notes) != 2 || r.notes[0].Text != "First is ready." || r.notes[1].Text != "Second is ready." {
			t.Fatalf("notes = %+v, want both tells sent", r.notes)
		}
		if texts := r.pendingDigestTexts(); len(texts) != 0 {
			t.Fatalf("digest = %v, want nothing left to the digest", texts)
		}
	})
}

func TestTellShowsTheRoutinesFullResultUnderIt(t *testing.T) {
	r := newOutcomeRig(t)
	r.addWorkerRoutine("rt_brief", "Morning brief")
	workers := &fakeRoutineWorkers{f: r.flow}
	r.h.SetRoutineWorkers(workers)
	r.at(r.h, 14, 9, 0)
	result := "PR #9107 for #3687 is failing CI. " + strings.Repeat("Issue #11642 has no PR yet. ", 50)
	pr := "https://github.com/o/r/pull/9107"
	r.reportAs(workers.started[0], domain.ReportDone, result, domain.ReportOutput{Kind: domain.ReportOutputPRCreated, Reference: pr})
	r.runDue()
	if len(r.delivery.sent) != 1 {
		t.Fatalf("wakes = %+v, want the routine's result", r.delivery.sent)
	}
	r.endWakeTurn("Brief is in: one PR is failing CI.")
	if len(r.shown) != 1 {
		t.Fatalf("shown = %+v, want the tell", r.shown)
	}
	got := r.shown[0]
	if got.Text != "Brief is in: one PR is failing CI." || !strings.Contains(got.Detail, strings.TrimSpace(result)) || !strings.Contains(got.Detail, "- PR: "+pr) {
		t.Fatalf("tell = %+v, want the headline with the full result under it", got)
	}
}

func TestTellLinksTheFileARoutineHandedOver(t *testing.T) {
	r := newOutcomeRig(t)
	r.addWorkerRoutine("rt_brief", "Morning brief")
	workers := &fakeRoutineWorkers{f: r.flow}
	r.h.SetRoutineWorkers(workers)
	r.at(r.h, 14, 9, 0)
	worker := workers.started[0]
	brief := filepath.Join(r.artifacts, string(worker), "brief.md")
	if err := os.MkdirAll(filepath.Dir(brief), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(brief, []byte("# Brief"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.reportAs(worker, domain.ReportDone, "Brief written.", domain.ReportOutput{Kind: domain.ReportOutputArtifact, Reference: brief})
	r.runDue()
	r.endWakeTurn("Brief is in.")
	want := "- File: [brief.md](ao://sessions/proj/" + string(r.orchestratorID()) + "/artifacts/brief.md)"
	if len(r.shown) != 1 || !strings.Contains(r.shown[0].Detail, want) {
		t.Fatalf("tell = %+v, want the file linked as %q", r.shown, want)
	}
}

func TestRoutineFileLinkTrustsWhereTheFileIsNotItsLabel(t *testing.T) {
	dir := t.TempDir()
	copied := filepath.Join(dir, "brief.md")
	if err := os.WriteFile(copied, []byte("# Brief"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		output domain.ReportOutput
		want   string
	}{
		{"handed over", domain.ReportOutput{Reference: copied, Label: "Brief"}, "[brief.md](ao://sessions/proj/orch/artifacts/brief.md)"},
		{"labelled but not handed over", domain.ReportOutput{Reference: "/elsewhere/brief.md", Label: "Brief"}, "brief.md"},
		{"relative", domain.ReportOutput{Reference: "Brief", Label: "Brief"}, "Brief"},
		{"missing in the folder", domain.ReportOutput{Reference: filepath.Join(dir, "gone.md"), Label: "gone.md"}, "gone.md"},
	} {
		if got := routineFileLink("proj", "orch", dir, tc.output); got != tc.want {
			t.Errorf("%s: link = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestRoutineFilesLinkToTheWorkersOrchestratorNotAReplacement(t *testing.T) {
	r := newOutcomeRig(t)
	r.addWorkerRoutine("rt_brief", "Morning brief")
	workers := &fakeRoutineWorkers{f: r.flow}
	r.h.SetRoutineWorkers(workers)
	r.at(r.h, 14, 9, 0)
	if got := r.o.routineFileHolder(r.ctx, workers.started[0], "orch-replacement"); got != r.orchestratorID() {
		t.Fatalf("holder = %q, want the worker's own orchestrator %q", got, r.orchestratorID())
	}
	if got := r.o.routineFileHolder(r.ctx, "gone", "orch-replacement"); got != "orch-replacement" {
		t.Fatalf("holder of an unknown worker = %q, want the delivery target", got)
	}
}

func TestSubagentResultsSayHowToAnswerInV2Only(t *testing.T) {
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV2, domain.OrchestratorModeV1} {
		r := newOutcomeRig(t)
		r.mode = mode
		rec, err := r.store.CreateSession(r.ctx, domain.SessionRecord{
			ProjectID: "proj", Kind: domain.KindSubagent, ParentSessionID: r.orchestratorID(), Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
			Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: r.now}, CreatedAt: r.now, UpdatedAt: r.now,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := r.reports.FileForSubagent(r.ctx, rec, reportsvc.SubagentReport{ID: "rpt_sub", State: domain.ReportDone, Note: "use Decimal"}); err != nil {
			t.Fatal(err)
		}
		r.afterGather()
		r.runDue()
		if len(r.delivery.sent) != 1 {
			t.Fatalf("%s submissions = %+v", mode, r.delivery.sent)
		}
		msg := r.delivery.sent[0].message
		if !strings.Contains(msg, "use Decimal") || strings.Contains(msg, "The user doesn't see this message or your subagents.") != (mode == domain.OrchestratorModeV2) {
			t.Fatalf("%s subagent result:\n%s", mode, msg)
		}
	}
}

// A wake whose first send reached the orchestrator but reported failure is sent
// again under the same delivery id, so it keeps the wake key it was sent with.
func TestARetriedWakeKeepsItsWakeKey(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportStuck, "migration fails")
	r.delivery.failNext = errors.New("prompt submission was not observed")
	for i := 0; i < 10 && len(r.delivery.sent) < 2; i++ {
		r.now = r.now.Add(10 * time.Minute)
		_ = r.h.Tick(r.ctx)
		_, _ = r.coordinator.RunDue(r.ctx)
	}
	if len(r.delivery.sent) != 2 {
		t.Fatalf("submissions = %+v, want the failed wake and its retry", r.delivery.sent)
	}
	first, retry := r.delivery.sent[0], r.delivery.sent[1]
	wakeKey := func(text string) string {
		_, rest, _ := strings.Cut(text, "Wake key: ")
		key, _, _ := strings.Cut(rest, "\n")
		return key
	}
	if retry.key != first.key || wakeKey(first.message) == "" || wakeKey(retry.message) != wakeKey(first.message) {
		t.Fatalf("retry changed the wake: %q %q vs %q %q", first.key, wakeKey(first.message), retry.key, wakeKey(retry.message))
	}
}

// A wake delivered before the daemon restarts still reaches the user with the
// orchestrator's reply once its turn ends after the restart.
func TestAnOpenWakeOutlivesARestart(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportStuck, "migration fails")
	for i := 0; i < 10 && len(r.delivery.sent) == 0; i++ {
		r.now = r.now.Add(10 * time.Minute)
		_ = r.h.Tick(r.ctx)
		_, _ = r.coordinator.RunDue(r.ctx)
	}
	if len(r.delivery.sent) != 1 {
		t.Fatalf("wakes = %+v, want one", r.delivery.sent)
	}
	r.o = NewOutcomes(r.o.d)
	r.endWakeTurn("The migration needs a new index; I asked the worker to add it.")
	if len(r.notes) != 1 || r.notes[0].Text != "The migration needs a new index; I asked the worker to add it." {
		t.Fatalf("tells after a restart = %+v, want the reply", r.notes)
	}
	r.o = NewOutcomes(r.o.d)
	r.endWakeTurn("again")
	if len(r.notes) != 1 {
		t.Fatalf("an ended wake was told again after another restart: %+v", r.notes)
	}
}

// After a restart a reopened wake still owns its turn's digest reply, so the reply reaching TurnReplied after the wake
// ended is not digested a second time.
func TestARestoredWakeKeepsItsTurnsDigestReply(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(true)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportStuck, "migration fails")
	for i := 0; i < 10 && len(r.delivery.sent) == 0; i++ {
		r.now = r.now.Add(10 * time.Minute)
		_ = r.h.Tick(r.ctx)
		_, _ = r.coordinator.RunDue(r.ctx)
	}
	if len(r.delivery.sent) != 1 {
		t.Fatalf("wakes = %+v, want one", r.delivery.sent)
	}
	r.o = NewOutcomes(r.o.d)
	const reply = "[digest] The worker is adding the index."
	r.endWakeTurn(reply)
	orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	r.o.TurnReplied(r.ctx, orchestrator, "turn-1", reply, false)
	if got := r.pendingDigestTexts(); len(got) != 1 || got[0] != "The worker is adding the index." {
		t.Fatalf("pending digest = %v, want the reply once", got)
	}
}

func TestAReportReroutedFromAnExitedParentIsATrackedWake(t *testing.T) {
	r := newOutcomeRig(t)
	lead := r.childWorker(r.orchestratorID())
	kid := r.childWorker(lead)
	r.setActivity(lead, domain.ActivityExited)
	report := r.report(kid, domain.ReportDone, "PR merged")
	if report.TargetSessionID != lead {
		t.Fatalf("report target = %q, want the lead", report.TargetSessionID)
	}
	r.afterGather()
	r.runDue()
	if len(r.delivery.sent) != 1 || r.delivery.sent[0].target != string(r.orchestratorID()) {
		t.Fatalf("submissions = %+v", r.delivery.sent)
	}
	if msg := r.delivery.sent[0].message; !strings.Contains(msg, "Wake key: ") || !strings.Contains(msg, "PR merged") {
		t.Fatalf("rerouted report:\n%s", msg)
	}
	if !r.o.OpenWakeReports()[report.ID] {
		t.Fatalf("open wakes = %+v, want the rerouted report", r.o.OpenWakeReports())
	}
}

// The chat already shows what a wake said once the user's message joined it, so only what it hides is told.
func TestWakeTheUserJoinedTellsOnlyWhatTheChatHides(t *testing.T) {
	for name, tc := range map[string]struct {
		reply    string
		said     []string
		told     string
		notified int
	}{
		"answered":                 {"All green.", []string{"All green."}, "", 0},
		"answered, wake digested":  {"[digest] Merged #12.", []string{"All green.", "[digest] Merged #12."}, "", 0},
		"answer marked for digest": {"[digest] All green.", []string{"[digest] All green."}, "All green.", 0},
		"question marked digest":   {"[digest] Merge #12?", []string{"All green.", "[digest] Merge #12?"}, "Merge #12?", 0},
		"question tagged ask":      {"[ask] Merge #12?", []string{"[ask] Merge #12?"}, "", 1},
		"only answer is silent":    {"[silent] The deploy is still running.", []string{"[silent] The deploy is still running."}, "The deploy is still running.", 0},
		"answered, wake silent":    {"[silent] Nothing else.", []string{"All green.", "[silent] Nothing else."}, "", 0},
	} {
		t.Run(name, func(t *testing.T) {
			r := newOutcomeRig(t)
			worker := r.session(domain.KindWorker)
			r.report(worker, domain.ReportBlocked, "Which region should I deploy to?")
			r.afterGather()
			if len(r.delivery.sent) != 1 {
				t.Fatalf("submissions = %+v", r.delivery.sent)
			}
			r.users["turn-1"] = tc.said
			r.endWakeTurn(tc.reply)
			told := ""
			for _, note := range r.notes {
				told += note.Text
			}
			if told != tc.told || len(r.alerts) != tc.notified || len(r.o.open) != 0 {
				t.Fatalf("told %q, alerts %+v, open %+v; want %q, %d alerts and the wake ended", told, r.alerts, r.o.open, tc.told, tc.notified)
			}
		})
	}
}

// The turn end and the reply's own callback come in either order.
func TestAWakeSentAgainKeepsItsReplyWhicheverCallbackComesFirst(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.report(r.session(domain.KindWorker), domain.ReportBlocked, "Which region should I deploy to?")
	r.afterGather()
	const reply = "[digest] All green."
	r.users["turn-1"], r.resent["turn-1"] = []string{reply}, "turn-again"
	orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}

	r.o.TurnReplied(r.ctx, orchestrator, "turn-again", reply, true)
	r.endWakeTurn(reply)

	if len(r.notes) != 1 || r.notes[0].Text != "All green." || len(r.o.open) != 0 {
		t.Fatalf("notes = %+v, open %+v; want the answer told once and the wake ended", r.notes, r.o.open)
	}
}

func TestAFailedTellKeepsThatTheUserJoinedTheWake(t *testing.T) {
	r := newOutcomeRig(t)
	r.report(r.session(domain.KindWorker), domain.ReportBlocked, "Which region should I deploy to?")
	r.afterGather()
	const reply = "[digest] All green."
	r.users["turn-1"], r.resent["turn-1"], r.replies["turn-again"] = []string{reply}, "turn-again", reply
	r.recordErr = errors.New("chat write failed")
	r.endWakeTurn(reply)
	r.tick(r.h)

	if len(r.notes) != 1 || r.notes[0].Text != "All green." || len(r.pendingDigestTexts()) != 0 {
		t.Fatalf("notes = %+v digest = %v, want the answer told on retry", r.notes, r.pendingDigestTexts())
	}
}

func TestASubagentResultIsAWakeItsFinalReplyDecides(t *testing.T) {
	for name, tc := range map[string]struct{ reply, told, digest string }{
		"shown":  {"Use Decimal for money.", "Use Decimal for money.", ""},
		"silent": {"[digest]", "", ""},
		"digest": {"[digest] Use Decimal for money.", "", "Use Decimal for money."},
	} {
		t.Run(name, func(t *testing.T) {
			r := newOutcomeRig(t)
			sub, err := r.store.CreateSession(r.ctx, domain.SessionRecord{
				ProjectID: "proj", Kind: domain.KindSubagent, ParentSessionID: r.orchestratorID(), Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
				Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: r.now}, CreatedAt: r.now, UpdatedAt: r.now,
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := r.reports.FileForSubagent(r.ctx, sub, reportsvc.SubagentReport{ID: "rpt_sub", State: domain.ReportDone, Note: "use Decimal"}); err != nil {
				t.Fatal(err)
			}
			r.afterGather()
			r.runDue()
			// The wake outlives a restart.
			r.o = NewOutcomes(r.o.d)
			r.endWakeTurn(tc.reply)
			told := ""
			for _, note := range r.notes {
				told += note.Text
			}
			if digest := strings.Join(r.pendingDigestTexts(), "|"); told != tc.told || digest != tc.digest || len(r.o.open) != 0 {
				t.Fatalf("told %q, digest %q, open %+v; want %q and %q", told, digest, r.o.open, tc.told, tc.digest)
			}
		})
	}
}

func TestAReplyTagDecidesWhatTheUserHears(t *testing.T) {
	for name, tc := range map[string]struct {
		reply    string
		card     string
		told     string
		notified int
	}{
		"now":                      {"[now] The PR is ready.", "", "The PR is ready.", 0},
		"ask notifies":             {"**[Ask]** Merge the PR?", "", "Merge the PR?", 1},
		"silent":                   {"[silent] The user asked to hear only of a failure.", "", "", 0},
		"no tag is told":           {"The PR is ready.", "", "The PR is ready.", 0},
		"unknown tag is told":      {"[later] The PR is ready.", "", "[later] The PR is ready.", 0},
		"repeats an open question": {"**Merge PR #12 to staging or production?**", "Merge PR #12 to staging or production?\nStaging\nProduction", "", 0},
		"asks an open card again":  {"[ask] Merge PR #12 to staging or production?", "Merge PR #12 to staging or production?\nStaging\nProduction", "", 0},
		"news beside an open card": {"[now] The docs PR is merged.", "Merge PR #12 to staging or production?\nStaging\nProduction", "The docs PR is merged.", 0},
		"another question":         {"[ask] Merge PR #13 too?", "Merge PR #12 to staging or production?\nStaging\nProduction", "Merge PR #13 too?", 1},
		"same words, new question": {"[ask] Merge PR #12 to staging and production?", "Merge PR #12 to staging or production?\nStaging\nProduction", "Merge PR #12 to staging and production?", 1},
		"untagged news":            {"PR #12 failed: the migration deleted rows.", "Merge PR #12 to staging or production?\nStaging\nProduction", "PR #12 failed: the migration deleted rows.", 0},
		"a link is no tag":         {"[now](https://x.dev) is live.", "", "[now](https://x.dev) is live.", 0},
	} {
		t.Run(name, func(t *testing.T) {
			r := newOutcomeRig(t)
			r.report(r.session(domain.KindWorker), domain.ReportBlocked, "Which region?")
			r.afterGather()
			r.questions["turn-1"] = tc.card
			r.endWakeTurn(tc.reply)
			told := ""
			for _, note := range r.notes {
				told += note.Text
			}
			if told != tc.told || len(r.alerts) != tc.notified || len(r.o.open) != 0 {
				t.Fatalf("told %q alerts %+v open %+v, want %q and %d alerts", told, r.alerts, r.o.open, tc.told, tc.notified)
			}
		})
	}
}

func TestRepeatsCardKeepsNamesApart(t *testing.T) {
	const card = "Delete user_id?"
	if !repeatsCard("_Delete `user_id`?_", card) || !repeatsCard("_Delete_ `user_id`?", card) || repeatsCard("Delete userid?", card) {
		t.Fatal("want emphasis ignored and the underscore in a name kept")
	}
}

func TestASubagentsAnswerIsNotHeldWhilePausedOrTheUserIsActive(t *testing.T) {
	r := newOutcomeRig(t)
	r.setPaused(true)
	r.o.lastUser["proj"] = r.now
	var res wakeResult
	w := openWake{Key: "k", ProjectID: "proj", SessionID: r.orchestratorID(), TriggerKind: domain.WakeTriggerSubagent, StartedAt: r.now}
	if err := r.o.tell(r.ctx, w, "Use Decimal for money.", &res); err != nil {
		t.Fatal(err)
	}
	if len(r.notes) != 1 || res.Held {
		t.Fatalf("notes %+v result %+v, want it shown at once", r.notes, res)
	}
}

func TestDirectWorkerMessageReplyIsToldInV2(t *testing.T) {
	replied := func(r *outcomeRig, turnID, lastReply, finalReply string, byUser bool) {
		r.t.Helper()
		orchestrator, _, err := r.store.GetSession(r.ctx, r.orchestratorID())
		if err != nil {
			r.t.Fatal(err)
		}
		*r.turnOver = true
		r.sessionMessageTurns[turnID] = true
		r.replies[turnID] = finalReply
		r.o.TurnReplied(r.ctx, orchestrator, turnID, lastReply, byUser)
	}

	t.Run("long untagged answer is told once with full detail", func(t *testing.T) {
		r := newOutcomeRig(t)
		long := "Run the two commands below to recover the cluster.\n\n" + strings.Repeat("kubectl rollout restart deploy/api --namespace=prod\n", 32)
		replied(r, "turn-worker-long", long, long, false)
		replied(r, "turn-worker-long", long, long, false)
		if len(r.notes) != 1 || len(r.alerts) != 0 {
			t.Fatalf("notes = %+v alerts = %+v, want one tell and no alerts", r.notes, r.alerts)
		}
		if r.notes[0].TurnID != "turn-worker-long" || r.notes[0].Text != "Run the two commands below to recover the cluster." || !strings.Contains(r.notes[0].Detail, "kubectl rollout restart") {
			t.Fatalf("tell = %+v, want headline and detail on turn-worker-long", r.notes[0])
		}
	})

	t.Run("tags, pre-tool narration, question cards, and user-joined turns", func(t *testing.T) {
		for name, tc := range map[string]struct {
			last     string
			final    string
			card     string
			byUser   bool
			told     string
			digest   string
			notified int
		}{
			"now tag":                 {last: "[now] Build is green.", final: "[now] Build is green.", told: "Build is green."},
			"ask tag notifies":        {last: "[ask] Deploy to staging?", final: "[ask] Deploy to staging?", told: "Deploy to staging?", notified: 1},
			"silent tag stays quiet":  {last: "[silent] Internal sync.", final: "[silent] Internal sync."},
			"digest tag queues":       {last: "[digest] Synced branch.", final: "[digest] Synced branch.", digest: "Synced branch."},
			"ended on tool call":      {last: "Checking the worker logs.", final: ""},
			"repeats open card":       {last: "Deploy to staging?", final: "Deploy to staging?", card: "Deploy to staging?\nYes\nNo"},
			"news beside open card":   {last: "[now] Staging build passed.", final: "[now] Staging build passed.", card: "Deploy to staging?\nYes\nNo", told: "Staging build passed."},
			"user joined shows reply": {last: "Here is the summary.", final: "Here is the summary.", byUser: true},
		} {
			t.Run(name, func(t *testing.T) {
				r := newOutcomeRig(t)
				if tc.card != "" {
					r.questions["turn-w"] = tc.card
				}
				replied(r, "turn-w", tc.last, tc.final, tc.byUser)
				told := ""
				for _, note := range r.notes {
					told += note.Text
				}
				if digest := strings.Join(r.pendingDigestTexts(), "|"); told != tc.told || digest != tc.digest || len(r.alerts) != tc.notified {
					t.Fatalf("told %q digest %q alerts %+v; want %q, %q, %d", told, digest, r.alerts, tc.told, tc.digest, tc.notified)
				}
			})
		}
	})

	t.Run("respects quiet window and retries failed chat write", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.userWrites()
		replied(r, "turn-held", "Migration commands ready.", "Migration commands ready.", false)
		if len(r.notes) != 0 || r.held() != 1 {
			t.Fatalf("while user writes: notes = %+v held = %d, want held", r.notes, r.held())
		}
		r.now = r.now.Add(domain.TellQuietWindow + time.Second)
		r.tick(r.h)
		if len(r.notes) != 1 || r.notes[0].Text != "Migration commands ready." {
			t.Fatalf("after quiet window: notes = %+v, want released tell", r.notes)
		}

		r = newOutcomeRig(t)
		r.recordErr = errors.New("chat write failed")
		replied(r, "turn-retry", "Cluster recovered.", "Cluster recovered.", false)
		if len(r.notes) != 0 {
			t.Fatalf("notes = %+v, want failure queued for retry", r.notes)
		}
		r.tick(r.h)
		if len(r.notes) != 1 || r.notes[0].Text != "Cluster recovered." {
			t.Fatalf("after retry tick: notes = %+v, want retried tell", r.notes)
		}
	})

	t.Run("retries failed prerequisite reads and survives restart after write failure", func(t *testing.T) {
		for name, inject := range map[string]func(*outcomeRig){
			"TurnFromSessionMessage": func(r *outcomeRig) { *r.sessionMsgErr = errors.New("db busy") },
			"WakeTurnReply":          func(r *outcomeRig) { *r.replyErr = errors.New("db busy") },
		} {
			t.Run(name, func(t *testing.T) {
				r := newOutcomeRig(t)
				inject(r)
				replied(r, "turn-read-err", "Commands ready.", "Commands ready.", false)
				if len(r.notes) != 0 {
					t.Fatalf("notes = %+v, want no tell before read recovers", r.notes)
				}
				r.tick(r.h)
				if len(r.notes) != 1 || r.notes[0].Text != "Commands ready." {
					t.Fatalf("after recovery tick: notes = %+v, want tell", r.notes)
				}
			})
		}

		r := newOutcomeRig(t)
		r.questions["turn-card-err"] = "Deploy to staging?\nYes\nNo"
		*r.questionErr = errors.New("db busy")
		replied(r, "turn-card-err", "Deploy to staging?", "Deploy to staging?", false)
		if len(r.notes) != 0 {
			t.Fatalf("notes = %+v, want no tell while open question read failed", r.notes)
		}
		r.tick(r.h)
		if len(r.notes) != 0 {
			t.Fatalf("after recovery tick: notes = %+v, want repeated card suppressed", r.notes)
		}

		r = newOutcomeRig(t)
		r.recordErr = errors.New("chat write failed")
		replied(r, "turn-restart", "Persisted answer.", "Persisted answer.", false)
		if len(r.notes) != 0 {
			t.Fatalf("notes = %+v, want failure persisted", r.notes)
		}
		r.o = NewOutcomes(r.o.d)
		r.h = r.healthLoop(domain.OrchestratorModeV2)
		r.h.AddTickHook(r.o)
		r.tick(r.h)
		if len(r.notes) != 1 || r.notes[0].Text != "Persisted answer." {
			t.Fatalf("after restart tick: notes = %+v, want restored tell", r.notes)
		}
		r.o = NewOutcomes(r.o.d)
		r.h = r.healthLoop(domain.OrchestratorModeV2)
		r.h.AddTickHook(r.o)
		r.tick(r.h)
		if len(r.notes) != 1 {
			t.Fatalf("after second restart: notes = %+v, want persisted wake forgotten", r.notes)
		}
	})
}
