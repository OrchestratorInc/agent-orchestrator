package orchestratorevent

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/prwatch"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func (f *flow) editConfig(edit func(*domain.ProjectConfig)) {
	f.t.Helper()
	project, ok, err := f.store.GetProject(f.ctx, "proj")
	if err != nil || !ok {
		f.t.Fatalf("get project: %v %v", ok, err)
	}
	edit(&project.Config)
	if err := f.store.UpsertProject(f.ctx, project); err != nil {
		f.t.Fatal(err)
	}
}

func (f *flow) setPaused(paused bool) {
	f.editConfig(func(c *domain.ProjectConfig) { c.Paused = paused })
}

func (f *flow) settle(h *HealthLoop) {
	f.t.Helper()
	f.runDue()
	f.tick(h)
	f.runDue()
	f.tick(h)
}

func (f *flow) followUp(id string) domain.OrchestratorFollowUp {
	f.t.Helper()
	got, ok, err := f.store.GetOrchestratorFollowUp(f.ctx, id)
	if err != nil || !ok {
		f.t.Fatalf("get follow-up %s: %v %v", id, ok, err)
	}
	return got
}

func TestPausedHoldsEveryWakeAndUnpauseSendsOne(t *testing.T) {
	f := newFlow(t)
	asker := f.session(domain.KindWorker)
	stucker := f.session(domain.KindWorker)
	finisher := f.session(domain.KindWorker)
	watched := f.session(domain.KindWorker)
	quiet := f.session(domain.KindWorker)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: watched, State: "done", Instruction: "review and merge"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.CreateOrchestratorFollowUp(f.ctx, domain.OrchestratorFollowUp{
		ID: "fu_t", ProjectID: "proj", Kind: domain.FollowUpTimer, DueAt: f.now.Add(10 * time.Minute), Instruction: "check CI", CreatedAt: f.now,
	}); err != nil {
		t.Fatal(err)
	}
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.editConfig(func(c *domain.ProjectConfig) { c.SilentWorkers = domain.SilentWorkersWake })
	f.turn(quiet, f.now, f.now.Add(time.Minute))
	f.setPaused(true)

	ask := f.report(asker, domain.ReportNeedsInput, "which API version?")
	stuck := f.report(stucker, domain.ReportStuck, "blocked on credentials")
	f.report(stucker, domain.ReportStuck, "blocked on credentials")
	f.report(stucker, domain.ReportStuck, "blocked on credentials")
	f.report(finisher, domain.ReportDone, "docs updated")
	f.report(watched, domain.ReportDone, "schema merged")
	f.settle(h)
	f.now = f.now.Add(40 * time.Minute)
	f.settle(h)

	if len(f.delivery.sent) != 0 {
		t.Fatalf("paused orchestrator was woken: %+v", f.delivery.sent)
	}
	for _, id := range []string{ask.ID, stuck.ID} {
		if got := f.get(id); got.FilterReason != domain.ReportHeldPaused || got.DeliveryState != domain.ReportPending {
			t.Fatalf("report %s = %s %q, want pending and held", id, got.DeliveryState, got.FilterReason)
		}
	}
	if got := f.get(stuck.ID); got.RepeatCount != 3 {
		t.Fatalf("stuck repeats = %d, want 3", got.RepeatCount)
	}
	if f.followUp("fu_t").Status != domain.FollowUpOpen || f.followUp(watch.ID).Status != domain.FollowUpOpen {
		t.Fatalf("follow-ups fired while paused: %+v %+v", f.followUp("fu_t"), f.followUp(watch.ID))
	}

	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("unpause wakes = %d, want 1: %+v", len(f.delivery.sent), f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	_, rest, _ := strings.Cut(msg, "While paused:")
	summary, _, _ := strings.Cut("While paused:"+rest, "\n")
	for _, want := range []string{
		"While paused:", "/" + string(asker) + ") needs input", "/" + string(stucker) + ") stuck (3 times)",
		"/" + string(finisher) + ") done", "watch " + watch.ID + " fired", "follow-up fu_t came due",
		"/" + string(quiet) + ") stopped without reporting",
	} {
		if !strings.Contains(summary, want) {
			t.Fatalf("summary %q lacks %q", summary, want)
		}
	}
	for _, want := range []string{"which API version?", "blocked on credentials", "docs updated", "schema merged", "review and merge", "fu_t is due: check CI", "Stopped mid-task without reporting", "Reports since your previous turn:"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("wake lacks %q:\n%s", want, msg)
		}
	}
	if strings.Count(msg, "blocked on credentials") != 1 {
		t.Fatalf("repeats were not collapsed:\n%s", msg)
	}
	if got := f.followUp("fu_t"); got.Status != domain.FollowUpFired {
		t.Fatalf("timer = %+v, want fired", got)
	}
	if got := f.followUp(watch.ID); got.Status != domain.FollowUpFired || got.FiredReportID == "" {
		t.Fatalf("watch = %+v, want fired by the held done", got)
	}
	if got := f.get(ask.ID); got.DeliveryState != domain.ReportAcknowledged {
		t.Fatalf("held report = %s, want delivered", got.DeliveryState)
	}
	f.now = f.now.Add(time.Minute)
	f.settle(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("woke again after the unpause wake: %+v", f.delivery.sent[1:])
	}
}

func TestPausedProjectKeepsOldReportsFromExpiryAndSweep(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	asker := f.session(domain.KindWorker)
	ask := f.report(asker, domain.ReportNeedsInput, "before the pause")
	f.setPaused(true)
	checkpoint := f.report(worker, domain.ReportCheckpoint, "halfway")
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.settle(h)
	f.now = f.now.Add(25 * time.Hour)
	f.settle(h)

	if len(f.delivery.sent) != 0 {
		t.Fatalf("paused orchestrator was woken: %+v", f.delivery.sent)
	}
	for _, id := range []string{ask.ID, checkpoint.ID} {
		if got := f.get(id); got.DeliveryState != domain.ReportPending || got.FilterDecision == domain.ReportFilterHold {
			t.Fatalf("report %s = %s/%s %q, want pending, not failed or swept", id, got.DeliveryState, got.FilterDecision, got.FilterReason)
		}
	}
	if got := f.get(ask.ID); got.FilterReason != domain.ReportHeldPaused {
		t.Fatalf("report waiting before the pause = %q, want held", got.FilterReason)
	}

	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 1 {
		t.Fatalf("unpause wakes = %+v, want 1", f.delivery.sent)
	}
	for _, want := range []string{"before the pause", "halfway"} {
		if !strings.Contains(f.delivery.sent[0].message, want) {
			t.Fatalf("unpause wake lacks %q:\n%s", want, f.delivery.sent[0].message)
		}
	}
	for _, id := range []string{ask.ID, checkpoint.ID} {
		if got := f.get(id); got.DeliveryState != domain.ReportAcknowledged {
			t.Fatalf("report %s = %s, want delivered", id, got.DeliveryState)
		}
	}
}

func TestChatWhilePausedTakesWaitingReportsAlong(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.setPaused(true)
	ask := f.report(worker, domain.ReportNeedsInput, "which region?")
	f.settle(h)

	batch, err := f.coordinator.PreparePiggyback(f.ctx, f.orchestratorID())
	if err != nil {
		t.Fatal(err)
	}
	if len(batch.Reports) != 1 || batch.Reports[0].ID != ask.ID {
		t.Fatalf("chat batch = %+v, want the held report", batch.Reports)
	}
	if !strings.Contains(batch.AppendToUserMessage("hi"), "which region?") {
		t.Fatalf("chat message lacks the held report")
	}
	if err := f.coordinator.AcceptPiggyback(f.ctx, batch, "turn-chat"); err != nil {
		t.Fatal(err)
	}

	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("unpause woke after chat took everything: %+v", f.delivery.sent)
	}
}

func TestUnpauseWithNothingHeldSendsNothing(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.setPaused(true)
	f.settle(h)
	f.report(worker, domain.ReportCheckpoint, "only a checkpoint")
	f.settle(h)
	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 0 {
		t.Fatalf("unpause woke with nothing held: %+v", f.delivery.sent)
	}
}

func TestPausedDoesNothingInV1(t *testing.T) {
	f := newFlow(t)
	f.mode = domain.OrchestratorModeV1
	worker := f.session(domain.KindWorker)
	f.setPaused(true)
	ask := f.report(worker, domain.ReportNeedsInput, "which region?")
	f.settle(f.healthLoop(domain.OrchestratorModeV1))
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "which region?") {
		t.Fatalf("V1 submissions = %+v, want the report delivered", f.delivery.sent)
	}
	if got := f.get(ask.ID); got.FilterReason != "" {
		t.Fatalf("V1 report filter reason = %q, want none", got.FilterReason)
	}
}

func TestRepeatWhilePausedKeepsTheHoldSoUnpauseFiresTheWatch(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.setDoneReports(domain.DoneReportsLog)
	first := f.report(worker, domain.ReportDone, "ready")
	if first.FilterDecision != domain.ReportFilterRideAlong {
		t.Fatalf("first done = %s, want ride_along", first.FilterDecision)
	}
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "merge it"})
	if err != nil {
		t.Fatal(err)
	}
	f.setPaused(true)
	f.report(worker, domain.ReportDone, "ready")
	if got := f.get(first.ID); got.FilterReason != domain.ReportHeldPaused || got.RepeatCount != 2 {
		t.Fatalf("kept report = %q x%d, want held for the pause x2", got.FilterReason, got.RepeatCount)
	}

	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 1 || !strings.Contains(f.delivery.sent[0].message, "watch "+watch.ID+" fired") {
		t.Fatalf("submissions = %+v, want one unpause wake naming the watch", f.delivery.sent)
	}
	if got := f.followUp(watch.ID); got.Status != domain.FollowUpFired {
		t.Fatalf("watch = %s, want fired", got.Status)
	}
}

func TestCooldownStuckIsHeldForThePauseAndWakesOnUnpause(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.deliveredStuck(worker, "deploy fails")
	f.now = f.now.Add(3 * time.Minute)
	repeat := f.report(worker, domain.ReportStuck, "deploy fails")
	if !strings.HasPrefix(repeat.FilterReason, domain.ReportStuckCooldownPrefix) {
		t.Fatalf("repeat reason = %q, want the cooldown prefix", repeat.FilterReason)
	}
	f.setPaused(true)
	f.settle(h)
	f.now = f.now.Add(2 * time.Minute)
	f.setPaused(false)
	f.settle(h)
	if len(f.delivery.sent) != 2 || !strings.Contains(f.delivery.sent[1].message, "stuck") {
		t.Fatalf("submissions = %+v, want the held repeat in the unpause wake", f.delivery.sent)
	}
	if got := f.get(repeat.ID); got.DeliveryState != domain.ReportAcknowledged {
		t.Fatalf("repeat = %s, want delivered", got.DeliveryState)
	}
}

func TestWatchConfirmedWhilePausedIsNotAlsoTimedOut(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	h := f.healthLoop(domain.OrchestratorModeV2)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "merge it", Timeout: 5 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	f.setPaused(true)
	f.settle(h)
	f.now = f.now.Add(4 * time.Minute)
	f.report(worker, domain.ReportDone, "ready")
	f.now = f.now.Add(6 * time.Minute)
	f.settle(h)
	f.setPaused(false)
	f.settle(h)
	f.now = f.now.Add(time.Minute)
	f.settle(h)

	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want one unpause wake", f.delivery.sent)
	}
	msg := f.delivery.sent[0].message
	if !strings.Contains(msg, "watch "+watch.ID+" fired") || strings.Contains(msg, "has not reported") || strings.Contains(msg, "timed out") {
		t.Fatalf("unpause wake:\n%s\nwant the confirmation only", msg)
	}
	if got := f.followUp(watch.ID); got.Status != domain.FollowUpFired {
		t.Fatalf("watch = %s, want fired", got.Status)
	}
}

type failingFireStore struct {
	*sqlite.Store
	failures int
}

func (s *failingFireStore) FireOrchestratorFollowUp(ctx context.Context, id, reportID string, at time.Time) (bool, error) {
	if s.failures > 0 {
		s.failures--
		return false, errors.New("store busy")
	}
	return s.Store.FireOrchestratorFollowUp(ctx, id, reportID, at)
}

func TestReminderInAnUnclearWakeIsNotSentAgain(t *testing.T) {
	for _, how := range []string{"unpause wake", "report wake", "reminder wake"} {
		t.Run(how, func(t *testing.T) {
			f := newFlow(t)
			h := f.healthLoop(domain.OrchestratorModeV2)
			f.setPaused(how == "unpause wake")
			f.settle(h)
			if how != "reminder wake" {
				f.report(f.session(domain.KindWorker), domain.ReportNeedsInput, "which color?")
			}
			f.timerAt("timer", f.now.Add(time.Second))
			f.now = f.now.Add(time.Hour)
			f.setPaused(false)
			f.delivery.failNext = reportsvc.ErrDeliveryUnclear
			if how == "report wake" {
				_, _ = f.coordinator.RunDue(f.ctx)
			}
			_ = h.Tick(f.ctx)
			f.now = f.now.Add(time.Hour)
			f.settle(h)
			if got := f.followUp("timer"); len(f.delivery.sent) != 1 || got.Status != domain.FollowUpFired || got.FiredTurnID != "" {
				t.Fatalf("timer = %s in turn %q, sent %+v, want it fired in one wake with no turn", got.Status, got.FiredTurnID, f.delivery.sent)
			}
		})
	}
}

func TestWatchFireRetriedAfterAFailureFollowingTheUnpauseWake(t *testing.T) {
	f := newFlow(t)
	worker := f.session(domain.KindWorker)
	store := &failingFireStore{Store: f.store, failures: 1}
	h := NewHealthLoop(store, f.filter.Handle, func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }, func() time.Time { return f.now }, nil)
	watch, err := f.followUps().Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), WorkerID: worker, State: "done", Instruction: "merge it"})
	if err != nil {
		t.Fatal(err)
	}
	f.setPaused(true)
	f.settle(h)
	f.report(worker, domain.ReportDone, "ready")
	f.setPaused(false)
	f.runDue()
	_ = h.Tick(f.ctx)
	if len(f.delivery.sent) != 1 || f.followUp(watch.ID).Status != domain.FollowUpOpen {
		t.Fatalf("after the failed fire: %d wakes, watch %s; want 1 wake and the watch still open", len(f.delivery.sent), f.followUp(watch.ID).Status)
	}
	f.now = f.now.Add(time.Minute)
	f.tick(h)
	if got := f.followUp(watch.ID); got.Status != domain.FollowUpFired {
		t.Fatalf("watch = %s, want fired on the next tick", got.Status)
	}
	if len(f.delivery.sent) != 1 {
		t.Fatalf("submissions = %+v, want no second wake", f.delivery.sent)
	}
}

func TestPRWatchWakesOnceAndIsHeldWhilePaused(t *testing.T) {
	for _, paused := range []bool{false, true} {
		f := newFlow(t)
		svc := f.followUps()
		in := CreateFollowUpInput{SessionID: f.orchestratorID(), PR: "https://github.com/acme/web/pull/42", State: "addressed", Instruction: "review it again"}
		var api *apierr.Error
		if _, err := svc.Create(f.ctx, in); !errors.As(err, &api) || api.Code != "PR_WATCH_NOT_ATTACHED" {
			t.Fatalf("tool disabled: %v", err)
		}
		f.editConfig(func(c *domain.ProjectConfig) {
			c.Identity = &domain.OrchestratorIdentity{Objective: "Review PRs", PRWatch: true}
		})
		if _, err := svc.Create(f.ctx, in); !errors.As(err, &api) || api.Code != "PR_WATCH_UNAVAILABLE" {
			t.Fatalf("watcher unavailable: %v", err)
		}
		svc.SetPRWatching(func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error) {
			return `{"looked":true}`, nil
		})
		watch, err := svc.Create(f.ctx, in)
		if err != nil {
			t.Fatal(err)
		}
		if f.followUp(watch.ID).PRSeen != `{"looked":true}` {
			t.Fatal("missing initial state")
		}
		if _, err := svc.Create(f.ctx, in); !errors.As(err, &api) || api.Code != "PR_ALREADY_WATCHED" {
			t.Fatalf("duplicate watch: %v", err)
		}
		h := f.healthLoop(domain.OrchestratorModeV2)
		f.settle(h)
		f.setPaused(paused)
		f.tick(h)
		if ok, err := f.store.MatchPRWatch(f.ctx, watch.ID, "The user's review was requested again.", watch.PRSeen, f.now); err != nil || !ok {
			t.Fatalf("match = %v, %v", ok, err)
		}
		f.now = f.now.Add(time.Minute)
		f.settle(h)
		if paused {
			if len(f.delivery.sent) != 0 {
				t.Fatalf("paused orchestrator was woken: %+v", f.delivery.sent)
			}
			f.setPaused(false)
		}
		for range 3 {
			f.now = f.now.Add(time.Minute)
			f.settle(h)
		}
		if len(f.delivery.sent) != 1 {
			t.Fatalf("paused %v: submissions = %+v, want one", paused, f.delivery.sent)
		}
		for _, want := range []string{watch.ID, "[acme/web#42](https://github.com/acme/web/pull/42)", "The user's review was requested again.", "review it again"} {
			if !strings.Contains(f.delivery.sent[0].message, want) {
				t.Errorf("paused %v: wake is missing %q:\n%s", paused, want, f.delivery.sent[0].message)
			}
		}
		if got := f.followUp(watch.ID); got.Status != domain.FollowUpFired {
			t.Errorf("paused %v: status = %s, want fired", paused, got.Status)
		}
	}
}

type watchedPRs struct{ pr ports.WatchedPR }

func (p *watchedPRs) FetchWatchedPRs(_ context.Context, refs []domain.PRWatchRef, _ func(ports.WatchAllowance) bool) (ports.WatchedPRs, error) {
	return ports.WatchedPRs{refs[0].Key(): p.pr}, nil
}

func (p *watchedPRs) FetchWatchedThreads(context.Context, []domain.PRWatchRef, string) (ports.WatchedPRThreads, ports.WatchAllowance, error) {
	return nil, ports.WatchAllowance{}, nil
}

func TestACIWatchSetAgainReportsOnlyANewResult(t *testing.T) {
	f := newFlow(t)
	f.editConfig(func(c *domain.ProjectConfig) {
		c.Identity = &domain.OrchestratorIdentity{Objective: "Review PRs", PRWatch: true}
	})
	github := &watchedPRs{pr: ports.WatchedPR{Read: ports.WatchedPRFound, HeadSHA: "one", CI: ports.WatchedCIFailed, CIRun: "1"}}
	watcher := prwatch.New(prwatch.Deps{Provider: github, Store: f.store, Now: func() time.Time { return f.now }})
	svc := f.followUps()
	svc.SetPRWatching(watcher.Baseline)
	h := f.healthLoop(domain.OrchestratorModeV2)
	f.settle(h)
	look := func(wantWakes int, when string) {
		t.Helper()
		f.now = f.now.Add(time.Hour)
		if err := watcher.Pass(f.ctx); err != nil {
			t.Fatal(err)
		}
		for range 3 {
			f.now = f.now.Add(time.Minute)
			f.settle(h)
		}
		if len(f.delivery.sent) != wantWakes {
			t.Fatalf("%s: %d wakes, want %d", when, len(f.delivery.sent), wantWakes)
		}
	}
	watch := func() {
		t.Helper()
		if _, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), PR: "acme/web#42", State: "ci_finished", Instruction: "check CI"}); err != nil {
			t.Fatal(err)
		}
	}
	watch()
	look(1, "first result")
	watch()
	look(1, "same result again")
	github.pr.CI, github.pr.CIRun = ports.WatchedCIPending, ""
	look(1, "a rerun that started")
	github.pr.CI = ports.WatchedCIFailed
	look(1, "a rerun with another check still running")
	github.pr.CIRun = "2"
	look(2, "a rerun that failed again")
	watch()
	look(2, "same failed rerun again")
	github.pr.CI, github.pr.CIRun = ports.WatchedCIPassed, ""
	look(3, "a rerun that passed")
	watch()
	look(3, "same pass again")
	github.pr.HeadSHA = "two"
	look(4, "a new commit that passed")
}

func TestPRWatchConcurrentAdmission(t *testing.T) {
	f := newFlow(t)
	f.editConfig(func(c *domain.ProjectConfig) {
		c.Identity = &domain.OrchestratorIdentity{PRWatch: true, PRWatchLimit: domain.MaxWatchedPRs}
	})
	svc := f.followUps()
	svc.SetPRWatching(func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error) { return "", nil })
	in := CreateFollowUpInput{SessionID: f.orchestratorID(), State: "closed", Instruction: "Check merge"}
	create := func(pr string) error { req := in; req.PR = pr; _, err := svc.Create(f.ctx, req); return err }
	race := func(a, b, code string) {
		t.Helper()
		results := make(chan error, 2)
		go func() { results <- create(a) }()
		go func() { results <- create(b) }()
		first, second := <-results, <-results
		if first == nil {
			first, second = second, first
		}
		var api *apierr.Error
		if second != nil || !errors.As(first, &api) || api.Code != code {
			t.Fatalf("expected one success and %s, got %v and %v", code, first, second)
		}
	}
	race("acme/web#1", "Acme/Web#1", "PR_ALREADY_WATCHED")
	for i := 2; i < domain.MaxWatchedPRs; i++ {
		if err := create(fmt.Sprintf("acme/web#%d", i)); err != nil {
			t.Fatal(err)
		}
	}
	race("acme/web#100", "acme/web#101", "TOO_MANY_PR_WATCHES")
}

func TestPRWatchOrchestratorLimit(t *testing.T) {
	f := newFlow(t)
	f.editConfig(func(c *domain.ProjectConfig) { c.Identity = &domain.OrchestratorIdentity{PRWatch: true} })
	svc := f.followUps()
	svc.SetPRWatching(func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error) { return "", nil })
	create := func(pr, state string) error {
		_, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), PR: pr, State: state, Instruction: "Check it"})
		return err
	}
	for i := 1; i < domain.DefaultPRWatchLimit; i++ {
		if err := create(fmt.Sprintf("acme/web#%d", i), "closed"); err != nil {
			t.Fatal(err)
		}
	}
	// Two asks race for the last slot: one gets it, the other is told the limit.
	results := make(chan error, 2)
	go func() { results <- create("acme/web#90", "closed") }()
	go func() { results <- create("acme/web#91", "closed") }()
	first, second := <-results, <-results
	if first == nil {
		first, second = second, first
	}
	var api *apierr.Error
	if second != nil || !errors.As(first, &api) || api.Code != "PR_WATCH_LIMIT_REACHED" {
		t.Fatalf("expected one success and PR_WATCH_LIMIT_REACHED, got %v and %v", first, second)
	}
	if !strings.Contains(api.Message, "up to 5 PRs") || !strings.Contains(api.Message, "--pr-watch-limit") {
		t.Fatalf("limit message = %q", api.Message)
	}
	// Another event on a PR it already watches is not a new PR.
	if err := create("acme/web#1", "new_commits"); err != nil {
		t.Fatalf("second event on a watched PR: %v", err)
	}
	f.editConfig(func(c *domain.ProjectConfig) { c.Identity.PRWatchLimit = 6 })
	if err := create("acme/web#92", "closed"); err != nil {
		t.Fatalf("after the user raised the limit: %v", err)
	}
	if err := create("acme/web#93", "closed"); !errors.As(err, &api) || api.Code != "PR_WATCH_LIMIT_REACHED" {
		t.Fatalf("over the raised limit: %v", err)
	}
}

func TestPRWatchLimitsCountWatchesThatFiredButAreNotDelivered(t *testing.T) {
	f := newFlow(t)
	f.editConfig(func(c *domain.ProjectConfig) {
		c.Identity = &domain.OrchestratorIdentity{Objective: "Review PRs", PRWatch: true, PRWatchLimit: 1}
	})
	svc := f.followUps()
	svc.SetPRWatching(func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error) { return "", nil })
	in := CreateFollowUpInput{SessionID: f.orchestratorID(), PR: "acme/web#1", State: "closed", Instruction: "Check merge"}
	watch, err := svc.Create(f.ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	// It matched while the orchestrator could not be woken, so it is due but still open.
	if ok, err := f.store.MatchPRWatch(f.ctx, watch.ID, "It was merged.", watch.PRSeen, f.now); err != nil || !ok {
		t.Fatalf("match = %v, %v", ok, err)
	}
	var api *apierr.Error
	if _, err := svc.Create(f.ctx, in); !errors.As(err, &api) || api.Code != "PR_ALREADY_WATCHED" {
		t.Fatalf("same watch again: %v", err)
	}
	other := in
	other.PR = "acme/web#2"
	if _, err := svc.Create(f.ctx, other); !errors.As(err, &api) || api.Code != "PR_WATCH_LIMIT_REACHED" {
		t.Fatalf("second PR over a limit of 1: %v", err)
	}
}

func TestTurningPRWatchOffStopsItsWatches(t *testing.T) {
	f := newFlow(t)
	identity := domain.OrchestratorIdentity{Objective: "Review PRs", PRWatch: true}
	f.editConfig(func(c *domain.ProjectConfig) { c.Identity = &identity })
	svc := f.followUps()
	svc.SetPRWatching(func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error) { return "", nil })
	watch, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), PR: "acme/web#1", State: "closed", Instruction: "Check merge"})
	if err != nil {
		t.Fatal(err)
	}
	open := func() int {
		t.Helper()
		watches, err := f.store.ListOpenPRWatches(f.ctx)
		if err != nil {
			t.Fatal(err)
		}
		return len(watches)
	}
	if open() != 1 {
		t.Fatal("the watch is not polled")
	}
	// A config written without the identity service still stops the polling.
	f.editConfig(func(c *domain.ProjectConfig) { c.Identity.PRWatch = false })
	if open() != 0 {
		t.Fatal("a watch is polled for an orchestrator without PR Watch")
	}
	f.editConfig(func(c *domain.ProjectConfig) { c.Identity.PRWatch = true })
	identity.PRWatch = false
	if _, err := f.store.SetProjectIdentity(f.ctx, "proj", identity, nil); err != nil {
		t.Fatal(err)
	}
	if got := f.followUp(watch.ID); got.Status != domain.FollowUpCanceled {
		t.Fatalf("watch = %s after PR Watch was turned off, want canceled", got.Status)
	}
}

func TestANewObjectiveOrArchivingEndsTheWatches(t *testing.T) {
	for _, how := range []string{"new objective", "archive"} {
		t.Run(how, func(t *testing.T) {
			f := newFlow(t)
			identity := domain.OrchestratorIdentity{Objective: "Review PRs", PRWatch: true}
			f.editConfig(func(c *domain.ProjectConfig) { c.Identity = &identity })
			svc := f.followUps()
			svc.SetPRWatching(func(context.Context, domain.PRWatchRef, domain.FollowUpEvent) (string, error) { return "", nil })
			watch, err := svc.Create(f.ctx, CreateFollowUpInput{SessionID: f.orchestratorID(), PR: "acme/web#1", State: "closed", Instruction: "Check merge"})
			if err != nil {
				t.Fatal(err)
			}
			if how == "archive" {
				if ok, err := f.store.ArchiveProject(f.ctx, "proj", f.now); err != nil || !ok {
					t.Fatalf("archive = %v, %v", ok, err)
				}
			} else {
				// One change that keeps PR Watch on but is for another objective.
				identity.Objective = "Cut cloud costs"
				if _, err := f.store.SetProjectIdentity(f.ctx, "proj", identity, nil); err != nil {
					t.Fatal(err)
				}
			}
			if got := f.followUp(watch.ID); got.Status != domain.FollowUpCanceled {
				t.Fatalf("watch = %s, want canceled", got.Status)
			}
		})
	}
}
