package orchestratorevent

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func (f *flow) healthLoop(mode domain.OrchestratorMode) *HealthLoop {
	return NewHealthLoop(f.store, f.filter.Handle, func(context.Context) domain.OrchestratorMode { return mode }, func() time.Time { return f.now }, nil)
}

func (f *flow) tick(h *HealthLoop) {
	f.t.Helper()
	if err := h.Tick(f.ctx); err != nil {
		f.t.Fatal(err)
	}
}

func TestHealthLoopFiresDueTimersInV2Only(t *testing.T) {
	f := newFlow(t)
	timer, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_t", ProjectID: "proj", Kind: domain.FollowUpTimer, DueAt: f.now.Add(10 * time.Minute),
		Instruction: "check CI", CreatedAt: f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(11 * time.Minute)
	f.tick(f.healthLoop(domain.OrchestratorModeV1))
	if len(f.delivery.sent) != 0 {
		t.Fatalf("V1 fired a follow-up: %+v", f.delivery.sent)
	}
	f.tick(f.healthLoop(domain.OrchestratorModeV2))
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "fu_t is due: check CI") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
	got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, timer.ID)
	if err != nil || got.Status != domain.FollowUpFired {
		t.Fatalf("timer = %+v, %v", got, err)
	}
}

func TestACancelDuringTheWakeThatFiresTheTimerComesTooLate(t *testing.T) {
	f := newFlow(t)
	orchestrator := f.orchestratorID()
	svc := f.followUps()
	svc.SetSerialize(f.coordinator.Exclusive)
	timer, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: orchestrator, Delay: 10 * time.Minute, Instruction: "check CI"})
	if err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(11 * time.Minute)
	canceled := make(chan error, 1)
	f.delivery.during = func() {
		f.delivery.during = nil
		go func() {
			_, err := svc.Cancel(f.ctx, orchestrator, timer.ID)
			canceled <- err
		}()
		select {
		case err := <-canceled:
			canceled <- err
		case <-time.After(200 * time.Millisecond):
		}
	}
	f.tick(f.healthLoop(domain.OrchestratorModeV2))
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, timer.ID+" is due") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
	var apiErr *apierr.Error
	if err := <-canceled; !errors.As(err, &apiErr) || apiErr.Code != "FOLLOW_UP_NOT_OPEN" {
		t.Fatalf("cancel after the wake took the timer = %v", err)
	}
	got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, timer.ID)
	if err != nil || got.Status != domain.FollowUpFired {
		t.Fatalf("timer = %+v, %v", got, err)
	}
}

func TestHealthLoopRetiresUnclaimedCheckpointsBeforeExpiry(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	checkpoint := f.report(worker, domain.ReportCheckpoint, "halfway")
	f.now = f.now.Add(RideAlongLimit + time.Minute)
	f.tick(f.healthLoop(domain.OrchestratorModeV1))
	got := f.get(checkpoint.ID)
	if got.DeliveryState != domain.ReportAcknowledged || got.FilterDecision != domain.ReportFilterHold {
		t.Fatalf("checkpoint after a day = %+v", got)
	}
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a retired checkpoint was delivered: %+v", f.delivery.sent)
	}
}

func (f *flow) setActivity(id domain.SessionID, state domain.ActivityState) {
	f.t.Helper()
	rec, ok, err := f.store.GetSession(f.ctx, id)
	if err != nil || !ok {
		f.t.Fatalf("get session %s: %v %v", id, ok, err)
	}
	rec.Activity = domain.Activity{State: state, LastActivityAt: f.now}
	if err := f.store.UpdateSession(f.ctx, rec); err != nil {
		f.t.Fatal(err)
	}
}

func TestHealthLoopWakesOnceWhenNoWorkerIsRunning(t *testing.T) {
	f := newFlow(t)
	f.setDoneReports(domain.DoneReportsLog)
	first := f.session(domain.KindWorker)
	second := f.session(domain.KindWorker)
	f.setActivity(second, domain.ActivityActive)
	f.report(first, domain.ReportDone, "PR merged")
	h := f.healthLoop(domain.OrchestratorModeV2)

	f.now = f.now.Add(time.Minute)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke while a worker is running: %+v", f.delivery.sent)
	}

	f.setActivity(second, domain.ActivityIdle)
	f.report(second, domain.ReportDone, "docs updated")
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke before the last done settled: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(time.Minute)
	f.tick(h)
	f.tick(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one idle wake", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	for _, want := range []string{"No worker is running", "2 done reports", "PR merged", "docs updated"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("idle wake is missing %q:\n%s", want, msg)
		}
	}
}

func TestHealthLoopIdleWakeIgnoresTimersOnOtherWorkers(t *testing.T) {
	f := newFlow(t)
	f.setDoneReports(domain.DoneReportsLog)
	worker, other := f.session(domain.KindWorker), f.session(domain.KindWorker)
	f.report(worker, domain.ReportDone, "merged")
	f.setActivity(other, domain.ActivityIdle)
	for _, fu := range []domain.OrchestratorFollowUp{
		{ID: "fu_any", ProjectID: "proj", Kind: domain.FollowUpTimer, DueAt: f.now.Add(time.Hour), Instruction: "check in later", CreatedAt: f.now},
		{ID: "fu_other", ProjectID: "proj", Kind: domain.FollowUpTimer, TargetSessionID: other, DueAt: f.now.Add(time.Hour), Instruction: "look at the other", CreatedAt: f.now},
	} {
		if _, err := f.store.CreateOrchestratorFollowUp(f.ctx, fu); err != nil {
			t.Fatal(err)
		}
	}
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = f.now.Add(5 * time.Minute)
	f.tick(h)
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "merged") {
		t.Fatalf("submissions = %+v, want the idle wake despite timers on no waiting worker", f.delivery.sent)
	}
}

func TestHealthLoopLeavesWaitingDoneToAnOpenTimer(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.report(worker, domain.ReportDone, "merged")
	if _, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_t", ProjectID: "proj", Kind: domain.FollowUpTimer, TargetSessionID: worker, DueAt: f.now.Add(time.Hour),
		Instruction: "review the batch", CreatedAt: f.now,
	}); err != nil {
		t.Fatal(err)
	}
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = f.now.Add(5 * time.Minute)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke although a timer is set: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(time.Hour)
	f.tick(h)
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "review the batch") || !strings.Contains(f.delivery.sent[0].message, "merged") {
		t.Fatalf("submissions = %+v, want the timer wake carrying the done", f.delivery.sent)
	}
}

func TestHealthLoopTimesOutWatches(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.setActivity(worker, domain.ActivityActive)
	svc := f.followUps()
	conditional, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "checkpoint", Timeout: 90 * time.Minute, Instruction: "CI passes on your PR"})
	if err != nil {
		t.Fatal(err)
	}
	done, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Timeout: 90 * time.Minute, Instruction: "merge it"})
	if err != nil {
		t.Fatal(err)
	}
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = f.now.Add(89 * time.Minute)
	f.setActivity(worker, domain.ActivityActive)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("timed out early: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(2 * time.Minute)
	f.setActivity(worker, domain.ActivityActive)
	f.tick(h)
	f.tick(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one wake for both watches", f.delivery.sent)
	}
	all := f.delivery.sent[0].message
	for _, want := range []string{`has not confirmed "CI passes on your PR" within 1h30m`, "has not reported done within 1h30m", "Your follow-up for it: merge it"} {
		if !strings.Contains(all, want) {
			t.Fatalf("timeout wakes are missing %q:\n%s", want, all)
		}
	}
	for _, id := range []string{conditional.ID, done.ID} {
		if got, _, err := f.store.GetOrchestratorFollowUp(f.ctx, id); err != nil || got.Status != domain.FollowUpTimedOut {
			t.Fatalf("watch %s = %+v, %v", id, got, err)
		}
	}
}

func (f *flow) turn(worker domain.SessionID, started, ended time.Time) {
	f.t.Helper()
	if err := f.store.RecordWorkerTurnStarted(f.ctx, worker, started); err != nil {
		f.t.Fatal(err)
	}
	if err := f.store.RecordWorkerTurnEnded(f.ctx, worker, ended); err != nil {
		f.t.Fatal(err)
	}
}

func (f *flow) silentReports(worker domain.SessionID) []domain.ReportRecord {
	f.t.Helper()
	reports, err := f.store.ListReportsBySession(f.ctx, worker)
	if err != nil {
		f.t.Fatal(err)
	}
	var silent []domain.ReportRecord
	for _, r := range reports {
		if r.State == domain.ReportSilent {
			silent = append(silent, r)
		}
	}
	return silent
}

func TestSilentStopRidesAlongOncePerTurn(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	asker := f.session(domain.KindWorker)
	f.turn(worker, f.now, f.now.Add(5*time.Minute))
	h := f.healthLoop(domain.OrchestratorModeV2)

	f.now = f.now.Add(14 * time.Minute)
	f.tick(h)
	if got := f.silentReports(worker); len(got) != 0 {
		t.Fatalf("reported before 10 minutes: %+v", got)
	}
	f.now = f.now.Add(2 * time.Minute)
	f.tick(h)
	f.tick(h)
	got := f.silentReports(worker)
	if len(got) != 1 || f.get(got[0].ID).FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("silent reports = %+v, want one riding along", got)
	}
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a silent stop woke the orchestrator by default: %+v", f.delivery.sent)
	}
	f.report(asker, domain.ReportNeedsInput, "which region?")
	f.afterGather()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "[silent] ") ||
		!strings.Contains(f.delivery.sent[0].message, "Stopped mid-task without reporting; its turn ended 11m ago.") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
}

func TestSilentStopSkipsExpectedQuiet(t *testing.T) {
	cases := map[string]func(f *flow, worker domain.SessionID){
		"reported during the turn": func(f *flow, worker domain.SessionID) {
			f.report(worker, domain.ReportCheckpoint, "tests pass")
		},
		"said it is waiting": func(f *flow, worker domain.SessionID) {
			f.report(worker, domain.ReportWaiting, "CI running")
		},
		"user wrote to it recently": func(f *flow, worker domain.SessionID) {
			if _, err := f.store.RecordSessionLatestUserPrompt(f.ctx, worker, "try again", f.now.Add(10*time.Minute)); err != nil {
				f.t.Fatal(err)
			}
		},
		"silentWorkers off": func(f *flow, _ domain.SessionID) {
			project, _, _ := f.store.GetProject(f.ctx, "proj")
			project.Config.SilentWorkers = domain.SilentWorkersOff
			if err := f.store.UpsertProject(f.ctx, project); err != nil {
				f.t.Fatal(err)
			}
		},
		"still running": func(f *flow, worker domain.SessionID) {
			f.setActivity(worker, domain.ActivityActive)
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFlow(t)
			worker := f.session(domain.KindWorker)
			start := f.now
			setup(f, worker)
			f.turn(worker, start, start.Add(5*time.Minute))
			f.now = start.Add(16 * time.Minute)
			f.tick(f.healthLoop(domain.OrchestratorModeV2))
			if got := f.silentReports(worker); len(got) != 0 {
				t.Fatalf("silent reports = %+v, want none", got)
			}
		})
	}
}

func TestWaitingCoversOnlyTheTurnItWasSentIn(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.report(worker, domain.ReportWaiting, "CI running")
	f.now = f.now.Add(time.Hour)
	f.turn(worker, f.now, f.now.Add(5*time.Minute))
	f.now = f.now.Add(16 * time.Minute)
	f.tick(f.healthLoop(domain.OrchestratorModeV2))
	if got := f.silentReports(worker); len(got) != 1 {
		t.Fatalf("silent reports = %+v, want one for the later turn", got)
	}
}

func TestSilentStopsWakeOnceTogetherWithWakeSetting(t *testing.T) {
	f := newFlow(t)
	project, _, _ := f.store.GetProject(f.ctx, "proj")
	project.Config.SilentWorkers = domain.SilentWorkersWake
	if err := f.store.UpsertProject(f.ctx, project); err != nil {
		t.Fatal(err)
	}
	first := f.session(domain.KindWorker)
	second := f.session(domain.KindWorker)
	f.turn(first, f.now, f.now.Add(time.Minute))
	f.turn(second, f.now, f.now.Add(2*time.Minute))
	f.now = f.now.Add(15 * time.Minute)
	f.tick(f.healthLoop(domain.OrchestratorModeV2))
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("woke before the grouping delay: %+v", f.delivery.sent)
	}
	f.now = f.now.Add(domain.WakeGatherWindow)
	f.runDue()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one wake for both", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "/"+string(first)+")") || !strings.Contains(msg, "/"+string(second)+")") {
		t.Fatalf("wake is missing a worker:\n%s", msg)
	}
}

func TestSilentWatchWakesEvenWhenLogged(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	if _, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "silent", Instruction: "restart it"}); err != nil {
		t.Fatal(err)
	}
	if len(f.asked) != 0 {
		t.Fatalf("a silent watch messaged the worker: %+v", f.asked)
	}
	f.turn(worker, f.now, f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(f.healthLoop(domain.OrchestratorModeV2))
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "Your follow-up for this: restart it") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
}

func (f *flow) timerAt(id string, due time.Time) {
	f.t.Helper()
	if _, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: id, ProjectID: "proj", Kind: domain.FollowUpTimer, DueAt: due, Instruction: "check the deploy", CreatedAt: f.now,
	}); err != nil {
		f.t.Fatal(err)
	}
}

func TestTimerAndStuckJustAfterItShareOneWake(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	due := f.now.Add(45 * time.Minute)
	f.timerAt("fu_t", due)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = due.Add(100 * time.Millisecond)
	f.setActivity(worker, domain.ActivityActive)
	f.report(worker, domain.ReportStuck, "migration fails")
	f.now = due.Add(domain.WakeGatherWindow)
	f.tick(h)
	f.runDue()
	f.now = f.now.Add(time.Minute)
	f.runDue()
	f.tick(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one wake", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "fu_t is due: check the deploy") || !strings.Contains(msg, "migration fails") {
		t.Fatalf("wake:\n%s", msg)
	}
}

func TestStuckAndTimerJustAfterItShareOneWake(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.setActivity(worker, domain.ActivityActive)
	due := f.now.Add(45*time.Minute + 900*time.Millisecond)
	f.timerAt("fu_t", due)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = due.Add(100*time.Millisecond - time.Second)
	f.report(worker, domain.ReportStuck, "migration fails")
	f.now = f.now.Add(domain.WakeGatherWindow)
	f.setActivity(worker, domain.ActivityActive)
	f.runDue()
	f.tick(h)
	f.now = f.now.Add(time.Minute)
	f.runDue()
	f.tick(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one wake", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "fu_t is due: check the deploy") || !strings.Contains(msg, "migration fails") {
		t.Fatalf("wake:\n%s", msg)
	}
	if got, _, _ := f.store.GetOrchestratorFollowUp(f.ctx, "fu_t"); got.Status != domain.FollowUpFired {
		t.Fatalf("timer = %+v, want fired with the report wake", got)
	}
}

func TestNextWaitWakesForTheGatherWindowOfTheNextFollowUp(t *testing.T) {
	f := newFlow(t)
	h := f.healthLoop(domain.OrchestratorModeV2)
	if got := h.NextWait(f.ctx); got != HealthInterval {
		t.Fatalf("no follow-ups: %v", got)
	}
	f.timerAt("fu_far", f.now.Add(10*time.Minute))
	if got := h.NextWait(f.ctx); got != HealthInterval {
		t.Fatalf("far timer: %v", got)
	}
	f.timerAt("fu_near", f.now.Add(25*time.Second))
	if got := h.NextWait(f.ctx); got != 25*time.Second {
		t.Fatalf("near timer: %v, want its due time", got)
	}
	f.now = f.now.Add(26 * time.Second)
	if got, want := h.NextWait(f.ctx), domain.WakeGatherWindow-time.Second; got != want {
		t.Fatalf("after the due time: %v, want the end of its gather window %v", got, want)
	}
}

func TestTimerFiresAtItsDueTimeWhileTheOrchestratorIsInATurn(t *testing.T) {
	f := newFlow(t)
	due := f.now.Add(10 * time.Minute)
	f.timerAt("fu_t", due)
	f.setActivity(f.orchestratorID(), domain.ActivityActive)
	f.now = due
	f.tick(f.healthLoop(domain.OrchestratorModeV2))
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "fu_t is due") {
		t.Fatalf("submissions = %+v, want the timer at once", f.delivery.sent)
	}
}

func TestTimerWaitsForTheGatherWindowWhileTheOrchestratorIsIdle(t *testing.T) {
	f := newFlow(t)
	due := f.now.Add(10 * time.Minute)
	f.timerAt("fu_t", due)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = due.Add(domain.WakeGatherWindow - time.Second)
	f.tick(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("fired inside the gather window: %+v", f.delivery.sent)
	}
	f.now = due.Add(domain.WakeGatherWindow)
	f.tick(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want the timer after the window", f.delivery.sent)
	}
}

func TestSilentStopIsFilteredAgainAfterAFilterError(t *testing.T) {
	f := newFlow(t)
	project, _, _ := f.store.GetProject(f.ctx, "proj")
	project.Config.SilentWorkers = domain.SilentWorkersWake
	if err := f.store.UpsertProject(f.ctx, project); err != nil {
		t.Fatal(err)
	}
	worker := f.session(domain.KindWorker)
	f.turn(worker, f.now, f.now.Add(time.Minute))
	failOnce := true
	h := NewHealthLoop(f.store, func(ctx context.Context, e domain.OrchestratorEvent) error {
		if failOnce {
			failOnce = false
			return errors.New("store busy")
		}
		return f.filter.Handle(ctx, e)
	}, func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }, func() time.Time { return f.now }, nil)

	f.now = f.now.Add(15 * time.Minute)
	if err := h.Tick(f.ctx); err == nil {
		t.Fatal("the first tick should report the filter error")
	}
	f.tick(h)
	got := f.silentReports(worker)
	if len(got) != 1 || got[0].FilterDecision != domain.ReportFilterWake {
		t.Fatalf("silent reports = %+v, want the same one set to wake", got)
	}
	f.afterGather()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want the silent-stop wake", f.delivery.sent)
	}
}

func TestSilentStopIsFilteredAgainAfterABackgroundTurn(t *testing.T) {
	f := newFlow(t)
	project, _, _ := f.store.GetProject(f.ctx, "proj")
	project.Config.SilentWorkers = domain.SilentWorkersWake
	if err := f.store.UpsertProject(f.ctx, project); err != nil {
		t.Fatal(err)
	}
	worker := f.session(domain.KindWorker)
	f.turn(worker, f.now, f.now.Add(time.Minute))
	failOnce := true
	h := NewHealthLoop(f.store, func(ctx context.Context, e domain.OrchestratorEvent) error {
		if failOnce {
			failOnce = false
			return errors.New("store busy")
		}
		return f.filter.Handle(ctx, e)
	}, func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }, func() time.Time { return f.now }, nil)

	f.now = f.now.Add(15 * time.Minute)
	if err := h.Tick(f.ctx); err == nil {
		t.Fatal("the first tick should report the filter error")
	}
	// A background turn runs before the retry; the undecided note is still replayed.
	f.turn(worker, f.now.Add(time.Second), f.now.Add(2*time.Second))
	f.now = f.now.Add(time.Minute)
	f.tick(h)
	got := f.silentReports(worker)
	if len(got) != 1 || got[0].FilterDecision != domain.ReportFilterWake {
		t.Fatalf("silent reports = %+v, want the same one set to wake", got)
	}
	f.afterGather()
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want the silent-stop wake", f.delivery.sent)
	}
}

func TestTimerWakeKeyIsAValidDeliveryIDAndSurvivesARetry(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	due := f.now.Add(45 * time.Minute)
	f.timerAt("fu_a", due)
	f.timerAt("fu_b", due)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = due.Add(100 * time.Millisecond)
	f.setActivity(worker, domain.ActivityActive)
	f.report(worker, domain.ReportStuck, "migration fails")
	f.now = due.Add(domain.WakeGatherWindow)

	f.delivery.failNext = errors.New("prompt submission was not observed")
	_ = h.Tick(f.ctx)
	f.now = f.now.Add(time.Minute)
	f.runDue()
	if len(f.delivery.sent) != 2 {
		t.Fatalf("submissions = %+v, want the failed wake and its retry", f.delivery.sent)
	}
	first, retry := f.delivery.sent[0], f.delivery.sent[1]
	if id, ok := domain.ReportDeliveryID(domain.WrapReportDelivery(first.key, first.message)); !ok || id != first.key {
		t.Fatalf("key %q is not a valid delivery id", first.key)
	}
	if retry.key != first.key || retry.message != first.message {
		t.Fatalf("retry changed the delivery:\n%q %q\n%q %q", first.key, first.message, retry.key, retry.message)
	}
}

func TestSweepRetiresWaitingAndSilentReportsBeforeTheyWake(t *testing.T) {
	f := newFlow(t)
	worker, busy := f.session(domain.KindWorker), f.session(domain.KindWorker)
	f.setActivity(busy, domain.ActivityActive)
	waiting := f.report(worker, domain.ReportWaiting, "CI running")
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.now = f.now.Add(RideAlongLimit + time.Minute)
	f.tick(h)
	if got := f.get(waiting.ID); got.DeliveryState != domain.ReportAcknowledged {
		t.Fatalf("waiting report after a day = %+v, want retired", got)
	}
	f.now = f.now.Add(2 * time.Hour)
	f.runDue()
	if len(f.delivery.sent) != 0 {
		t.Fatalf("a waiting report woke the orchestrator: %+v", f.delivery.sent)
	}
}

func TestCrashedWorkerReportedOnceAfterGrace(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	f.setActivity(worker, domain.ActivityExited)
	f.turn(worker, f.now.Add(-time.Minute), f.now)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.tick(h)
	if len(f.silentReports(worker)) != 0 {
		t.Fatal("reported before grace")
	}
	f.now = f.now.Add(SilentStopAfter)
	f.tick(h)
	f.tick(h)
	if len(f.silentReports(worker)) != 1 {
		t.Fatal("expected one crash report")
	}
}
func TestDoneWatchFlagsMissingReport(t *testing.T) {
	r := newOutcomeRig(t)
	f := r.flow
	worker := f.session(domain.KindWorker)
	if _, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "start B"}); err != nil {
		t.Fatal(err)
	}
	if len(f.asked) != 0 {
		t.Fatalf("a done watch messaged the worker: %+v", f.asked)
	}
	f.turn(worker, f.now, f.now.Add(time.Minute))
	f.now = f.now.Add(12 * time.Minute)
	f.tick(r.h)
	f.runDue()
	f.tick(r.h)
	f.runDue()
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "ended without reporting") || !strings.Contains(f.delivery.sent[0].message, "Your follow-up for this: start B") {
		t.Fatalf("submissions = %+v", f.delivery.sent)
	}
	*r.turnState = domain.TurnStateFailed
	r.endWakeTurn("")
	f.tick(r.h)
	if len(r.shown) != 1 || strings.Count(r.shown[0].Text, "ended without reporting. Completion is unconfirmed.") != 1 {
		t.Fatalf("failed wake recovery = %+v", r.shown)
	}
}
