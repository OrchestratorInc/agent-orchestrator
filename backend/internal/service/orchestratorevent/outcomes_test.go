package orchestratorevent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type outcomeRig struct {
	*flow
	o        *Outcomes
	h        *HealthLoop
	notes    []ports.NotificationIntent
	shown    []domain.OrchestratorMessage
	attended bool
	// replies is the orchestrator's last reply in each turn, by turn id.
	replies map[string]string
	// notifyErr fails the next notification; recordErr the next chat message.
	notifyErr error
	recordErr error
}

type replyStore struct {
	OutcomeStore
	replies map[string]string
}

func (s replyStore) LatestAssistantText(_ context.Context, turnID string) (string, error) {
	return s.replies[turnID], nil
}

func newOutcomeRig(t *testing.T) *outcomeRig {
	t.Helper()
	r := &outcomeRig{flow: newFlow(t), replies: map[string]string{}}
	// The digest tests run with the user's digest on; digest_off_test.go covers it off.
	r.editConfig(func(c *domain.ProjectConfig) { c.Digest.Enabled = true })
	r.o = NewOutcomes(OutcomeDeps{
		ArtifactDir: func(id domain.SessionID) string { return filepath.Join(r.artifacts, string(id)) },
		Store:       replyStore{OutcomeStore: r.store, replies: r.replies}, Mode: func(context.Context) domain.OrchestratorMode { return r.mode },
		Notify: func(_ context.Context, in ports.NotificationIntent) (domain.NotificationRecord, bool, error) {
			if err := r.notifyErr; err != nil {
				r.notifyErr = nil
				return domain.NotificationRecord{}, false, err
			}
			r.notes = append(r.notes, in)
			return domain.NotificationRecord{ID: fmt.Sprintf("ntf_%d", len(r.notes))}, true, nil
		},
		Record: func(_ context.Context, _ domain.SessionID, msg domain.OrchestratorMessage) error {
			if err := r.recordErr; err != nil {
				r.recordErr = nil
				return err
			}
			r.shown = append(r.shown, msg)
			return nil
		},
		Attended: func() bool { return r.attended },
		Now:      func() time.Time { return r.now },
	})
	r.coordinator.SetWakeComposer(r.o)
	r.h = r.healthLoop(domain.OrchestratorModeV2)
	r.h.AddTickHook(r.o)
	r.h.SetDigestDelivery(r.o.DeliverDigest)
	r.o.d.Poke = r.h.Poke
	return r
}

func (r *outcomeRig) done(in domain.WakeDoneInput) WakeResult {
	r.t.Helper()
	res, err := r.o.Done(r.ctx, r.orchestratorID(), in)
	if err != nil {
		r.t.Fatal(err)
	}
	return res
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
	for _, want := range []string{"Why you woke:", "Your watch on", "What's new:", "PR ready", "Status:", "ao wake done"} {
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
		restarted := NewOutcomes(OutcomeDeps{Store: r.store, Mode: r.o.d.Mode, Notify: r.o.d.Notify, Record: r.o.d.Record, Now: r.o.d.Now})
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

func TestWakeDoneValidatesEachOutcome(t *testing.T) {
	r := newOutcomeRig(t)
	for name, in := range map[string]domain.WakeDoneInput{
		"no reason":          {Outcome: domain.WakeOutcomeSilent},
		"unknown outcome":    {Outcome: "shout", Reason: "x"},
		"digest, no message": {Outcome: domain.WakeOutcomeDigest, Reason: "x"},
		"tell, no message":   {Outcome: domain.WakeOutcomeTell, Reason: "x"},
		"act, no message":    {Outcome: domain.WakeOutcomeAct, Reason: "x"},
		"act, two lines":     {Outcome: domain.WakeOutcomeAct, Reason: "x", Message: "started B\nstopped C"},
	} {
		if _, err := r.o.Done(r.ctx, r.orchestratorID(), in); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	worker := r.session(domain.KindWorker)
	if _, err := r.o.Done(r.ctx, worker, domain.WakeDoneInput{Outcome: domain.WakeOutcomeSilent, Reason: "x"}); err == nil {
		t.Error("a worker ended a wake")
	}
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeSilent, Reason: "only checkpoints"}); res.Outcome != domain.WakeOutcomeSilent || len(r.notes) != 0 {
		t.Fatalf("silent = %+v, notes %+v", res, r.notes)
	}
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "progress", Message: "A merged the schema"}); res.DigestItemID == "" {
		t.Fatalf("digest = %+v", res)
	}
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeAct, Reason: "next step", Message: "started C on the API"}); res.DigestItemID == "" {
		t.Fatalf("act = %+v", res)
	}
	if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "decision", Message: "B needs a database choice."}); res.NotificationID == "" || len(r.shown) != 1 {
		t.Fatalf("tell = %+v, chat %+v", res, r.shown)
	}
	if texts := r.pendingDigestTexts(); len(texts) != 2 || !slices.Contains(texts, "On my own: started C on the API") || !slices.Contains(texts, "A merged the schema") {
		t.Fatalf("digest = %v", texts)
	}
	if _, err := r.o.Done(r.ctx, r.orchestratorID(), domain.WakeDoneInput{Outcome: domain.WakeOutcomeSilent, Reason: "x"}); err != nil {
		t.Fatal(err)
	}
	r.mode = domain.OrchestratorModeV1
	if _, err := r.o.Done(r.ctx, r.orchestratorID(), domain.WakeDoneInput{Outcome: domain.WakeOutcomeSilent, Reason: "x"}); err == nil {
		t.Fatal("V1 accepted a wake outcome")
	}
}

func (r *outcomeRig) endTurn() {
	r.t.Helper()
	r.now = r.now.Add(WakeSettle + time.Second)
	r.setActivity(r.orchestratorID(), domain.ActivityIdle)
	r.tick(r.h)
}

func TestWakeWithoutOutcomeSendsAFactsOnlyTellForNeedsInput(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportNeedsInput, "Which region should I deploy to?")
	r.afterGather()
	if len(r.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v", r.delivery.sent)
	}
	r.endTurn()
	if len(r.notes) != 1 || !strings.Contains(r.notes[0].Title, "needs your input: Which region should I deploy to?") {
		t.Fatalf("fallback tell = %+v", r.notes)
	}
}

func TestWakeWithoutOutcomeAndNothingMustActIsOnlyLogged(t *testing.T) {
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

func TestWakeWithoutOutcomeStillSendsWhatTheOrchestratorWrote(t *testing.T) {
	cases := map[string]struct {
		reply        string
		tell, digest bool
	}{
		"a question is told":        {reply: "PR is ready. Should I release it?", tell: true},
		"anything else is digested": {reply: "Merged the docs PR.", digest: true},
		"no reply sends nothing":    {},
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
			if got := len(r.notes) == 1 && r.notes[0].Title == tc.reply; got != tc.tell {
				t.Fatalf("notifications = %+v, want tell=%v", r.notes, tc.tell)
			}
			digest := r.pendingDigestTexts()
			if got := len(digest) == 1 && digest[0] == tc.reply; got != tc.digest {
				t.Fatalf("digest = %v, want digest=%v", digest, tc.digest)
			}
			if !tc.tell && len(r.notes) != 0 || !tc.digest && len(digest) != 0 {
				t.Fatalf("sent more than asked: notes %+v digest %v", r.notes, digest)
			}
		})
	}
}

func TestTellGuardrails(t *testing.T) {
	t.Run("no hourly cap", func(t *testing.T) {
		r := newOutcomeRig(t)
		for i := range 10 {
			res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "ping"})
			if res.Outcome != domain.WakeOutcomeTell || res.DowngradedBy != "" && res.DowngradedBy != string(domain.WakeDowngradeNone) {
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
		res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "B needs you."})
		if !res.Held || res.DowngradedBy != string(domain.WakeDowngradeQuietWindow) || len(r.notes) != 0 {
			t.Fatalf("tell while the user writes = %+v", res)
		}
		r.now = r.now.Add(30 * time.Second)
		r.tick(r.h)
		if len(r.notes) != 0 {
			t.Fatal("released inside the quiet window")
		}
		r.now = r.now.Add(31 * time.Second)
		r.tick(r.h)
		if len(r.notes) != 1 || r.notes[0].Title != "B needs you." {
			t.Fatalf("released = %+v", r.notes)
		}
	})
	t.Run("paused", func(t *testing.T) {
		r := newOutcomeRig(t)
		r.setPaused(true)
		res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "done"})
		if res.Outcome != domain.WakeOutcomeDigest || res.DowngradedBy != string(domain.WakeDowngradePaused) || len(r.notes) != 0 {
			t.Fatalf("tell while paused = %+v", res)
		}
	})
	t.Run("a long tell is refused so the orchestrator shortens it", func(t *testing.T) {
		r := newOutcomeRig(t)
		_, err := r.o.Done(r.ctx, r.orchestratorID(), domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x",
			Message: "B is blocked. I recommend Postgres. Details: the schema needs JSON columns and we already run it."})
		if err == nil || !strings.Contains(err.Error(), "one short line") || len(r.notes) != 0 {
			t.Fatalf("long tell = %v, notes %+v", err, r.notes)
		}
		if res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "x", Message: "B is blocked. I recommend Postgres; OK?"}); res.NotificationID == "" {
			t.Fatalf("short tell = %+v", res)
		}
	})
}

func TestDigestDeliveryTriggers(t *testing.T) {
	queue := func(r *outcomeRig, n int) {
		for i := range n {
			r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "x", Message: fmt.Sprintf("item %d", i)})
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
	nudgeAbout := func(r *outcomeRig, attempts int, ref, instruction string) domain.OrchestratorFollowUp {
		r.t.Helper()
		f, err := r.followUps().Create(r.ctx, CreateFollowUpInput{
			SessionID: r.orchestratorID(), User: true, Delay: 2 * time.Hour, Unless: string(domain.FollowUpQuestionAnswered),
			MaxAttempts: attempts, Instruction: instruction, RelatedRef: ref,
		})
		if err != nil {
			r.t.Fatal(err)
		}
		return f
	}
	nudge := func(r *outcomeRig, attempts int) domain.OrchestratorFollowUp {
		r.t.Helper()
		return nudgeAbout(r, attempts, "req_schema", "nudge about B's schema question")
	}
	answers := func(r *outcomeRig, ref string) {
		r.t.Helper()
		worker, _, err := r.store.GetSession(r.ctx, r.session(domain.KindWorker))
		if err != nil {
			r.t.Fatal(err)
		}
		r.o.QuestionAnswered(r.ctx, worker, ref)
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
		answers(r, "req_schema")
		if got := r.followUp(f.ID); got.Status != domain.FollowUpSatisfied {
			t.Fatalf("after the answer = %+v", got)
		}
		r.now = r.now.Add(2 * time.Hour)
		r.tick(r.h)
		if len(r.delivery.sent) != 0 {
			t.Fatalf("nudged after the answer: %+v", r.delivery.sent)
		}
	})
	t.Run("an unrelated message keeps question nudges open", func(t *testing.T) {
		r := newOutcomeRig(t)
		schema := nudge(r, 1)
		theme := nudgeAbout(r, 1, "req_theme", "nudge about the theme question")
		r.now = r.now.Add(time.Hour)
		r.userWrites()
		for _, f := range []domain.OrchestratorFollowUp{schema, theme} {
			if got := r.followUp(f.ID); got.Status != domain.FollowUpOpen {
				t.Fatalf("%s after an unrelated message = %+v", f.RelatedRef, got)
			}
		}
		answers(r, "req_schema")
		if got := r.followUp(schema.ID); got.Status != domain.FollowUpSatisfied {
			t.Fatalf("answered nudge = %+v", got)
		}
		if got := r.followUp(theme.ID); got.Status != domain.FollowUpOpen {
			t.Fatalf("other nudge after another answer = %+v", got)
		}
		r.now = r.now.Add(time.Hour + domain.WakeGatherWindow)
		r.tick(r.h)
		if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "the theme question") ||
			strings.Contains(r.delivery.sent[0].message, "schema question") {
			t.Fatalf("submissions = %+v", r.delivery.sent)
		}
	})
	t.Run("a message still meets user_replied and question_answered about nothing", func(t *testing.T) {
		r := newOutcomeRig(t)
		replied, err := r.followUps().Create(r.ctx, CreateFollowUpInput{
			SessionID: r.orchestratorID(), User: true, Delay: 2 * time.Hour, Unless: string(domain.FollowUpUserReplied),
			Instruction: "ask again about the release", RelatedRef: "req_release",
		})
		if err != nil {
			t.Fatal(err)
		}
		anyQuestion := nudgeAbout(r, 1, "", "nudge about the open question")
		r.now = r.now.Add(time.Hour)
		r.userWrites()
		for _, f := range []domain.OrchestratorFollowUp{replied, anyQuestion} {
			if got := r.followUp(f.ID); got.Status != domain.FollowUpSatisfied {
				t.Fatalf("%q after a message = %+v", f.Instruction, got)
			}
		}
	})
	t.Run("an answer meets only follow-ups about it", func(t *testing.T) {
		r := newOutcomeRig(t)
		anyQuestion := nudgeAbout(r, 1, "", "nudge about the open question")
		replied, err := r.followUps().Create(r.ctx, CreateFollowUpInput{
			SessionID: r.orchestratorID(), User: true, Delay: 2 * time.Hour, Unless: string(domain.FollowUpUserReplied),
			Instruction: "ask again about the schema", RelatedRef: "req_schema",
		})
		if err != nil {
			t.Fatal(err)
		}
		r.now = r.now.Add(time.Hour)
		answers(r, "req_schema")
		answers(r, "")
		for _, f := range []domain.OrchestratorFollowUp{anyQuestion, replied} {
			if got := r.followUp(f.ID); got.Status != domain.FollowUpOpen {
				t.Fatalf("%q after an answer = %+v", f.Instruction, got)
			}
		}
	})
	t.Run("a question_answered watch about a question fires on its answer", func(t *testing.T) {
		r := newOutcomeRig(t)
		f, err := r.followUps().Create(r.ctx, CreateFollowUpInput{
			SessionID: r.orchestratorID(), User: true, State: string(domain.FollowUpQuestionAnswered),
			Instruction: "start the migration", RelatedRef: "req_schema",
		})
		if err != nil {
			t.Fatal(err)
		}
		r.now = r.now.Add(time.Minute)
		r.userWrites()
		answers(r, "req_theme")
		if got := r.followUp(f.ID); got.Status != domain.FollowUpOpen || !got.DueAt.IsZero() {
			t.Fatalf("watch before its answer = %+v", got)
		}
		answers(r, "req_schema")
		r.now = r.now.Add(domain.WakeGatherWindow)
		r.tick(r.h)
		if len(r.delivery.sent) != 1 || !strings.Contains(r.delivery.sent[0].message, "start the migration") {
			t.Fatalf("submissions = %+v", r.delivery.sent)
		}
		if got := r.followUp(f.ID); got.Status != domain.FollowUpFired {
			t.Fatalf("watch = %+v", got)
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

func TestUnpauseWakeWithoutOutcomeTellsAboutAStuckWorker(t *testing.T) {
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
	r.endTurn()
	if len(r.notes) != 1 || !strings.Contains(r.notes[0].Title, "is stuck") {
		t.Fatalf("notifications = %+v, want a fallback tell about the stuck worker", r.notes)
	}
}

func TestUserMessageCountsOnlyOnceAccepted(t *testing.T) {
	r := newOutcomeRig(t)
	f, err := r.followUps().Create(r.ctx, CreateFollowUpInput{
		SessionID: r.orchestratorID(), User: true, Delay: 2 * time.Hour, Unless: string(domain.FollowUpUserReplied),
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
	res := r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Message: "Release is ready.", Reason: "user should know"})
	if !res.Held || len(r.notes) != 0 {
		t.Fatalf("result = %+v notes = %+v, want the tell held", res, r.notes)
	}
	if texts := r.pendingDigestTexts(); len(texts) != 1 || texts[0] != "Release is ready." {
		t.Fatalf("digest = %v, want the held tell's stand-in", texts)
	}
	r.notifyErr = errors.New("notifications down")
	r.now = r.now.Add(domain.TellQuietWindow + time.Minute)
	_ = r.h.Tick(r.ctx)
	if len(r.notes) != 0 {
		t.Fatalf("notes = %+v", r.notes)
	}
	r.now = r.now.Add(time.Minute)
	r.tick(r.h)
	if len(r.notes) != 1 || r.notes[0].Title != "Release is ready." {
		t.Fatalf("notes = %+v, want the held tell sent on retry", r.notes)
	}
	if texts := r.pendingDigestTexts(); len(texts) != 0 {
		t.Fatalf("digest = %v, want the stand-in marked delivered", texts)
	}
}

func TestFailedWakeDoneLeavesTheWakeOpenForItsFallback(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportNeedsInput, "Which region?")
	r.afterGather()
	r.notifyErr = errors.New("notifications down")
	if _, err := r.o.Done(r.ctx, r.orchestratorID(), domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Message: "Worker needs a region.", Reason: "blocked"}); err == nil {
		t.Fatal("ao wake done succeeded with notifications down")
	}
	r.endTurn()
	if len(r.notes) != 1 || !strings.Contains(r.notes[0].Title, "needs your input") {
		t.Fatalf("notes = %+v, want the needs-input fallback after the failed outcome", r.notes)
	}
}

func TestDigestStaysPendingWhenTheChatWriteFails(t *testing.T) {
	r := newOutcomeRig(t)
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeDigest, Reason: "x", Message: "docs merged"})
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
		r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Message: "Release is ready.", Reason: "x"})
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
		r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Message: "First is ready.", Reason: "x"})
		r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Message: "Second is ready.", Reason: "x"})
		r.now = r.now.Add(domain.TellQuietWindow + time.Minute)
		r.tick(r.h)
		if len(r.notes) != 2 || r.notes[0].Title != "First is ready." || r.notes[1].Title != "Second is ready." {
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
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "asked for every run", Message: "Brief is in: one PR is failing CI."})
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
	r.done(domain.WakeDoneInput{Outcome: domain.WakeOutcomeTell, Reason: "asked for every run", Message: "Brief is in."})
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
