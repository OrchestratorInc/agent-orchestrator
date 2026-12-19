package orchestratorevent

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestQuestionMarkedDigestStillReachesTheUser(t *testing.T) {
	for _, on := range []bool{true, false} {
		r := newOutcomeRig(t)
		r.setDigest(on)
		res := r.endWith("[digest] The preview is ready. Build the color picker?")
		if res.Outcome != domain.WakeOutcomeTell || len(r.notes) != 1 || r.notes[0].Text != "The preview is ready. Build the color picker?" {
			t.Fatalf("digest on=%v: result %+v chat %+v, want the question told without its marker", on, res, r.shown)
		}
		if len(r.alerts) != 1 || r.alerts[0].Body != "The preview is ready. Build the color picker?" || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("digest on=%v: notes %+v pending %v, want one notification and no digest line", on, r.alerts, r.pendingDigestTexts())
		}
	}
}

func TestMutedQuestionsStillShowInTheChat(t *testing.T) {
	r := newOutcomeRig(t)
	r.wants = domain.OrchestratorNotifications{}
	r.endWith("Use Postgres?")
	if len(r.alerts) != 0 || len(r.notes) != 1 {
		t.Fatalf("notes %+v chat %+v, want the question in the chat only", r.alerts, r.shown)
	}
}

func TestRoutineResultsNotifyOnlyWhenTurnedOn(t *testing.T) {
	for name, tc := range map[string]struct {
		wants domain.OrchestratorNotifications
		reply string
		want  int
	}{
		"off by default":             {domain.DefaultOrchestratorNotifications(), "Brief is in.", 0},
		"on":                         {domain.OrchestratorNotifications{Routines: true}, "Brief is in.", 1},
		"a question needs the user":  {domain.DefaultOrchestratorNotifications(), "Brief is in. Fix the failing PR?", 1},
		"a question follows its own": {domain.OrchestratorNotifications{Routines: true}, "Brief is in. Fix the failing PR?", 0},
	} {
		t.Run(name, func(t *testing.T) {
			r := newOutcomeRig(t)
			r.wants = tc.wants
			r.addWorkerRoutine("rt_brief", "Morning brief")
			workers := &fakeRoutineWorkers{f: r.flow}
			r.h.SetRoutineWorkers(workers)
			r.at(r.h, 14, 9, 0)
			r.reportAs(workers.started[0], domain.ReportDone, "PR #9107 is failing CI.")
			r.runDue()
			r.endWakeTurn(tc.reply)
			if len(r.alerts) != tc.want || len(r.notes) != 1 || r.notes[0].Detail != "PR #9107 is failing CI." {
				t.Fatalf("notes %+v chat %+v, want %d notifications and the result in the chat", r.alerts, r.shown, tc.want)
			}
			if name == "on" && (!strings.HasSuffix(r.alerts[0].Title, " · Morning brief") || r.alerts[0].Body != "Brief is in.\n\nPR #9107 is failing CI.") {
				t.Fatalf("notification %+v, want it titled with the routine and the result as its message", r.alerts[0])
			}
		})
	}
}

func TestOnlyAQuestionOrAStuckWorkerNotifiesByDefault(t *testing.T) {
	r := newOutcomeRig(t)
	r.endWith("Merged the docs PR.")
	if len(r.alerts) != 0 || len(r.notes) != 1 {
		t.Fatalf("notes %+v chat %+v, want a statement in the chat only", r.alerts, r.notes)
	}
	w := openWake{Key: "facts", ProjectID: "proj", SessionID: r.orchestratorID(), StartedAt: r.now, NeedsUser: true}
	if _, err := r.o.endWake(r.ctx, w, "Checkout is blocked.", "turn gave no answer"); err != nil {
		t.Fatal(err)
	}
	if len(r.alerts) != 1 || r.alerts[0].Body != "Checkout is blocked." || r.alerts[0].SourceKey != "orchestrator_message:facts" {
		t.Fatalf("notes %+v, want the facts to notify", r.alerts)
	}
}

func TestFailedNotificationIsRetried(t *testing.T) {
	r := newOutcomeRig(t)
	worker := r.session(domain.KindWorker)
	r.report(worker, domain.ReportBlocked, "Which region?")
	r.afterGather()
	r.replies["turn-1"] = "Which region should the worker use?"
	r.notifyErr = errors.New("notifications down")
	*r.turnOver = true
	r.setActivity(r.orchestratorID(), domain.ActivityIdle)
	_ = r.h.Tick(r.ctx)
	if len(r.alerts) != 0 || len(r.o.open) != 1 {
		t.Fatalf("notes %+v open %+v, want the wake kept after the failed send", r.alerts, r.o.open)
	}
	r.tick(r.h)
	if len(r.alerts) != 1 || r.alerts[0].Body != "Which region should the worker use?" || len(r.o.open) != 0 {
		t.Fatalf("notes %+v open %+v, want it sent on retry", r.alerts, r.o.open)
	}
}

func TestDigestMarkedQuestionMidReplyShowsWithoutNotifying(t *testing.T) {
	r := newOutcomeRig(t)
	r.setDigest(false)
	r.endWith("[digest] Use Postgres? I recommend it.")
	if len(r.notes) != 1 || r.notes[0].Text != "Use Postgres? I recommend it." || len(r.alerts) != 0 {
		t.Fatalf("chat %+v notes %+v, want it in the chat only", r.notes, r.alerts)
	}
}

func TestHeldTellStillNotifiesAfterARestart(t *testing.T) {
	for name, tc := range map[string]struct {
		wake openWake
		want int
	}{
		"facts about a stuck worker": {openWake{NeedsUser: true}, 1},
		"a routine's result":         {openWake{TriggerKind: domain.WakeTriggerRoutine}, 1},
		"an ordinary statement":      {openWake{}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			r := newOutcomeRig(t)
			r.setDigest(false)
			r.wants.Routines = true
			r.userWrites()
			w := tc.wake
			w.Key, w.ProjectID, w.SessionID, w.StartedAt = "held", "proj", r.orchestratorID(), r.now
			if res, err := r.o.endWake(r.ctx, w, "Checkout is blocked.", "final reply"); err != nil || !res.Held {
				t.Fatalf("result %+v err %v, want it held", res, err)
			}
			r.o.mu.Lock()
			r.o.held = nil
			r.o.mu.Unlock()
			r.now = r.now.Add(domain.TellQuietWindow + time.Second)
			r.tick(r.h)
			if tc.wake.TriggerKind == domain.WakeTriggerRoutine && (len(r.alerts) != 1 || !strings.HasSuffix(r.alerts[0].Title, " · Routine")) {
				t.Fatalf("notes %+v, want a routine title without the lost name", r.alerts)
			}
			if len(r.notes) != 1 || len(r.alerts) != tc.want {
				t.Fatalf("chat %+v notes %+v, want %d notifications", r.notes, r.alerts, tc.want)
			}
		})
	}
}

func TestRoutineTriggersCarryTheirNames(t *testing.T) {
	f := &Filter{}
	tick := domain.ScheduledTickEvent("proj", []domain.RoutineDue{{RoutineID: "rt_a", Name: "Morning brief"}, {RoutineID: "rt_b", Name: "Triage"}}, time.Now())
	worker := domain.RoutineWorkerEvent("proj", domain.RoutineWorkerPayload{Name: domain.RoutineWorkerNamePrefix + "Triage"}, time.Now())
	for _, tc := range []struct {
		event domain.OrchestratorEvent
		want  string
	}{{tick, "Morning brief,Triage"}, {worker, "Triage"}} {
		trigger, err := f.trigger(context.Background(), tc.event)
		if err != nil || strings.Join(trigger.Routines, ",") != tc.want {
			t.Fatalf("routines %v err %v, want %s", trigger.Routines, err, tc.want)
		}
	}
}
