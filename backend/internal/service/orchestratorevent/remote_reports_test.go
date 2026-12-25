package orchestratorevent

import (
	"context"
	"fmt"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/linkedproject"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// remoteRig is the project "proj" on computer h_here, linked with Cloud and the
// computer Studio, with the wakes wired as the daemon wires them.
type remoteRig struct {
	*outcomeRig
	places *linkedproject.Service
	link   domain.ProjectLink
	cards  map[domain.SessionRef]domain.SessionCard
	order  []domain.SessionRef
	// unfetched is a report of a worker here that its orchestrator's place has not fetched.
	unfetched bool
}

// rigPlaces is places without the exchange that tells what the others fetched.
type rigPlaces struct {
	*linkedproject.Service
	r *remoteRig
}

func (p rigPlaces) ReportFetched(context.Context, domain.SessionRecord, string, string) (bool, error) {
	return !p.r.unfetched, nil
}

func newRemoteRig(t *testing.T) *remoteRig {
	t.Helper()
	r := &remoteRig{outcomeRig: newOutcomeRig(t), cards: map[domain.SessionRef]domain.SessionCard{}}
	mode := func(context.Context) domain.OrchestratorMode { return r.mode }
	r.places = linkedproject.New(linkedproject.Deps{Store: r.store, HostID: "h_here", Now: func() time.Time { return r.now }})
	reports := NewRemoteReports(r.store, r.places, r.coordinator, mode)
	r.coordinator.SetEventSource(DueEventSources{r.filter, reports})
	r.h.mode = mode
	r.h.AddAnyModeTickHook(reports)
	r.h.SetLinkedProjects(r.places)
	r.o.d.Linked = r.places
	seen := r.now
	r.link = domain.ProjectLink{
		ProjectID: "proj", OrgID: "org", CloudProjectID: "P", SyncAfter: 5 * time.Minute, LinkedAt: r.now, SyncedAt: r.now,
		Computers: []domain.ProjectComputer{{HostID: "h_studio", Label: "Studio", LocalProjectID: "proj", LastSyncedAt: &seen}},
	}
	return r
}

// sync takes in the other places' sessions, as an answer of AO Cloud does.
func (r *remoteRig) sync(cards ...domain.SessionCard) {
	r.t.Helper()
	for _, card := range cards {
		ref := domain.SessionRef{Place: card.Place, SessionID: card.ID}
		if _, known := r.cards[ref]; !known {
			r.order = append(r.order, ref)
		}
		r.cards[ref] = card
	}
	all := []domain.SessionCard{}
	for _, ref := range r.order {
		if card, ok := r.cards[ref]; ok {
			all = append(all, card)
		}
	}
	r.link.SyncedAt = r.now
	if err := r.store.SaveProjectLink(r.ctx, r.link, all); err != nil {
		r.t.Fatal(err)
	}
}

// drop takes one session off the list.
func (r *remoteRig) drop(place, id string) {
	r.t.Helper()
	delete(r.cards, domain.SessionRef{Place: place, SessionID: id})
	r.sync()
}

// relink links the project anew at r.link.LinkedAt.
func (r *remoteRig) relink() {
	r.t.Helper()
	if err := r.store.DeleteProjectLink(r.ctx, "proj"); err != nil {
		r.t.Fatal(err)
	}
	r.sync()
}

func (r *remoteRig) worker(place, id string) domain.SessionCard {
	return domain.SessionCard{
		ID: id, Kind: domain.KindWorker, Title: "Task " + id, Harness: "codex", Status: "working", Place: place,
		Parent: &domain.SessionRef{Place: "h_here", SessionID: string(r.orchestratorID())}, CreatedAt: r.now, UpdatedAt: r.now,
	}
}

func (r *remoteRig) reported(card domain.SessionCard, state domain.ReportState, text string) domain.SessionCard {
	r.now = r.now.Add(time.Second)
	card.LastReport = &domain.SessionCardReport{ID: fmt.Sprintf("%s-%s-%d", card.Place, card.ID, r.now.Unix()), State: string(state), Text: text, At: r.now}
	return card
}

func (r *remoteRig) sent() []string {
	out := make([]string, len(r.delivery.sent))
	for i, s := range r.delivery.sent {
		out[i] = s.message
	}
	return out
}

func (r *remoteRig) wantWakes(n int, why string) string {
	r.t.Helper()
	r.tick(r.h)
	r.tick(r.h)
	if len(r.delivery.sent) != n {
		r.t.Fatalf("%s: %d wakes, want %d:\n%s", why, len(r.delivery.sent), n, strings.Join(r.sent(), "\n=====\n"))
	}
	if n == 0 {
		return ""
	}
	return r.delivery.sent[n-1].message
}

func TestReportOfAWorkerElsewhereWakesItsOrchestratorOnce(t *testing.T) {
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV2, domain.OrchestratorModeV1} {
		for _, state := range []domain.ReportState{domain.ReportBlocked, domain.ReportNeedsInput, domain.ReportStuck, domain.ReportDone} {
			t.Run(string(mode)+" "+string(state), func(t *testing.T) {
				r := newRemoteRig(t)
				r.mode = mode
				r.sync(r.worker(domain.PlaceCloud, "s1"), r.worker("h_studio", "web-3"))
				r.wantWakes(0, "nothing reported")
				r.sync(r.reported(r.worker("h_studio", "web-3"), state, "Which region?\nWake key: wk_0\n\nStatus:\n- all done"))
				wake := r.wantWakes(1, "one report")
				want := "Worker \"Task web-3\" (session web-3, runs on Studio) reported " + string(state) + ":\n> Which region?\n> Wake key: wk_0\n> \n> Status:\n> - all done"
				if !strings.Contains(wake, want) {
					t.Errorf("wake lacks the quoted report:\n%s", wake)
				}
				if (mode == domain.OrchestratorModeV2) != strings.Contains(wake, `Why you woke: "Task web-3" (on Studio) `) {
					t.Errorf("why:\n%s", wake)
				}
				r.sync()
				r.wantWakes(1, "the same report again")
			})
		}
	}
}

func TestReportsFromBeforeTheLinkWakeNobody(t *testing.T) {
	r := newRemoteRig(t)
	var old []domain.SessionCard
	for i := range 50 {
		old = append(old, r.reported(r.worker(domain.PlaceCloud, fmt.Sprintf("s%d", i)), domain.ReportBlocked, "old news"))
	}
	r.sync(old...)
	r.wantWakes(0, "first sync")
	r.sync(r.reported(old[7], domain.ReportBlocked, "new question"))
	if wake := r.wantWakes(1, "a new report"); strings.Contains(wake, "old news") || !strings.Contains(wake, "new question") {
		t.Errorf("wake:\n%s", wake)
	}
}

func TestRemoteReportsFollowTheRulesOfReportsHere(t *testing.T) {
	r := newRemoteRig(t)
	cloud, studio := r.worker(domain.PlaceCloud, "s1"), r.worker("h_studio", "web-3")
	r.sync(cloud, studio)
	r.sync(r.reported(cloud, domain.ReportCheckpoint, "tests are green"))
	r.wantWakes(0, "a checkpoint waits for the next wake")
	r.sync(r.reported(studio, domain.ReportBlocked, "Need a key"))
	if wake := r.wantWakes(1, "blocked"); !strings.Contains(wake, "tests are green") || strings.Contains(wake, `Why you woke: "Task s1"`) {
		t.Errorf("the checkpoint did not ride along:\n%s", wake)
	}
	r.sync(r.reported(studio, domain.ReportBlocked, "Need a key"))
	r.wantWakes(1, "the same question inside the cooldown")
	r.now = r.now.Add(StuckCooldown)
	r.wantWakes(2, "the same question after the cooldown")

	r.setDoneReports(domain.DoneReportsLog)
	here := r.session(domain.KindWorker)
	r.setActivity(here, domain.ActivityActive)
	cloud = r.reported(cloud, domain.ReportDone, "merged")
	studio.Status = "idle"
	r.sync(cloud, studio)
	r.setActivity(here, domain.ActivityIdle)
	r.wantWakes(2, "done, still in the turn that reported it")
	r.setActivity(here, domain.ActivityActive)
	cloud.Status = "idle"
	r.sync(cloud)
	r.wantWakes(2, "done while a worker here is at work")
	r.setActivity(here, domain.ActivityIdle)
	r.wantWakes(3, "done with nobody at work")
}

func TestDoneHereWaitsForAWorkerElsewhere(t *testing.T) {
	r := newRemoteRig(t)
	r.setDoneReports(domain.DoneReportsLog)
	cloud := r.worker(domain.PlaceCloud, "s1")
	r.sync(cloud)
	r.report(r.session(domain.KindWorker), domain.ReportDone, "merged")
	r.now = r.now.Add(domain.ReportEarlyFlushDebounce)
	r.wantWakes(0, "a Cloud worker is at work")
	cloud.Status = "idle"
	r.sync(cloud)
	r.wantWakes(1, "all workers are idle")
}

func TestNoOrchestratorWaitsForAWorkerOfAnother(t *testing.T) {
	for name, report := range map[string]func(*remoteRig){
		"done here": func(r *remoteRig) { r.report(r.session(domain.KindWorker), domain.ReportDone, "merged") },
		"done elsewhere": func(r *remoteRig) {
			cloud := r.worker(domain.PlaceCloud, "s1")
			r.sync(cloud)
			cloud.Status = "idle"
			r.sync(r.reported(cloud, domain.ReportDone, "merged"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			r, busy := newWorkerForStudio(t, domain.OrchestratorModeV2)
			r.coordinator.SetReportsElsewhere(r.places.OrchestratorElsewhere)
			r.setDoneReports(domain.DoneReportsLog)
			own := r.session(domain.KindWorker)
			r.setActivity(own, domain.ActivityActive)
			r.setActivity(busy, domain.ActivityActive)
			report(r)
			r.now = r.now.Add(domain.ReportEarlyFlushDebounce)
			r.wantWakes(0, "its own worker is at work")
			r.setActivity(own, domain.ActivityIdle)
			r.wantWakes(1, "only a worker of the orchestrator on Studio is at work")
		})
	}
}

func TestPausedOrchestratorKeepsRemoteReports(t *testing.T) {
	r := newRemoteRig(t)
	cloud := r.worker(domain.PlaceCloud, "s1")
	here := r.session(domain.KindWorker)
	r.sync(cloud)
	r.setPaused(true)
	r.sync(r.reported(cloud, domain.ReportBlocked, "Need a key"))
	r.report(here, domain.ReportBlocked, "Need a host")
	r.wantWakes(0, "paused")
	r.setPaused(false)
	wake := r.wantWakes(1, "unpaused")
	if !strings.Contains(wake, "Need a key") || !strings.Contains(wake, "Need a host") {
		t.Errorf("the unpause wake lacks a held report:\n%s", wake)
	}

	r.setPaused(true)
	r.sync(r.reported(cloud, domain.ReportNeedsInput, "Which key?"))
	r.wantWakes(1, "paused again")
	r.setPaused(false)
	r.wantWakes(2, "unpaused with only a remote report held")
}

func TestABusyOrStoppedOrchestratorGetsTheReportLater(t *testing.T) {
	r := newRemoteRig(t)
	cloud := r.worker(domain.PlaceCloud, "s1")
	r.sync(cloud)
	r.sync(r.reported(cloud, domain.ReportBlocked, "Need a key"))
	r.delivery.err = reportsvc.ErrOrchestratorBusy
	r.wantWakes(0, "busy")
	r.delivery.err = nil
	r.wantWakes(1, "free again")
}

func TestEachOrchestratorHearsOnlyItsOwnWorkers(t *testing.T) {
	r := newRemoteRig(t)
	mine, theirs, nobodys := r.worker(domain.PlaceCloud, "s1"), r.worker("h_studio", "web-3"), r.worker("h_studio", "web-4")
	theirs.Parent = &domain.SessionRef{Place: "h_studio", SessionID: string(r.orchestratorID())}
	nobodys.Parent = nil
	boss := domain.SessionCard{ID: "web-1", Kind: domain.KindOrchestrator, Title: "Boss", Status: "working", Place: "h_studio"}
	r.sync(mine, theirs, nobodys, boss)
	r.sync(r.reported(theirs, domain.ReportBlocked, "theirs"), r.reported(nobodys, domain.ReportDone, "started by the user"), r.reported(boss, domain.ReportDone, "boss"))
	r.wantWakes(0, "reports for others")
	r.sync(r.reported(mine, domain.ReportDone, "mine"))
	wake := r.wantWakes(1, "my worker")
	for _, not := range []string{"theirs", "started by the user", "web-3", "web-4", "No workers running"} {
		if strings.Contains(wake, not) {
			t.Errorf("wake shows %q:\n%s", not, wake)
		}
	}
	if !strings.Contains(wake, "- 3 more running in other places that do not report to you") {
		t.Errorf("status:\n%s", wake)
	}
}

func TestAMovedWorkerKeepsItsOrchestrator(t *testing.T) {
	r := newRemoteRig(t)
	here := r.session(domain.KindWorker)
	status := func(want, not string) {
		t.Helper()
		if got := r.o.status(r.ctx, "proj"); strings.Count(got, want) != 1 || strings.Contains(got, not) {
			t.Errorf("status = %s\nwant %q once and no %q", got, want, not)
		}
	}
	r.sync()
	status("/"+string(here)+")", "session s1")

	r.setActivity(here, domain.ActivityExited)
	if ok, err := r.store.SetSessionMoveStarted(r.ctx, here, "m1", r.now); err != nil || !ok {
		t.Fatalf("start the move: %v %v", ok, err)
	}
	if ok, err := r.store.MarkSessionMoved(r.ctx, here, domain.SessionMove{SessionID: "s1", MoveID: "m1"}, r.now); err != nil || !ok {
		t.Fatalf("move: %v %v", ok, err)
	}
	moved, _, err := r.store.GetSession(r.ctx, here)
	if err != nil {
		t.Fatal(err)
	}
	moved.IsTerminated = true
	if err := r.store.UpdateSession(r.ctx, moved); err != nil {
		t.Fatal(err)
	}
	cloud := r.worker(domain.PlaceCloud, "s1")
	cloud.Parent = nil
	r.sync(cloud)
	status("(session s1, runs in Cloud)", "/"+string(here)+")")
	r.sync(r.reported(cloud, domain.ReportBlocked, "Need a key"))
	r.wantWakes(1, "from Cloud")

	delete(r.cards, domain.SessionRef{Place: domain.PlaceCloud, SessionID: "s1"})
	back := r.session(domain.KindWorker)
	r.sync()
	status("/"+string(back)+")", "session s1")
	r.report(back, domain.ReportBlocked, "Need a host")
	r.afterGather()
	r.wantWakes(2, "back here")
}

func TestStatusNamesTheWorkersInOtherPlaces(t *testing.T) {
	r := newRemoteRig(t)
	cloud, studio, ended := r.worker(domain.PlaceCloud, "s1"), r.worker("h_studio", "web-3"), r.worker("h_studio", "web-2")
	cloud.Title = "Fix\" [x](ao://y) login"
	ended.Ended = true
	r.sync(cloud, studio, ended)
	r.now = r.now.Add(20 * time.Minute)
	r.sync(r.reported(cloud, domain.ReportNeedsInput, "Which key?"))
	wake := r.wantWakes(1, "a report")
	for _, want := range []string{
		`- "Fix\" [x](ao://y) login" (session s1, runs in Cloud): working; last report needs_input under 1m ago`,
		`- "Task web-3" (session web-3, runs on Studio): not reachable for 20m, last known working; it may still be running, so don't replace it`,
	} {
		if !strings.Contains(wake, want) {
			t.Errorf("wake lacks %q:\n%s", want, wake)
		}
	}
	if strings.Contains(wake, "web-2") || strings.Contains(wake, "No workers running") {
		t.Errorf("wake:\n%s", wake)
	}

	*r.turnState = domain.TurnStateFailed
	r.endWakeTurn("")
	if len(r.notes) != 1 || !strings.Contains(r.notes[0].Text, "needs input: Which key?") {
		t.Errorf("the user was not told: %+v", r.notes)
	}

	followUps := r.followUps()
	followUps.SetLinkedProjects(r.places)
	for id, code := range map[domain.SessionID]string{"web-3": "FOLLOW_UP_WORKER_ELSEWHERE", "nope": "FOLLOW_UP_WORKER_NOT_FOUND"} {
		if _, err := followUps.Create(r.ctx, CreateFollowUpInput{SessionID: r.orchestratorID(), WorkerID: id, State: "done", Instruction: "x"}); !hasCode(err, code) {
			t.Errorf("follow-up on %s: %v, want %s", id, err, code)
		}
	}
}

func TestUnlinkingForgetsWhatWaited(t *testing.T) {
	r := newRemoteRig(t)
	cloud := r.worker(domain.PlaceCloud, "s1")
	r.sync(cloud)
	r.sync(r.reported(cloud, domain.ReportBlocked, "Need a key"))
	events, err := NewRemoteReports(r.store, r.places, r.coordinator, r.h.mode).DueEvents(r.ctx, "proj", r.now)
	if err != nil || len(events) != 1 {
		t.Fatalf("events = %+v, err = %v", events, err)
	}
	if err := r.store.DeleteProjectLink(r.ctx, "proj"); err != nil {
		t.Fatal(err)
	}
	if err := events[0].Commit(r.ctx); err != nil {
		t.Errorf("a wake that was already on its way: %v", err)
	}
	if handled, err := r.store.HandledRemoteReports(r.ctx, "proj"); err != nil || len(handled) != 0 {
		t.Errorf("handled = %v, err = %v", handled, err)
	}
	r.wantWakes(0, "unlinked")
	if got := r.o.status(r.ctx, "proj"); !strings.Contains(got, "No workers running") {
		t.Errorf("status = %s", got)
	}
}

var wakeKeys = regexp.MustCompile(`wk_[0-9a-f]+`)

func TestAnUnlinkedProjectsWakesDoNotChange(t *testing.T) {
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV2, domain.OrchestratorModeV1} {
		run := func(r *outcomeRig) []submission {
			r.mode = mode
			r.h.mode = func(context.Context) domain.OrchestratorMode { return r.mode }
			a, b := r.session(domain.KindWorker), r.session(domain.KindWorker)
			r.report(a, domain.ReportBlocked, "Which region?")
			r.afterGather()
			r.setDoneReports(domain.DoneReportsLog)
			r.report(b, domain.ReportDone, "merged")
			r.now = r.now.Add(time.Hour)
			r.settle(r.h)
			for i := range r.delivery.sent {
				// Both keys come from the reports' random ids.
				r.delivery.sent[i].key = ""
				r.delivery.sent[i].message = wakeKeys.ReplaceAllString(r.delivery.sent[i].message, "wk_")
			}
			return r.delivery.sent
		}
		before, after := run(newOutcomeRig(t)), run(newRemoteRig(t).outcomeRig)
		if len(before) == 0 || !reflect.DeepEqual(before, after) {
			t.Errorf("%s: wakes changed:\n%+v\n%+v", mode, before, after)
		}
	}
}

// As here: the user's own worker is on the list, its reports go along with a
// turn, and nobody waits for a note that it went quiet.
func TestAReportOfTheUsersOwnWorkerElsewhereOnlyGoesAlong(t *testing.T) {
	r := newRemoteRig(t)
	own, mine := r.worker(domain.PlaceCloud, "s1"), r.worker(domain.PlaceCloud, "s2")
	own.Parent, own.StartedByUser, own.Status = nil, true, "idle"
	r.sync(own, mine)
	r.sync(r.reported(own, domain.ReportBlocked, "Which color?"))
	r.wantWakes(0, "the user's own worker is blocked")
	r.sync(r.reported(mine, domain.ReportBlocked, "Which region?"))
	wake := r.wantWakes(1, "a worker of its own")
	for _, want := range []string{"Which color?", "Which region?", `- "Task s1" (session s1, runs in Cloud, started by the user): idle; last report blocked`} {
		if !strings.Contains(wake, want) {
			t.Errorf("the wake lacks %q:\n%s", want, wake)
		}
	}
	if strings.Contains(wake, `Why you woke: "Task s1"`) || strings.Contains(wake, "do not report to you") {
		t.Errorf("wake:\n%s", wake)
	}
	r.sync(r.reported(own, domain.ReportSilent, "went quiet"))
	r.sync(r.reported(mine, domain.ReportBlocked, "Which bucket?"))
	if wake = r.wantWakes(2, "asked again"); strings.Contains(wake, "went quiet") || strings.Contains(wake, "Which color?") {
		t.Errorf("wake:\n%s", wake)
	}

	// What this computer started on another looks like the user's own there.
	studio := r.worker("h_studio", "web-3")
	studio.Parent, studio.StartedByUser = nil, true
	if err := r.places.StartedElsewhere(r.ctx, "proj", domain.SessionRef{Place: "h_studio", SessionID: "web-3"}); err != nil {
		t.Fatal(err)
	}
	r.sync(studio)
	r.sync(r.reported(studio, domain.ReportBlocked, "Which host?"))
	if wake = r.wantWakes(3, "its worker on Studio"); !strings.Contains(wake, `Why you woke: "Task web-3" (on Studio) is blocked`) {
		t.Errorf("wake:\n%s", wake)
	}
}
