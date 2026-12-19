package orchestratorevent

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestQuestionMarkedDigestStillReachesTheUser(t *testing.T) {
	for _, on := range []bool{true, false} {
		r := newOutcomeRig(t)
		r.setDigest(on)
		res := r.endWith("[digest] The preview is ready. Build the color picker?")
		if res.Outcome != domain.WakeOutcomeTell || len(r.tells()) != 1 || r.tells()[0].Text != "The preview is ready. Build the color picker?" {
			t.Fatalf("digest on=%v: result %+v chat %+v, want the question told without its marker", on, res, r.shown)
		}
		if len(r.notes) != 1 || r.notes[0].Body != "The preview is ready. Build the color picker?" || len(r.pendingDigestTexts()) != 0 {
			t.Fatalf("digest on=%v: notes %+v pending %v, want one notification and no digest line", on, r.notes, r.pendingDigestTexts())
		}
	}
}

func TestMutedQuestionsStillShowInTheChat(t *testing.T) {
	r := newOutcomeRig(t)
	r.wants = domain.OrchestratorNotifications{}
	r.endWith("Use Postgres?")
	if len(r.notes) != 0 || len(r.tells()) != 1 || r.tells()[0].NotificationID != "" {
		t.Fatalf("notes %+v chat %+v, want the question in the chat only", r.notes, r.shown)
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
			if len(r.notes) != tc.want || len(r.tells()) != 1 || r.tells()[0].Detail != "PR #9107 is failing CI." {
				t.Fatalf("notes %+v chat %+v, want %d notifications and the result in the chat", r.notes, r.shown, tc.want)
			}
		})
	}
}
