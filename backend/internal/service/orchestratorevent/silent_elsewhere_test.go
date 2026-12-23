package orchestratorevent

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// newWorkerForStudio links the project with Studio, whose orchestrator has a
// worker that moved here, where another orchestrator runs too.
func newWorkerForStudio(t *testing.T, mode domain.OrchestratorMode) (*remoteRig, domain.SessionID) {
	t.Helper()
	r := newRemoteRig(t)
	r.mode = mode
	r.h.AddAnyModeTickHook(NewSilentElsewhere(r.store, rigPlaces{r.places, r}, r.coordinator.Exclusive))
	r.reports = reportsvc.New(reportsvc.Deps{Store: r.store, Now: func() time.Time { return r.now }, OnCreated: New(Deps{Sink: r.filter.Handle, Mode: r.h.mode}).ReportCreated,
		Serialize: r.coordinator.Exclusive, LeftElsewhere: r.places.LeftElsewhere})
	worker := r.session(domain.KindWorker)
	if err := r.places.MovedHere(r.ctx, worker, &domain.SessionRef{Place: "h_studio", SessionID: "web-1"}); err != nil {
		t.Fatal(err)
	}
	r.sync(domain.SessionCard{ID: "web-1", Kind: domain.KindOrchestrator, Title: "Boss", Status: "idle", Place: "h_studio"})
	return r, worker
}

// pass runs the health loop every minute until d is over.
func (r *remoteRig) pass(d time.Duration) {
	r.t.Helper()
	for end := r.now.Add(d); r.now.Before(end); {
		r.now = r.now.Add(time.Minute)
		r.tick(r.h)
	}
}

func TestSilentStopIsNotedForAnOrchestratorElsewhere(t *testing.T) {
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV2, domain.OrchestratorModeV1} {
		t.Run(string(mode), func(t *testing.T) {
			r, worker := newWorkerForStudio(t, mode)
			r.editConfig(func(c *domain.ProjectConfig) { c.SilentWorkers = domain.SilentWorkersOff })
			r.tick(r.h)
			start := r.now
			r.turn(worker, start.Add(time.Second), start.Add(5*time.Minute))
			r.pass(14 * time.Minute)
			if got := r.silentReports(worker); len(got) != 0 {
				t.Fatalf("noted before 10 minutes: %+v", got)
			}
			r.pass(30 * time.Minute)
			got := r.silentReports(worker)
			if len(got) != 1 || got[0].Note != "Stopped mid-task without reporting; its turn ended 10m ago." {
				t.Fatalf("silent reports = %+v, want one", got)
			}
			r.turn(worker, r.now, r.now.Add(time.Minute))
			r.pass(30 * time.Minute)
			if got := r.silentReports(worker); len(got) != 1 {
				t.Fatalf("a turn with no new direction got its own note: %+v", got)
			}
			if _, err := r.store.RecordSessionLatestUserPrompt(r.ctx, worker, "go on", r.now); err != nil {
				t.Fatal(err)
			}
			r.turn(worker, r.now, r.now.Add(time.Minute))
			r.pass(30 * time.Minute)
			if got := r.silentReports(worker); len(got) != 2 {
				t.Fatalf("silent reports = %+v, want one more after new work", got)
			}
			for _, left := range append(r.silentReports(worker), r.report(worker, domain.ReportBlocked, "Need a key")) {
				if got := r.get(left.ID); got.DeliveryState != domain.ReportAbandoned || got.FilterDecision != "" {
					t.Errorf("the %s report is %s here, decision %q", got.State, got.DeliveryState, got.FilterDecision)
				}
			}
			r.afterGather()
			r.wantWakes(0, "the orchestrator here is not the worker's")
			if got := r.o.status(r.ctx, "proj"); !strings.Contains(got, `(reports to "Boss" on Studio, not to you)`) {
				t.Errorf("status = %s", got)
			}
			followUps := r.followUps()
			followUps.SetLinkedProjects(r.places)
			if _, err := followUps.Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), WorkerID: worker, State: "done", Instruction: "x"}); !hasCode(err, "FOLLOW_UP_WORKER_REPORTS_ELSEWHERE") {
				t.Errorf("a watch on it: %v", err)
			}
		})
	}
}

func TestStatusNamesWhoAWorkerStartedFromCloudReportsTo(t *testing.T) {
	r, _ := newWorkerForStudio(t, domain.OrchestratorModeV2)
	worker := r.session(domain.KindWorker)
	rec, _, _ := r.store.GetSession(r.ctx, worker)
	rec.DisplayName, rec.StartedByUser, rec.CloudOrigin = "For Cloud", true, &domain.CloudOrigin{SessionID: "lead"}
	other := rec
	other.DisplayName, other.CloudOrigin = "Mine", nil
	if _, err := r.store.CreateSession(r.ctx, rec); err != nil {
		t.Fatal(err)
	}
	if _, err := r.store.CreateSession(r.ctx, other); err != nil {
		t.Fatal(err)
	}
	r.sync(domain.SessionCard{ID: "lead", Kind: domain.KindOrchestrator, Title: "Cloud lead", Status: "idle", Place: domain.PlaceCloud})
	status := map[string]string{}
	for _, line := range strings.Split(r.o.status(r.ctx, "proj"), "\n") {
		if name, rest, ok := strings.Cut(strings.TrimPrefix(line, "- ["), "]"); ok {
			_, status[name], _ = strings.Cut(rest, ") ")
		}
	}
	if got, want := status["For Cloud"], `(reports to "Cloud lead" in Cloud, not to you): idle`; got != want {
		t.Errorf("status = %q, want %q", got, want)
	}
	if got, want := status["Mine"], "(started by the user): idle"; got != want {
		t.Errorf("status = %q, want %q", got, want)
	}
}

func TestSilentStopElsewhereSkipsExpectedQuiet(t *testing.T) {
	for name, tc := range map[string]struct {
		setup func(r *remoteRig, worker domain.SessionID)
		want  int
	}{
		"nothing special": {func(*remoteRig, domain.SessionID) {}, 1},
		"asks the person": {func(r *remoteRig, worker domain.SessionID) { r.setActivity(worker, domain.ActivityWaitingInput) }, 0},
		"at work":         {func(r *remoteRig, worker domain.SessionID) { r.setActivity(worker, domain.ActivityActive) }, 0},
		"ended": {func(r *remoteRig, worker domain.SessionID) {
			rec, _, _ := r.store.GetSession(r.ctx, worker)
			rec.IsTerminated = true
			if err := r.store.UpdateSession(r.ctx, rec); err != nil {
				r.t.Fatal(err)
			}
		}, 0},
		"a message is queued": {func(r *remoteRig, worker domain.SessionID) {
			conversation, err := r.store.CreateConversation(r.ctx, "conv", domain.ConversationScopeSession, "proj", worker, r.now)
			if err != nil {
				r.t.Fatal(err)
			}
			if _, err := r.store.AppendUserMessage(r.ctx, conversation.ID, worker, "gen", domain.ConversationMessage{ID: "m", Text: "next", ClientMessageID: "m", Origin: domain.MessageOriginHuman}, "t", r.now); err != nil {
				r.t.Fatal(err)
			}
		}, 0},
		"reported in that turn": {func(r *remoteRig, worker domain.SessionID) { r.report(worker, domain.ReportDone, "merged") }, 0},
		"waits longer than it said": {func(r *remoteRig, worker domain.SessionID) {
			r.now = r.now.Add(time.Second)
			if _, err := r.store.CreateReport(r.ctx, domain.ReportRecord{ID: "wait", SessionID: worker, ProjectID: "proj", State: domain.ReportWaiting, Note: "CI",
				CreatedAt: r.now, SettlementDeadline: r.now.Add(5 * time.Minute), DeliveryState: domain.ReportAbandoned, AvailableAt: r.now, RepeatCount: 1}); err != nil {
				r.t.Fatal(err)
			}
		}, 1},
		"stopped before the link": {func(r *remoteRig, _ domain.SessionID) { r.link.LinkedAt = r.now.Add(2 * time.Minute); r.relink() }, 0},
	} {
		t.Run(name, func(t *testing.T) {
			r, worker := newWorkerForStudio(t, domain.OrchestratorModeV1)
			r.tick(r.h)
			start := r.now
			r.turn(worker, start, start.Add(time.Minute))
			tc.setup(r, worker)
			r.pass(20 * time.Minute)
			if got := r.silentReports(worker); len(got) != tc.want {
				t.Fatalf("silent reports = %+v, want %d", got, tc.want)
			}
		})
	}
}

func TestASilentNoteWaitsUntilTheLastReportWasFetched(t *testing.T) {
	r, worker := newWorkerForStudio(t, domain.OrchestratorModeV2)
	r.tick(r.h)
	r.turn(worker, r.now, r.now.Add(time.Minute))
	r.now = r.now.Add(time.Minute)
	r.report(worker, domain.ReportDone, "merged")
	if _, err := r.store.RecordSessionLatestUserPrompt(r.ctx, worker, "go on", r.now); err != nil {
		t.Fatal(err)
	}
	r.unfetched = true
	r.turn(worker, r.now.Add(time.Second), r.now.Add(time.Minute))
	r.pass(30 * time.Minute)
	if got := r.silentReports(worker); len(got) != 0 {
		t.Fatalf("noted over a report that Studio never saw: %+v", got)
	}
	r.unfetched = false
	r.pass(time.Minute)
	if got := r.silentReports(worker); len(got) != 1 {
		t.Fatalf("silent reports = %+v, want one once Studio has the report", got)
	}
	r.unfetched = true
	r.now = r.now.Add(time.Minute)
	if _, err := r.store.RecordSessionLatestUserPrompt(r.ctx, worker, "go on", r.now); err != nil {
		t.Fatal(err)
	}
	r.turn(worker, r.now, r.now.Add(time.Minute))
	r.pass(30 * time.Minute)
	if got := r.silentReports(worker); len(got) != 2 {
		t.Fatalf("silent reports = %+v, want the later note without waiting for the first", got)
	}
}

func TestAnOrchestratorThatEndedElsewhereLeavesTheWorkerToThisOne(t *testing.T) {
	r, worker := newWorkerForStudio(t, domain.OrchestratorModeV2)
	r.sync(domain.SessionCard{ID: "web-1", Kind: domain.KindOrchestrator, Title: "Boss", Status: "terminated", Ended: true, Place: "h_studio"})
	r.report(worker, domain.ReportBlocked, "Need a key")
	r.afterGather()
	r.wantWakes(1, "nobody else hears of it")
}

func TestTheOrchestratorHereTakesOverAnOpenQuestion(t *testing.T) {
	unlink := func(r *remoteRig) {
		if err := r.store.DeleteProjectLink(r.ctx, "proj"); err != nil {
			r.t.Fatal(err)
		}
	}
	for name, tc := range map[string]struct {
		gone  func(*remoteRig)
		after func(*remoteRig, domain.SessionID)
		wakes int
	}{
		"unlinked here":         {gone: unlink, wakes: 1},
		"a result":              {gone: unlink, after: func(r *remoteRig, id domain.SessionID) { r.report(id, domain.ReportDone, "Need a key: merged") }, wakes: 1},
		"unlinked there":        {gone: func(r *remoteRig) { r.drop("h_studio", "web-1") }, wakes: 1},
		"nothing changed":       {gone: func(*remoteRig) {}},
		"answered since":        {gone: unlink, after: func(r *remoteRig, id domain.SessionID) { r.turn(id, r.now, r.now.Add(time.Second)) }},
		"a later report counts": {gone: unlink, after: func(r *remoteRig, id domain.SessionID) { r.report(id, domain.ReportCheckpoint, "found it") }},
		"ended": {gone: unlink, after: func(r *remoteRig, id domain.SessionID) {
			rec, _, _ := r.store.GetSession(r.ctx, id)
			rec.IsTerminated = true
			if err := r.store.UpdateSession(r.ctx, rec); err != nil {
				r.t.Fatal(err)
			}
		}},
	} {
		for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV2, domain.OrchestratorModeV1} {
			t.Run(name+" "+string(mode), func(t *testing.T) {
				r, worker := newWorkerForStudio(t, mode)
				router := New(Deps{Mode: r.h.mode, Sink: r.filter.Handle, V1Report: func(context.Context, domain.ReportRecord) { r.coordinator.Wake() }})
				r.h.AddAnyModeTickHook(NewTakeOver(r.store, r.places, r.coordinator.Exclusive, router.ReportCreated))
				r.report(worker, domain.ReportBlocked, "Need a key")
				r.now = r.now.Add(time.Second)
				if tc.after != nil {
					tc.after(r, worker)
				}
				r.tick(r.h)
				r.afterGather()
				r.wantWakes(0, "it reports to Studio")
				tc.gone(r)
				r.tick(r.h)
				r.afterGather()
				wake := r.wantWakes(tc.wakes, name)
				if tc.wakes > 0 && !strings.Contains(wake, "Need a key") {
					t.Errorf("wake:\n%s", wake)
				}
				r.pass(5 * time.Minute)
				r.wantWakes(tc.wakes, "once")
			})
		}
	}
}

func TestTheReportsOfSeveralWorkersAreTakenOverInOneWake(t *testing.T) {
	r, first := newWorkerForStudio(t, domain.OrchestratorModeV2)
	router := New(Deps{Mode: r.h.mode, Sink: r.filter.Handle})
	// The delivery loop runs as soon as it is not kept out.
	deliverAfter := func(ctx context.Context, fn func()) error {
		err := r.coordinator.Exclusive(ctx, fn)
		r.runDue()
		return err
	}
	r.h.AddAnyModeTickHook(NewTakeOver(r.store, r.places, deliverAfter, router.ReportCreated))
	workers := []domain.SessionID{first}
	for len(workers) < 4 {
		id := r.session(domain.KindWorker)
		if err := r.places.MovedHere(r.ctx, id, &domain.SessionRef{Place: "h_studio", SessionID: "web-1"}); err != nil {
			t.Fatal(err)
		}
		workers = append(workers, id)
	}
	r.report(workers[0], domain.ReportDone, "merged last week")
	r.report(workers[1], domain.ReportBlocked, "Need a key since last week")
	r.now = r.now.Add(7 * 24 * time.Hour)
	r.report(workers[2], domain.ReportDone, "merged today")
	question := r.report(workers[3], domain.ReportBlocked, "Need a region")
	r.now = r.now.Add(time.Hour)
	r.wantWakes(0, "they report to Studio")
	if err := r.store.DeleteProjectLink(r.ctx, "proj"); err != nil {
		t.Fatal(err)
	}
	r.tick(r.h)
	r.afterGather()
	wake := r.wantWakes(1, "all at once")
	for _, text := range []string{"Need a key since last week", "merged today", "Need a region"} {
		if !strings.Contains(wake, text) {
			t.Errorf("the wake lacks %q:\n%s", text, wake)
		}
	}
	if got := r.get(question.ID).FilterDecision; got != domain.ReportFilterWake {
		t.Errorf("a report taken over is not judged like a new one: %q", got)
	}
	if strings.Contains(wake, "merged last week") {
		t.Errorf("an old result is news again:\n%s", wake)
	}
	r.pass(5 * time.Minute)
	r.wantWakes(1, "once")
}

func TestAReportStaysWithItsOrchestratorWhileNoneRunsHere(t *testing.T) {
	r, worker := newWorkerForStudio(t, domain.OrchestratorModeV2)
	router := New(Deps{Mode: r.h.mode, Sink: r.filter.Handle})
	r.h.AddAnyModeTickHook(NewTakeOver(r.store, r.places, r.coordinator.Exclusive, router.ReportCreated))
	report := r.report(worker, domain.ReportBlocked, "Need a key")
	here, there := r.orchestratorID(), r.cards[domain.SessionRef{Place: "h_studio", SessionID: "web-1"}]
	runsHere := func(runs bool) {
		t.Helper()
		rec, _, _ := r.store.GetSession(r.ctx, here)
		rec.IsTerminated = !runs
		if err := r.store.UpdateSession(r.ctx, rec); err != nil {
			t.Fatal(err)
		}
	}
	want := func(state domain.ReportDeliveryState, when string) {
		t.Helper()
		r.tick(r.h)
		if got := r.get(report.ID).DeliveryState; got != state {
			t.Fatalf("%s the report is %s, want %s", when, got, state)
		}
	}
	runsHere(false)
	r.drop("h_studio", "web-1")
	want(domain.ReportAbandoned, "with no orchestrator anywhere")
	r.sync(there)
	runsHere(true)
	want(domain.ReportAbandoned, "with the one on Studio back first")
	r.drop("h_studio", "web-1")
	want(domain.ReportPending, "with only the one here")

	runsHere(false)
	report = r.report(worker, domain.ReportBlocked, "Need a region")
	want(domain.ReportAbandoned, "made while no orchestrator runs anywhere")
	runsHere(true)
	want(domain.ReportPending, "once the one here is the first to run again")
}

func TestSleepDoesNotMakeWorkersSilent(t *testing.T) {
	r, stopped := newWorkerForStudio(t, domain.OrchestratorModeV2)
	atWork := r.session(domain.KindWorker)
	if err := r.places.MovedHere(r.ctx, atWork, &domain.SessionRef{Place: "h_studio", SessionID: "web-1"}); err != nil {
		t.Fatal(err)
	}
	r.pass(15 * time.Minute)
	r.turn(stopped, r.now, r.now.Add(time.Minute))
	r.setActivity(atWork, domain.ActivityActive)
	if err := r.store.RecordWorkerTurnStarted(r.ctx, atWork, r.now); err != nil {
		t.Fatal(err)
	}
	r.pass(2 * time.Minute)

	r.now = r.now.Add(8 * time.Hour)
	r.tick(r.h)
	r.setActivity(atWork, domain.ActivityIdle)
	if err := r.store.RecordWorkerTurnEnded(r.ctx, atWork, r.now); err != nil {
		t.Fatal(err)
	}
	r.pass(9 * time.Minute)
	if got := append(r.silentReports(stopped), r.silentReports(atWork)...); len(got) != 0 {
		t.Fatalf("called silent as the computer woke up: %+v", got)
	}
	r.pass(2 * time.Minute)
	if a, b := len(r.silentReports(stopped)), len(r.silentReports(atWork)); a != 1 || b != 1 {
		t.Fatalf("silent reports = %d and %d after 10 minutes awake", a, b)
	}
}

func TestSilentNoteFromElsewhereFollowsTheSettingHere(t *testing.T) {
	for name, tc := range map[string]struct {
		mode    domain.OrchestratorMode
		setting domain.SilentWorkersMode
		wakes   int
		shown   bool
	}{
		"wake": {domain.OrchestratorModeV2, domain.SilentWorkersWake, 1, true},
		"log":  {domain.OrchestratorModeV2, "", 0, true},
		"off":  {domain.OrchestratorModeV2, domain.SilentWorkersOff, 0, false},
		"V1":   {domain.OrchestratorModeV1, domain.SilentWorkersWake, 0, false},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRemoteRig(t)
			r.mode = tc.mode
			r.editConfig(func(c *domain.ProjectConfig) { c.SilentWorkers = tc.setting })
			quiet, asker := r.worker("h_studio", "web-3"), r.worker(domain.PlaceCloud, "s1")
			quiet.Status = "idle"
			r.sync(quiet, asker)
			quiet = r.reported(quiet, domain.ReportSilent, "Stopped mid-task without reporting.")
			r.sync(quiet)
			r.wantWakes(tc.wakes, "a silent stop")
			r.sync(r.reported(asker, domain.ReportNeedsInput, "Which key?"))
			wake := r.wantWakes(tc.wakes+1, "a question")
			if got := strings.Contains(strings.Join(r.sent(), "\n"), "> Stopped mid-task without reporting."); got != tc.shown {
				t.Errorf("shown = %v, want %v:\n%s", got, tc.shown, wake)
			}
		})
	}
}

func TestSilentNoteFromElsewhereThatIsOutOfDate(t *testing.T) {
	r := newRemoteRig(t)
	r.editConfig(func(c *domain.ProjectConfig) { c.SilentWorkers = domain.SilentWorkersWake })
	old, quiet := r.worker("h_studio", "web-3"), r.worker("h_studio", "web-4")
	old.Status, quiet.Status = "idle", "idle"
	old = r.reported(old, domain.ReportSilent, "from before the link")
	r.sync(old, quiet)
	r.wantWakes(0, "the first list")

	late := r.reported(quiet, domain.ReportSilent, "late")
	r.sync(r.reported(quiet, domain.ReportBlocked, "Need a key"))
	r.wantWakes(1, "a report")
	r.sync(late)
	r.wantWakes(1, "a silent note older than the report before it")

	quiet = r.reported(quiet, domain.ReportSilent, "again")
	for _, status := range []string{"working", "idle"} {
		quiet.Status = status
		r.sync(quiet)
		r.wantWakes(1, "a note from before it went on: "+status)
	}
	quiet = r.reported(quiet, domain.ReportSilent, "and again")
	quiet.Status = "needs_input"
	r.sync(quiet)
	r.wantWakes(1, "asks the person")
	quiet.Status = "idle"
	quiet.LastReport = nil
	r.now = r.now.Add(30 * time.Minute)
	r.sync(quiet)
	r.wantWakes(1, "a quiet computer never counts as a silent worker")
}
