package orchestratorevent

import (
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
