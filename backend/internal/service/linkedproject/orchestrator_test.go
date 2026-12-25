package linkedproject

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func ref(place, id string) domain.SessionRef { return domain.SessionRef{Place: place, SessionID: id} }

func orchestrator(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator }

// moveToCloud completes the move of an orchestrator, which is then archived.
func (c *computer) moveToCloud(rec domain.SessionRecord, as string) {
	c.t.Helper()
	ctx, now := context.Background(), c.d.Now()
	c.update(rec, func(rec *domain.SessionRecord) { rec.Activity.State = domain.ActivityExited })
	if ok, err := c.store.SetSessionMoveStarted(ctx, rec.ID, "m-"+as, now); err != nil || !ok {
		c.t.Fatal(ok, err)
	}
	if ok, err := c.store.MarkOrchestratorMoved(ctx, rec.ID, domain.SessionMove{MoveID: "m-" + as, OrgID: "org", SessionID: as, At: now}, now); err != nil || !ok {
		c.t.Fatal(ok, err)
	}
	moved, _, err := c.store.GetSession(ctx, rec.ID)
	if err != nil {
		c.t.Fatal(err)
	}
	c.update(moved, func(rec *domain.SessionRecord) { rec.IsTerminated = true })
}

// news lists the reports that the orchestrator here still has to hear.
func (c *computer) news(project string) []string {
	c.t.Helper()
	sessions, err := c.RemoteSessions(context.Background(), domain.ProjectID(project))
	if err != nil {
		c.t.Fatal(err)
	}
	out := []string{}
	for _, sess := range sessions {
		if sess.ReportsHere && sess.NewReport() != nil {
			out = append(out, sess.LastReport.ID)
		}
	}
	return out
}

func (c *computer) sent(project, id string) domain.SessionCard {
	c.t.Helper()
	for _, card := range c.cloud.projects[project].computer[c.cloud.host].cards {
		if card.ID == id {
			return card
		}
	}
	c.t.Fatalf("AO Cloud has no card of %s", id)
	return domain.SessionCard{}
}

func workerCard(id, report string, parent *domain.SessionRef) domain.SessionCard {
	return domain.SessionCard{ID: id, Kind: domain.KindWorker, Place: domain.PlaceCloud, Parent: parent,
		LastReport: &domain.SessionCardReport{ID: report, State: string(domain.ReportDone), Text: "Done."}}
}

func TestAWorkerStartedInAnotherPlaceReportsHere(t *testing.T) {
	ctx := context.Background()
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	a.session("web", orchestrator)
	for range 2 {
		if err := a.StartedElsewhere(ctx, "web", ref("cloud", "c1")); err != nil {
			t.Fatal(err)
		}
	}
	c.link("P", "h_a", "web")
	c.projects["P"].cards = []domain.SessionCard{workerCard("c1", "r1", nil), workerCard("c2", "r2", nil)}
	a.mustSync()
	requireEqual(t, "on the link's first list", a.news("web"), []string{"r1"})

	a.Service = New(a.d)
	requireEqual(t, "after a restart", a.news("web"), []string{"r1"})
	sessions, err := a.RemoteSessions(ctx, "web")
	if err != nil {
		t.Fatal(err)
	}
	for _, sess := range sessions {
		if sess.ID == "c1" {
			if err := a.ReportHandled(ctx, "web", sess); err != nil {
				t.Fatal(err)
			}
		}
	}
	a.mustSync()
	requireEqual(t, "once it is heard", a.news("web"), []string{})

	c.projects["P"].cards[0] = workerCard("c1", "r3", &domain.SessionRef{Place: "cloud", SessionID: "boss"})
	a.mustSync()
	requireEqual(t, "once another session has it", a.news("web"), []string{})

	c.projects["P"].cards[0] = workerCard("c1", "r4", nil)
	c.projects["P"].cards[0].LastReport.Text = ""
	a.mustSync()
	requireEqual(t, "a report that was read in Cloud", a.news("web"), []string{})
	c.projects["P"].cards[0] = workerCard("c1", "r5", nil)
	a.mustSync()
	requireEqual(t, "and the next one", a.news("web"), []string{"r5"})
}

func TestStartedElsewhereRefusesWhatCannotBeAWorker(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	for code, call := range map[string]error{
		"INVALID_WORKER":    a.StartedElsewhere(context.Background(), "web", ref("h_a", "web-2")),
		"PROJECT_NOT_FOUND": a.StartedElsewhere(context.Background(), "gone", ref("cloud", "c1")),
	} {
		var refusal *apierr.Error
		if !errors.As(call, &refusal) || refusal.Code != code {
			t.Errorf("err = %v, want %s", call, code)
		}
	}
}

func TestTheWorkersOfAnOrchestratorThatMovedReportToItThere(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	boss := a.session("web", orchestrator)
	child := func(rec *domain.SessionRecord) { rec.ParentSessionID = boss.ID }
	heard, unheard, users := a.session("web", child), a.session("web", child), a.session("web", func(rec *domain.SessionRecord) { rec.StartedByUser = true })
	arrived := a.session("web", nil)
	routine := a.session("web", func(rec *domain.SessionRecord) {
		rec.ParentSessionID, rec.RequestedOutput = boss.ID, domain.RequestedOutputRoutine
	})
	report := func(id string, by domain.SessionRecord) {
		t.Helper()
		at.at = at.at.Add(time.Second)
		if _, err := a.store.CreateReport(ctx, domain.ReportRecord{ID: id, SessionID: by.ID, ProjectID: "web", State: domain.ReportBlocked, Note: id,
			CreatedAt: at.at, AvailableAt: at.at, RepeatCount: 1, DeliveryState: domain.ReportPending}); err != nil {
			t.Fatal(err)
		}
	}
	report("old", heard)
	if _, ok, err := a.store.ClaimReport(ctx, "old", "turn", at.at); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if _, ok, err := a.store.AcknowledgeReport(ctx, "old", "turn", at.at); err != nil || !ok {
		t.Fatal(ok, err)
	}
	report("new", unheard)
	a.mustSync()
	requireEqual(t, "the report while its orchestrator is here", a.sent("P", string(unheard.ID)).LastReport.ID, "new")

	at.at = at.at.Add(time.Minute)
	a.moveToCloud(boss, "c-boss")
	at.at = at.at.Add(time.Minute)
	a.mustSync()
	there := ref("cloud", "c-boss")
	for _, rec := range []domain.SessionRecord{heard, unheard, arrived, routine} {
		if parent := a.sent("P", string(rec.ID)).Parent; parent == nil || *parent != there {
			t.Errorf("%s reports to %+v, want %+v", rec.ID, parent, there)
		}
	}
	if parent := a.sent("P", string(users.ID)).Parent; parent != nil {
		t.Errorf("the user's own session reports to %+v", parent)
	}
	requireEqual(t, "what it heard here", a.sent("P", string(heard.ID)).LastReport.ID, "old")
	requireEqual(t, "what it had not heard", a.sent("P", string(unheard.ID)).LastReport.ID, "new-unheard")
	if fetched, err := a.ReportFetched(ctx, unheard, "new", domain.PlaceCloud); err != nil || !fetched {
		t.Errorf("fetched = %v, %v", fetched, err)
	}

	report("next", unheard)
	a.mustSync()
	requireEqual(t, "its next report", a.sent("P", string(unheard.ID)).LastReport.ID, "next")
}

// AO Cloud takes a link's first list as old news, so a report that nobody heard
// waits for the second one.
func TestAFirstListLeavesOutWhatTheMovedOrchestratorHadNotHeard(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	boss := a.session("web", orchestrator)
	worker := a.session("web", func(rec *domain.SessionRecord) { rec.ParentSessionID = boss.ID })
	if _, err := a.store.CreateReport(ctx, domain.ReportRecord{ID: "r1", SessionID: worker.ID, ProjectID: "web", State: domain.ReportBlocked, Note: "Need a key.",
		CreatedAt: at.at, AvailableAt: at.at, RepeatCount: 1, DeliveryState: domain.ReportPending}); err != nil {
		t.Fatal(err)
	}
	at.at = at.at.Add(time.Minute)
	a.moveToCloud(boss, "c-boss")
	c.link("P", "h_a", "web")
	for range 3 {
		at.at = at.at.Add(time.Minute)
		a.mustSync()
	}
	sent := []string{}
	for _, request := range a.cloud.requests {
		for _, project := range request.Projects {
			if project.Sessions == nil {
				continue
			}
			for _, card := range *project.Sessions {
				if card.ID == string(worker.ID) && card.LastReport == nil {
					sent = append(sent, "none")
				} else if card.ID == string(worker.ID) {
					sent = append(sent, card.LastReport.ID)
				}
			}
		}
	}
	requireEqual(t, "the reports in the lists", sent, []string{"none", "r1-unheard"})
}

func TestWhereAnOrchestratorThatMovedRunsNow(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	boss := a.session("web", orchestrator)
	worker := a.session("web", func(rec *domain.SessionRecord) { rec.ParentSessionID = boss.ID })
	a.moveToCloud(boss, "c-boss")
	moved, _, err := a.store.GetSession(ctx, boss.ID)
	if err != nil || moved.MovedTo == nil {
		t.Fatal(moved.MovedTo, err)
	}
	now := func(when string, want *domain.SessionRef) {
		t.Helper()
		got, err := a.OrchestratorNow(ctx, "web", *moved.MovedTo)
		if err != nil {
			t.Fatal(err)
		}
		if (got == nil) != (want == nil) || (got != nil && *got != *want) {
			t.Errorf("%s: %+v, want %+v", when, got, want)
		}
	}
	// Its workers here still know it by the id it had here.
	messaged := func(when string, want *domain.SessionRef) {
		t.Helper()
		got, err := a.resolve(ctx, string(boss.ID), "")
		if err != nil {
			t.Fatal(err)
		}
		if (got == nil) != (want == nil) || (got != nil && (got.card.Place != want.Place || got.card.ID != want.SessionID)) {
			t.Errorf("a message %s: %+v, want %+v", when, got, want)
		}
	}
	runsElsewhere := func(when string, want bool) {
		t.Helper()
		if got, err := a.RunsElsewhere(ctx, "web"); err != nil || got != want {
			t.Errorf("%s: another place runs it = %v %v, want %v", when, got, err, want)
		}
	}
	there := &domain.SessionRef{Place: "cloud", SessionID: "c-boss"}
	now("without a link", there)
	c.link("P", "h_a", "web")
	at.at = at.at.Add(time.Minute)
	cardOf := func(place, id string, ended bool) domain.SessionCard {
		return domain.SessionCard{ID: id, Kind: domain.KindOrchestrator, Place: place, Ended: ended}
	}
	c.projects["P"].cards = []domain.SessionCard{cardOf("cloud", "c-boss", false)}
	a.mustSync()
	now("while it runs there", there)
	runsElsewhere("while it runs there", true)
	messaged("while it runs there", there)
	at.at = at.at.Add(time.Minute)
	c.link("P", "h_b", "site")
	c.projects["P"].cards = []domain.SessionCard{cardOf("cloud", "c-boss", true)}
	c.projects["P"].computer["h_b"].cards = []domain.SessionCard{cardOf("h_b", "site-1", false)}
	a.mustSync()
	now("once it moved on", &domain.SessionRef{Place: "h_b", SessionID: "site-1"})
	runsElsewhere("once it moved on", true)
	messaged("once it moved on", &domain.SessionRef{Place: "h_b", SessionID: "site-1"})
	c.projects["P"].computer["h_b"].cards = nil
	at.at = at.at.Add(time.Minute)
	a.mustSync()
	now("once it ended", nil)
	runsElsewhere("once it ended", false)
	messaged("once it ended", nil)

	next := a.session("web", orchestrator)
	refusal := (*apierr.Error)(nil)
	if err := a.Suggest(ctx, string(boss.ID), apierr.Conflict("SESSION_TERMINATED", "Session is terminated", nil)); !errors.As(err, &refusal) || !strings.Contains(refusal.Message, "as session "+string(next.ID)+" now") {
		t.Errorf("a message to it once one runs here: %v", err)
	}
	at.at = at.at.Add(time.Minute)
	a.mustSync()
	if parent := a.sent("P", string(worker.ID)).Parent; parent == nil || *parent != ref("h_a", string(next.ID)) {
		t.Errorf("with a new orchestrator here its worker reports to %+v", parent)
	}
}

func TestProjectsRunElsewhereOnlyWhereAOCloudOffersIt(t *testing.T) {
	ctx := context.Background()
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	offered := func(when string, want bool) {
		t.Helper()
		if got := a.Offered(ctx); got != want {
			t.Errorf("%s: offered = %v, want %v", when, got, want)
		}
		if got := a.NewWorkers(ctx, "web", ""); (got != "") != want {
			t.Errorf("%s: new workers run %q", when, got)
		}
	}
	offered("before anything is known", false)
	a.cloud.connected = true
	offered("connected by the app", true)
	a.cloud.connected = false
	a.mustSync()
	offered("after a sync", true)
	a.cloud.err = errors.New("offline")
	_, _, _ = a.sync(ctx, false)
	offered("while offline", true)
	a.cloud.err = ErrUnsupported
	_, _, _ = a.sync(ctx, false)
	offered("where the feature is off", false)
	a.cloud.connected = true
	offered("where the feature was turned off", false)
	a.cloud.err = nil
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	a.mustSync()
	a.Service, a.cloud.connected = New(a.d), false
	offered("with a link, after a restart", true)
	for runOn, want := range map[string]string{"computer": "on this computer", "h_a": "on this computer", "cloud": "in Cloud", "h_b": "on h_b name", "h_gone": "on h_gone"} {
		requireEqual(t, "new workers with "+runOn, a.NewWorkers(ctx, "web", runOn), want)
	}
	a.cloud.off = true
	offered("signed out", false)
	app := true
	a.d.AppStartsWorkers = func() bool { return app }
	offered("with the app signed in, before this computer is connected", true)
	app = false
	offered("after the app closed", false)
}

func TestAWorkerSeesThatItsOrchestratorInAnotherPlaceWrites(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	worker := string(a.session("web", nil).ID)
	c.link("P", "h_a", "web")
	c.projects["P"].cards = []domain.SessionCard{
		{ID: "c-boss", Kind: domain.KindOrchestrator, Place: domain.PlaceCloud},
		{ID: "c-worker", Kind: domain.KindWorker, Place: domain.PlaceCloud},
	}
	a.mustSync()
	c.projects["P"].computer["h_a"].inbox = []Message{
		{ID: "m1", To: worker, From: MessageSender{Place: domain.PlaceCloud, SessionID: "c-boss", Title: "Checkout"}, Text: "go on"},
		{ID: "m2", To: worker, From: MessageSender{Place: domain.PlaceCloud, SessionID: "c-worker"}, Text: "hi"},
		{ID: "m3", To: worker, From: MessageSender{Place: domain.PlaceCloud}, Text: "from a person"},
	}
	a.mustSync()
	requireEqual(t, "delivered", a.delivered, []string{
		worker + `: [from orchestrator c-boss on Cloud, "Checkout"] go on`,
		worker + ": [from c-worker on Cloud] hi",
		worker + ": [from Cloud] from a person",
	})
	requireEqual(t, "senders", a.senders, []string{"Checkout", "Cloud", "Cloud"})
}
