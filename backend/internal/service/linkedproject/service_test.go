package linkedproject

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

type clock struct{ at time.Time }

func (c *clock) now() time.Time { return c.at }

func newCloud(t *testing.T) (*cloud, *clock) {
	at := &clock{at: time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)}
	return &cloud{t: t, now: at.now, projects: map[string]*cloudProject{}}, at
}

func requireEqual[T any](t *testing.T, what string, got, want T) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\n got %v\nwant %v", what, got, want)
	}
}

func TestComputerWithoutALinkAsksOnceAndStops(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	a.session("web", nil)
	asked, after, err := a.sync(context.Background(), false)
	if err != nil || !asked || after != 0 {
		t.Fatalf("sync = %v, %v, %v", asked, after, err)
	}
	requireEqual(t, "requests", a.cloud.requests, []SyncInput{{Projects: []ProjectInput{}, Features: []string{"only-if-walled"}, Handled: a.cloud.requests[0].Handled}})
	a.ProjectChanged("web")
	if len(a.changed) != 0 {
		t.Fatal("a project without a link woke the sync")
	}
}

func TestLinkMadeElsewhereSharesSessionsBothWays(t *testing.T) {
	c, at := newCloud(t)
	a, b := c.computer("h_a", "web"), c.computer("h_b", "site")
	a.session("web", nil)
	b.session("site", nil)
	b.session("site", func(rec *domain.SessionRecord) { rec.IsTerminated = true })
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	a.mustSync()
	b.mustSync()
	a.mustSync()

	requireEqual(t, "seen on a", a.elsewhere("web"), []string{"site-1 on h_b name", "site-2 on h_b name"})
	requireEqual(t, "seen on b", b.elsewhere("site"), []string{"web-1 on h_a name"})

	asked, _, err := a.sync(context.Background(), true)
	if asked || err != nil {
		t.Fatalf("nothing changed, but the computer asked (%v, %v)", asked, err)
	}
	a.session("web", nil)
	a.mustSync()
	b.mustSync()
	requireEqual(t, "seen on b", len(b.elsewhere("site")), 2)

	at.at = at.at.Add(20 * time.Minute)
	a.mustSync()
	view, err := a.List(context.Background(), "web")
	if err != nil {
		t.Fatal(err)
	}
	if row := view[0].Sessions[0]; row.Reachable || row.SyncedAt == nil || !row.SyncedAt.Equal(at.at.Add(-20*time.Minute)) {
		t.Fatalf("a quiet computer's session = %+v", row)
	}
	if running, err := b.Running(context.Background(), ""); err != nil || running != 2 {
		t.Fatalf("running elsewhere = %d, %v", running, err)
	}
	if cloudPlace := view[0].Places[0]; !cloudPlace.Reachable {
		t.Fatalf("Cloud just answered: %+v", cloudPlace)
	}
	requireEqual(t, "sessions of a quiet computer", len(view[0].Sessions), 2)
}

func TestUnlinkedProjectsLoseTheirCards(t *testing.T) {
	for name, unlink := range map[string]func(*cloud, *computer){
		"unlinked in Cloud":   func(c *cloud, _ *computer) { delete(c.projects["P"].computer, "h_a") },
		"computer signed out": func(_ *cloud, a *computer) { a.cloud.account = "" },
		"project removed here": func(_ *cloud, a *computer) {
			if ok, err := a.store.ArchiveProject(context.Background(), "web", a.d.Now()); !ok || err != nil {
				t.Fatal(ok, err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			c, _ := newCloud(t)
			a := c.computer("h_a", "web", "docs")
			c.link("P", "h_a", "web")
			c.projects["P"].cards = []domain.SessionCard{{ID: "s1", Place: domain.PlaceCloud}}
			a.mustSync()
			requireEqual(t, "before", a.elsewhere("web"), []string{"s1 on Cloud"})
			unlink(c, a)
			a.mustSync()
			links, err := a.store.ProjectLinks(context.Background())
			if err != nil || len(links) != 0 {
				t.Fatalf("links left: %+v, %v", links, err)
			}
			if len(c.projects["P"].computer) != 0 && name == "project removed here" {
				t.Fatal("AO Cloud still links a project this computer does not have")
			}
		})
	}
}

func TestAProblemInAOCloudKeepsTheLink(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	c.projects["P"].cards = []domain.SessionCard{{ID: "s1", Place: domain.PlaceCloud}}
	a.mustSync()
	for name, fail := range map[string]func(){
		"refused": func() { a.cloud.err = apierr.Conflict("HOST_KEY_REQUIRED", "no host key", nil) },
		"broken":  func() { a.cloud.err = errors.New("control plane returned 500") },
		"off":     func() { a.cloud.err = ErrUnsupported },
	} {
		fail()
		if _, _, err := a.sync(context.Background(), false); err == nil {
			t.Errorf("%s: no error", name)
		}
		requireEqual(t, name+": sessions elsewhere", a.elsewhere("web"), []string{"s1 on Cloud"})
	}
	a.cloud.err = nil
	a.cloud.status = "busy"
	a.mustSync()
	requireEqual(t, "a status this app does not know: sessions elsewhere", a.elsewhere("web"), []string{"s1 on Cloud"})
	a.ProjectChanged("web")
	requireEqual(t, "changes still count", len(a.changed), 1)
	a.cloud.status = linkGone
	a.mustSync()
	requireEqual(t, "once the link is gone", a.elsewhere("web"), []string{})
}

func TestAComputerThatAOCloudRefusesForAnHourLosesItsLinks(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	c.projects["P"].cards = []domain.SessionCard{{ID: "s1", Place: domain.PlaceCloud}}
	a.mustSync()
	answer := func(after time.Duration, err error) {
		t.Helper()
		at.at, a.cloud.err = at.at.Add(after), err
		if _, _, got := a.sync(ctx, false); !errors.Is(got, err) {
			t.Fatalf("sync = %v, want %v", got, err)
		}
		requireEqual(t, "sessions elsewhere", a.elsewhere("web"), []string{"s1 on Cloud"})
	}
	other := errors.New("control plane returned 500")
	answer(0, ErrNotListed)
	answer(59*time.Minute, ErrNotListed)
	answer(time.Second, nil)
	answer(time.Second, ErrNotListed)
	answer(59*time.Minute, ErrNotListed)
	a.Service = New(a.d)
	answer(2*time.Minute, ErrNotListed)
	answer(30*time.Minute, other)
	answer(29*time.Minute, ErrNotListed)
	answer(2*time.Minute, other)
	a.cloud.err = ErrNotListed
	if asked, after, err := a.sync(ctx, false); err != nil || !asked || after != 0 {
		t.Fatalf("sync after an hour = %v, %v, %v, want it to stop asking", asked, after, err)
	}
	links, err := a.store.ProjectLinks(ctx)
	if err != nil || len(links) != 0 {
		t.Fatalf("links left: %+v, %v", links, err)
	}
}

func TestWithRemoteAccessOffAComputerAsksNothingAndKeepsItsLinks(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	c.projects["P"].cards = []domain.SessionCard{{ID: "s1", Place: domain.PlaceCloud}}
	a.mustSync()
	asked := len(a.cloud.requests)
	a.cloud.off = true
	a.session("web", nil)
	a.mustSync()
	if got := len(a.cloud.requests); got != asked {
		t.Errorf("%d requests with remote access off", got-asked)
	}
	requireEqual(t, "sessions elsewhere", a.elsewhere("web"), []string{"s1 on Cloud"})
	a.cloud.off = false
	a.mustSync()
	if got := len(a.cloud.requests); got == asked {
		t.Error("no request after remote access came back")
	}
}

func TestReportsAreLeftToTheParentElsewhereWhileNoOrchestratorRuns(t *testing.T) {
	ctx := context.Background()
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	a.mustSync()
	ordinary, moved := a.session("web", nil), a.session("web", nil)
	if err := a.MovedHere(ctx, moved.ID, &domain.SessionRef{Place: "h_b", SessionID: "site-1"}); err != nil {
		t.Fatal(err)
	}
	want := func(when string, want bool) {
		t.Helper()
		if got, err := a.LeftElsewhere(ctx, moved); err != nil || got != want {
			t.Errorf("%s: left elsewhere = %v, %v, want %v", when, got, err, want)
		}
		if got, err := a.LeftElsewhere(ctx, ordinary); err != nil || got {
			t.Errorf("%s: a worker of this place is left elsewhere: %v, %v", when, got, err)
		}
		a.mustSync()
		for _, card := range c.projects["P"].computer["h_a"].cards {
			if named := card.Parent != nil && card.Parent.Place == "h_b"; card.ID == string(moved.ID) && named != want {
				t.Errorf("%s: its card names %+v", when, card.Parent)
			}
		}
	}
	fromCloud := a.session("web", func(rec *domain.SessionRecord) { rec.CloudOrigin = &domain.CloudOrigin{SessionID: "s-lead"} })
	want("no orchestrator on either side", true)
	if got, err := a.LeftElsewhere(ctx, fromCloud); err != nil || !got {
		t.Errorf("no orchestrator anywhere: a Cloud orchestrator's worker is not left to it: %v, %v", got, err)
	}
	boss := a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	want("one here", false)
	if got, err := a.LeftElsewhere(ctx, fromCloud); err != nil || got {
		t.Errorf("only the one here runs: a Cloud orchestrator's worker is left elsewhere: %v, %v", got, err)
	}
	c.projects["P"].computer["h_b"].cards = []domain.SessionCard{{ID: "site-1", Kind: domain.KindOrchestrator, Place: "h_b"}}
	a.mustSync()
	want("one on each side", true)
	boss.IsTerminated = true
	if err := a.store.UpdateSession(ctx, boss); err != nil {
		t.Fatal(err)
	}
	want("one there", true)
	delete(c.projects["P"].computer, "h_a")
	a.mustSync()
	if got, err := a.LeftElsewhere(ctx, moved); err != nil || got {
		t.Errorf("unlinked: left elsewhere = %v, %v", got, err)
	}
}

func TestANudgeDuringASyncIsNotLost(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	a.d.Now = time.Now
	synced, release := make(chan struct{}), make(chan struct{})
	a.cloud.during = func() {
		synced <- struct{}{}
		<-release
	}
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan struct{})
	close(ready)
	done := a.Start(ctx, ready)
	next := func(what string) {
		t.Helper()
		select {
		case <-synced:
			release <- struct{}{}
		case <-time.After(10 * time.Second):
			t.Fatal(what)
		}
	}
	<-synced
	a.Nudge()
	a.Nudge()
	release <- struct{}{}
	next("the list was not sent")
	next("a nudge that came during a sync was lost")
	cancel()
	<-done
}

func TestLinkToAProjectThisComputerDoesNotHaveIsReported(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "wbe")
	a.mustSync()
	last := a.cloud.requests[len(a.cloud.requests)-1]
	requireEqual(t, "request", last.Projects, []ProjectInput{{LocalProjectID: "wbe", Missing: true}})
	requireEqual(t, "computers left", len(c.projects["P"].computer), 0)
}

func TestListsAreSentAgainUntilAOCloudHasThem(t *testing.T) {
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	a.session("web", nil)
	c.link("P", "h_a", "web")
	a.cloud.loseNext = true
	if _, _, err := a.sync(context.Background(), false); err == nil {
		t.Fatal("the answer was lost")
	}
	a.mustSync()
	stored := c.projects["P"].computer["h_a"]
	requireEqual(t, "cards", len(stored.cards), 1)

	// A clock that went back must not make the next list look old.
	at.at = at.at.Add(-48 * time.Hour)
	before := stored.revision
	a.session("web", nil)
	a.mustSync()
	if stored.revision <= before || len(stored.cards) != 2 {
		t.Fatalf("revision %d after %d, %d cards", stored.revision, before, len(stored.cards))
	}

	// AO Cloud lost the list, or holds one with a higher number.
	for _, revision := range []int64{0, stored.revision + 1000} {
		stored.revision, stored.cards = revision, nil
		a.mustSync()
		if len(stored.cards) != 2 || stored.revision <= revision {
			t.Fatalf("after revision %d: %d cards at %d", revision, len(stored.cards), stored.revision)
		}
	}

	c.link("P2", "h_a", "web")
	delete(c.projects, "P")
	a.mustSync()
	requireEqual(t, "cards of the new link", len(c.projects["P2"].computer["h_a"].cards), 2)
}

func TestLargeListsGoInSeveralRequests(t *testing.T) {
	c, at := newCloud(t)
	projects := make([]string, 25)
	for i := range projects {
		projects[i] = fmt.Sprintf("p%02d", i)
	}
	a := c.computer("h_a", projects...)
	for i, id := range projects {
		c.link("P"+id, "h_a", domain.ProjectID(id))
		if i > 2 {
			a.session(id, nil)
			continue
		}
		for range 60 {
			at.at = at.at.Add(time.Second)
			rec := a.session(id, func(rec *domain.SessionRecord) { rec.IsTerminated = true })
			if _, err := a.store.CreateReport(context.Background(), domain.ReportRecord{
				ID: "r" + string(rec.ID), SessionID: rec.ID, ProjectID: rec.ProjectID, State: domain.ReportDone,
				Note: strings.Repeat("ü", 999), CreatedAt: at.at, AvailableAt: at.at, SettlementDeadline: at.at, RepeatCount: 1, DeliveryState: domain.ReportPending,
			}); err != nil {
				t.Fatal(err)
			}
		}
		a.session(id, nil)
	}
	a.mustSync()
	a.mustSync()
	for _, size := range a.cloud.bytes {
		if size > 64<<10 {
			t.Errorf("a request of %d bytes", size)
		}
	}
	for i, id := range projects {
		cards := c.projects["P"+id].computer["h_a"].cards
		if len(cards) == 0 || cards[0].Ended {
			t.Fatalf("%s: AO Cloud has %d cards, and the live one must come first", id, len(cards))
		}
		if i <= 2 && (len(cards) < 15 || cards[1].ID != id+"-60") {
			t.Fatalf("%s: %d cards, then %s", id, len(cards), cards[1].ID)
		}
	}
	if asked, _, err := a.sync(context.Background(), true); asked || err != nil {
		t.Fatalf("a cut list is sent for ever: %v, %v", asked, err)
	}
}

func TestOldAOCloudIsAskedAgainOnANudgeAndEveryHourForALink(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	a.cloud.err = ErrUnsupported
	_, after, err := a.sync(context.Background(), false)
	if !errors.Is(err, ErrUnsupported) || after != 0 {
		t.Fatalf("without a link: next in %v, %v", after, err)
	}
	a.cloud.err = nil
	c.link("P", "h_a", "web")
	a.mustSync()
	a.cloud.err = ErrUnsupported
	_, after, err = a.sync(context.Background(), false)
	if !errors.Is(err, ErrUnsupported) || after != time.Hour {
		t.Fatalf("with a link: next in %v, %v", after, err)
	}
	linked := schedule{full: a.d.Now()}
	linked.done(a.d.Now(), true, after, err)
	if next := linked.next().Sub(a.d.Now()); next < time.Hour || next > 72*time.Minute+time.Second {
		t.Fatalf("with a link the next sync is in %v", next)
	}
	a.ProjectChanged("web")
	if len(a.changed) != 0 {
		t.Fatal("a change asked an AO Cloud that does not link projects")
	}
	plan := schedule{full: a.d.Now()}
	plan.done(a.d.Now(), true, 0, err)
	if !plan.next().IsZero() {
		t.Fatal("a next sync is planned")
	}
	plan.nudge(a.d.Now())
	if plan.next().IsZero() {
		t.Fatal("a nudge is ignored")
	}
}

func TestSchedule(t *testing.T) {
	now := time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)
	plan := schedule{full: now}
	within := func(what string, from, to time.Duration) {
		t.Helper()
		if got := plan.next().Sub(now); got < from || got > to {
			t.Fatalf("%s: next sync in %v, want %v to %v", what, got, from, to)
		}
	}
	plan.done(now, true, 300*time.Second, nil)
	within("timer", 300*time.Second, 360*time.Second)
	plan.change(now)
	within("a change right after a sync", 10*time.Second, 10*time.Second)
	if !plan.changesOnly(plan.next()) {
		t.Fatal("a change asks for everything")
	}
	plan.nudge(now)
	within("a nudge right after a sync", 2*time.Second, 2*time.Second)
	if plan.changesOnly(plan.next()) {
		t.Fatal("a nudge asks only for changes")
	}
	now = now.Add(time.Minute)
	plan.done(now, true, 300*time.Second, nil)
	plan.change(now)
	planned := plan.full
	plan.done(now.Add(10*time.Second), false, 0, nil)
	requireEqual(t, "plan after a change that showed nothing", plan.next(), planned)
	now = now.Add(11 * time.Second)
	plan.change(now)
	within("a change right after one that showed nothing", 9*time.Second, 9*time.Second)

	for i, want := range []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute} {
		plan.done(now, true, 0, context.DeadlineExceeded)
		within(fmt.Sprintf("failure %d", i+1), want, want*6/5+time.Second)
	}
	for range 100 {
		plan.done(now, true, 0, context.DeadlineExceeded)
	}
	within("many failures", 30*time.Minute, 36*time.Minute)
	plan.done(now, true, 0, nil)
	if !plan.next().IsZero() {
		t.Fatal("a computer without links has a timer")
	}
}

func TestMessageArrivesOnceAndIsAcknowledged(t *testing.T) {
	c, at := newCloud(t)
	a, b := c.computer("h_a", "web"), c.computer("h_b", "site")
	from := a.session("web", nil)
	b.session("site", nil)
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	a.mustSync()
	b.mustSync()
	a.mustSync()
	sent, err := a.Send(context.Background(), Outgoing{To: "site-1", Sender: from.ID, Text: "[from web-1] run the tests"})
	if err != nil {
		t.Fatal(err)
	}
	requireEqual(t, "sent", *sent, Sent{Place: "h_b", PlaceName: "h_b name", State: "waiting"})

	b.refuse = errors.Join(ErrNotYet, errors.New("the composer has a draft"))
	inbox := c.projects["P"].computer["h_b"]
	_, after, err := b.sync(context.Background(), false)
	if err != nil || after != messageRetry || len(inbox.inbox) != 1 {
		t.Fatalf("a message that could not be given yet: retry in %v, %v, %d left", after, err, len(inbox.inbox))
	}
	b.refuse = nil
	at.at = at.at.Add(messageRetry)
	message := inbox.inbox[0]
	b.mustSync()
	requireEqual(t, "delivered", b.delivered, []string{`site-1: [from web-1 on h_a name] run the tests`})
	requireEqual(t, "acknowledged", inbox.handled, []HandledMessage{{ID: message.ID, Result: domain.ProjectMessageDelivered}})

	// The acknowledgement was lost, or the daemon restarted: AO Cloud asks again.
	inbox.inbox, inbox.handled = []Message{message}, nil
	b.mustSync()
	requireEqual(t, "deliveries", len(b.delivered), 1)
	requireEqual(t, "acknowledged again", len(inbox.handled), 1)
}

func TestAFailedDeliveryIsRepeatedOnlyWhenNothingArrived(t *testing.T) {
	c, at := newCloud(t)
	b := c.computer("h_b", "site")
	b.session("site", nil)
	c.link("P", "h_b", "site")
	b.mustSync()
	inbox := c.projects["P"].computer["h_b"]
	for _, tc := range []struct {
		err    error
		reason string
	}{
		{errors.New("the terminal closed after the first chunk"), "may not have arrived"},
		{context.DeadlineExceeded, "may not have arrived"},
		{ErrSessionEnded, "Session site-1 ended."},
		{ErrAgentExited, "The agent of session site-1 is not running."},
	} {
		b.refuse = tc.err
		message := Message{ID: tc.err.Error(), To: "site-1", From: MessageSender{Place: "h_a"}, Text: "hi"}
		for range 2 {
			inbox.inbox, inbox.handled = []Message{message}, nil
			b.mustSync()
			if len(inbox.handled) != 1 || inbox.handled[0].Result != domain.ProjectMessageRefused || !strings.Contains(inbox.handled[0].Reason, tc.reason) {
				t.Errorf("%v: answered %+v, want refused with %q", tc.err, inbox.handled, tc.reason)
			}
			b.refuse, at.at = nil, at.at.Add(time.Hour)
		}
	}
	requireEqual(t, "delivered", b.delivered, nil)
}

func TestAMessageThatCannotArriveYetIsTriedLessAndLessOften(t *testing.T) {
	c, at := newCloud(t)
	b := c.computer("h_b", "site")
	b.session("site", nil)
	b.session("site", nil)
	c.link("P", "h_b", "site")
	b.mustSync()
	tries, busy := 0, true
	b.d.Deliver = func(_ context.Context, id domain.SessionID, _, text, _ string) error {
		if id == "site-1" {
			if tries++; busy {
				return ErrNotYet
			}
		}
		b.delivered = append(b.delivered, string(id)+text[strings.LastIndex(text, " "):])
		return nil
	}
	inbox := c.projects["P"].computer["h_b"]
	send := func(id, to string) {
		inbox.inbox = append(inbox.inbox, Message{ID: id, To: to, From: MessageSender{Place: "h_a"}, Text: id})
	}
	send("first", "site-1")
	send("second", "site-1")
	for i, want := range []time.Duration{1, 2, 4, 8, 15, 15} {
		send(fmt.Sprint("other", i), "site-2")
		_, after, err := b.sync(context.Background(), false)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, fmt.Sprintf("tries by sync %d", i+1), tries, i+1)
		requireEqual(t, "messages that still wait", len(inbox.inbox), 2)
		requireEqual(t, "messages to the other session", len(b.delivered), i+1)
		requireEqual(t, fmt.Sprintf("next sync after try %d", i+1), after, min(want*time.Minute, 5*time.Minute))
		at.at = at.at.Add(want*time.Minute - time.Second)
		b.mustSync()
		requireEqual(t, "tries before it is time", tries, i+1)
		at.at = at.at.Add(time.Second)
	}
	busy = false
	b.mustSync()
	requireEqual(t, "in the end", b.delivered[6:], []string{"site-1 first", "site-1 second"})
}

func TestNoMessageArrivesBeforeTheSessionsAreBack(t *testing.T) {
	c, _ := newCloud(t)
	b := c.computer("h_b", "site")
	b.session("site", nil)
	c.link("P", "h_b", "site")
	c.projects["P"].computer["h_b"].inbox = []Message{{ID: "m", To: "site-1", From: MessageSender{Place: "h_a"}, Text: "hi"}}
	delivered := make(chan struct{})
	b.d.Deliver = func(context.Context, domain.SessionID, string, string, string) error {
		close(delivered)
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stopped, stop := context.WithCancel(ctx)
	stop()
	<-b.Start(stopped, make(chan struct{}))
	ready := make(chan struct{})
	done := b.Start(ctx, ready)
	select {
	case <-delivered:
		t.Fatal("a message arrived while the sessions were being restored")
	case <-time.After(50 * time.Millisecond):
	}
	close(ready)
	select {
	case <-delivered:
	case <-time.After(10 * time.Second):
		t.Fatal("the message did not arrive")
	}
	cancel()
	<-done
}

func TestOnlyAnOrchestratorsMessageCountsAsNewWork(t *testing.T) {
	c, at := newCloud(t)
	a, b := c.computer("h_a", "web"), c.computer("h_b", "site")
	boss := a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	other, worker := a.session("web", nil), b.session("site", nil)
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	a.mustSync()
	b.mustSync()
	a.mustSync()
	for _, from := range []domain.SessionRecord{other, boss} {
		at.at = at.at.Add(time.Minute)
		if _, err := a.Send(context.Background(), Outgoing{To: string(worker.ID), Sender: from.ID, Text: "go on"}); err != nil {
			t.Fatal(err)
		}
		b.mustSync()
		got, _, err := b.store.GetSession(context.Background(), worker.ID)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, "new work from "+string(from.ID), got.Metadata.LatestInteractionAt.Equal(at.at), from.ID == boss.ID)
	}
	requireEqual(t, "messages", len(b.delivered), 2)
}

func TestMessageThatCannotArriveIsRefused(t *testing.T) {
	c, _ := newCloud(t)
	b := c.computer("h_b", "site", "private")
	b.session("site", nil)
	ended := b.session("site", func(rec *domain.SessionRecord) { rec.IsTerminated = true })
	hidden := b.session("site", func(rec *domain.SessionRecord) { rec.RequestedOutput = domain.RequestedOutputRoutine })
	other := b.session("private", nil)
	moved := b.session("site", nil)
	if err := b.store.RecordPendingTransfer(context.Background(), moved.ID, domain.SessionMovedTo{TransferID: "t", HostID: "h_c", ProjectID: "x"}, b.d.Now()); err != nil {
		t.Fatal(err)
	}
	if ok, err := b.store.FinishPendingTransfer(context.Background(), moved.ID, domain.SessionMovedTo{TransferID: "t", HostID: "h_c", ProjectID: "x", SessionID: "x-9"}, b.d.Now()); !ok || err != nil {
		t.Fatal(ok, err)
	}
	c.link("P", "h_b", "site")
	b.mustSync()
	inbox := c.projects["P"].computer["h_b"]
	want := map[string]string{
		"nobody": "no session", string(ended.ID): "ended", string(hidden.ID): "no session", string(other.ID): "no session", string(moved.ID): "x-9",
	}
	for id := range want {
		inbox.inbox = append(inbox.inbox, Message{ID: "to-" + id, To: id, From: MessageSender{Place: "h_a"}, Text: "hi"})
	}
	if _, _, _, err := b.store.TakeProjectMessage(context.Background(), "interrupted", b.d.Now()); err != nil {
		t.Fatal(err)
	}
	inbox.inbox = append(inbox.inbox, Message{ID: "interrupted", To: "site-1", From: MessageSender{Place: "h_a"}, Text: "hi"})
	b.mustSync()
	requireEqual(t, "delivered", b.delivered, nil)
	requireEqual(t, "answers", len(inbox.handled), 6)
	for _, h := range inbox.handled {
		reason := want[strings.TrimPrefix(h.ID, "to-")]
		if h.ID == "interrupted" {
			reason = "may not have arrived"
		}
		if h.Result != domain.ProjectMessageRefused || !strings.Contains(h.Reason, reason) {
			t.Errorf("%+v, want refused with %q", h, reason)
		}
	}
}

func TestMessageForAWalledSessionOnly(t *testing.T) {
	c, _ := newCloud(t)
	b := c.computer("h_b", "site")
	startedBy := func(session string, walled bool) string {
		return string(b.session("site", func(rec *domain.SessionRecord) {
			rec.CloudOrigin = &domain.CloudOrigin{SessionID: session, Walled: walled}
		}).ID)
	}
	walled, open, others, local := startedBy("c1", true), startedBy("c1", false), startedBy("c2", true), string(b.session("site", nil).ID)
	c.link("P", "h_b", "site")
	b.mustSync()
	requireEqual(t, "features", b.cloud.requests[0].Features, []string{"only-if-walled"})

	inbox := c.projects["P"].computer["h_b"]
	cloudAgent, otherComputer := MessageSender{Place: domain.PlaceCloud, SessionID: "c1"}, MessageSender{Place: "h_a", SessionID: "c1"}
	inbox.inbox = []Message{
		{ID: "walled", To: walled, From: cloudAgent, Text: "go", OnlyIfWalled: true},
		{ID: "open", To: open, From: cloudAgent, Text: "no", OnlyIfWalled: true},
		{ID: "another's", To: others, From: cloudAgent, Text: "no", OnlyIfWalled: true},
		{ID: "local", To: local, From: cloudAgent, Text: "no", OnlyIfWalled: true},
		{ID: "gone", To: "site-99", From: cloudAgent, Text: "no", OnlyIfWalled: true},
		{ID: "not from Cloud", To: walled, From: otherComputer, Text: "no", OnlyIfWalled: true},
		{ID: "plain", To: open, From: cloudAgent, Text: "go"},
	}
	b.mustSync()
	requireEqual(t, "delivered", b.delivered, []string{walled + ": [from c1 on Cloud] go", open + ": [from c1 on Cloud] go"})
	for _, h := range inbox.handled {
		want := domain.ProjectMessageRefused
		if h.ID == "walled" || h.ID == "plain" {
			want = domain.ProjectMessageDelivered
		}
		if h.Result != want || (want == domain.ProjectMessageRefused) != (h.Reason != "") {
			t.Errorf("%+v, want %s", h, want)
		}
	}
	requireEqual(t, "answers", len(inbox.handled), 7)
}

func TestSendFindsTheSessionOrAsksWhichOne(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web", "docs")
	a.session("web", nil)
	gone := a.session("web", func(rec *domain.SessionRecord) { rec.IsTerminated = true })
	unlinked := a.session("docs", nil)
	unlinkedGone := a.session("docs", func(rec *domain.SessionRecord) { rec.IsTerminated = true })
	movedAs := func(id domain.SessionID) domain.SessionRecord {
		rec := a.session("web", func(rec *domain.SessionRecord) { rec.IsTerminated = true })
		to := domain.SessionMovedTo{TransferID: string(rec.ID), HostID: "h_b", ProjectID: "web"}
		if err := a.store.RecordPendingTransfer(context.Background(), rec.ID, to, a.d.Now()); err != nil {
			t.Fatal(err)
		}
		to.SessionID = id
		if ok, err := a.store.FinishPendingTransfer(context.Background(), rec.ID, to, a.d.Now()); !ok || err != nil {
			t.Fatal(ok, err)
		}
		return rec
	}
	movedSameID, movedOtherID, movedOn := movedAs("web-3"), movedAs("web-40"), movedAs("web-41")
	requireEqual(t, "the moved session's id", movedSameID.ID, "web-3")
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "web")
	c.link("P", "h_c", "web")
	b, cc := c.projects["P"].computer["h_b"], c.projects["P"].computer["h_c"]
	b.Label, cc.Label = "Studio", "Pat's laptop"
	c.projects["P"].cards = []domain.SessionCard{{ID: "s1", Place: domain.PlaceCloud}, {ID: "s2", Place: domain.PlaceCloud, Ended: true}}
	b.cards = []domain.SessionCard{{ID: "web-1", Place: "h_b"}, {ID: string(gone.ID), Place: "h_b"}, {ID: "web-7", Place: "h_b"},
		{ID: string(unlinked.ID), Place: "h_b"}, {ID: string(unlinkedGone.ID), Place: "h_b", Ended: true},
		{ID: string(movedSameID.ID), Place: "h_b"}, {ID: string(movedOtherID.ID), Place: "h_b"}, {ID: "web-40", Place: "h_b"}, {ID: "web-41", Place: "h_b", Ended: true}}
	cc.cards = []domain.SessionCard{{ID: "web-7", Place: "h_c"}, {ID: "web-1", Place: "h_c", Ended: true}, {ID: string(movedSameID.ID), Place: "h_c"}}
	a.mustSync()

	for _, tc := range []struct{ id, place, want string }{
		{"web-1", "here", "here"},
		{"web-1", "h_a", "here"},
		{"web-9", "", "here"},
		{"web-1", "", "SESSION_IN_SEVERAL_PLACES: Session web-1 runs in more than one place. Say which one: --place here or --place Studio."},
		{"web-7", "", `SESSION_IN_SEVERAL_PLACES: Session web-7 runs in more than one place. Say which one: --place Studio or --place 'Pat'\''s laptop'.`},
		{string(gone.ID), "", "here"},
		{string(gone.ID), "studio", "h_b"},
		{string(unlinked.ID), "", "here"},
		{string(unlinked.ID), "Studio", "h_b"},
		{string(unlinkedGone.ID), "", "here"},
		{string(movedSameID.ID), "", "h_b"},
		{string(movedOtherID.ID), "", "h_b"},
		{string(movedOn.ID), "", "here"},
		{"web-1", "studio", "h_b"},
		{"web-1", "Pat's laptop", "h_c"},
		{"web-1", "h_c", "h_c"},
		{"s1", "", "cloud"},
		{"s2", "", "cloud"},
		{"s1", "Cloud", "cloud"},
		{"s1", "studio", "SESSION_NOT_FOUND: There is no session s1 in studio."},
		{"s1", "Attic", "PLACE_NOT_FOUND: No linked project has a place called \"Attic\". `ao session ls --everywhere` shows the places."},
	} {
		sent, err := a.Send(context.Background(), Outgoing{To: tc.id, Place: tc.place, Text: "hi"})
		got := "here"
		if refusal := (*apierr.Error)(nil); errors.As(err, &refusal) {
			got = refusal.Code + ": " + refusal.Message
		} else if err != nil {
			t.Fatal(err)
		} else if sent != nil {
			got = sent.Place
		}
		if got != tc.want {
			t.Errorf("%s at %q: %s, want %s", tc.id, tc.place, got, tc.want)
		}
	}

	ended := apierr.Conflict("SESSION_TERMINATED", "Session is terminated", nil)
	for id, want := range map[domain.SessionID]string{
		gone.ID:         "Session is terminated. A session web-2 also runs elsewhere; reach it with --place Studio.",
		movedOn.ID:      "That session moved and has a new id now. Find it with `ao session ls --everywhere`, then use that id.",
		unlinkedGone.ID: "Session is terminated",
		"web-1":         "Session is terminated",
		"web-7":         "Session is terminated",
	} {
		got := (*apierr.Error)(nil)
		if err := a.Suggest(context.Background(), string(id), ended); !errors.As(err, &got) || got.Code != ended.Code || got.Kind != ended.Kind || got.Message != want {
			t.Errorf("refusal for %s: %v, want %s", id, err, want)
		}
	}
	if other := errors.New("disk full"); !errors.Is(a.Suggest(context.Background(), string(gone.ID), other), other) {
		t.Error("an internal error became a refusal")
	}

	a.cloud.err = errors.New("no network")
	if _, err := a.Send(context.Background(), Outgoing{To: "s1", Text: "hi"}); err == nil || !strings.Contains(err.Error(), "may not have been sent") {
		t.Fatalf("send without network: %v", err)
	}
	if sent, err := a.Send(context.Background(), Outgoing{To: "web-9", Text: "hi"}); sent != nil || err != nil {
		t.Fatalf("a local send needed AO Cloud: %v, %v", sent, err)
	}
}

func TestAMessageAlwaysNamesTheSessionThatSentIt(t *testing.T) {
	c, _ := newCloud(t)
	a, b := c.computer("h_a", "web", "docs"), c.computer("h_b", "site")
	b.session("site", nil)
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	b.mustSync()
	a.mustSync()
	inbox := c.projects["P"].computer["h_b"]
	for what, sender := range map[string]domain.SessionID{
		"a worker":              a.session("web", nil).ID,
		"of another project":    a.session("docs", nil).ID,
		"a subagent":            a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindSubagent }).ID,
		"a routine":             a.session("web", func(rec *domain.SessionRecord) { rec.RequestedOutput = domain.RequestedOutputRoutine }).ID,
		"not known here":        "web-99",
		"nobody, so a person's": "",
	} {
		for _, text := range []string{"[from " + string(sender) + "] go on", "go on"} {
			if sender == "" {
				text = "[via ao send] go on"
			}
			inbox.inbox = nil
			if _, err := a.Send(context.Background(), Outgoing{To: "site-1", Sender: sender, Text: text}); err != nil {
				t.Fatal(err)
			}
			want := "go on"
			if sender == "" {
				want = text
			}
			if got := inbox.inbox[0]; got.From != (MessageSender{Place: "h_a", SessionID: string(sender)}) || got.Text != want {
				t.Errorf("%s: sent %q from %+v", what, got.Text, got.From)
			}
		}
	}
}

func TestTextFromOtherPlacesIsCutAndPlain(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	c.projects["P"].cards = []domain.SessionCard{
		{ID: "s1", Place: domain.PlaceCloud, Title: "x\x1b[2Jy\nz" + strings.Repeat("a", 300), PullRequests: []domain.SessionCardPullRequest{
			{URL: "javascript:alert(1)"}, {URL: "file:///etc/hosts"}, {URL: "https://example.com/pull/7\n"}, {URL: "https://example.com/pull/8", Number: 8},
		}, Kind: "wor\x1b[2Jker\n", Parent: &domain.SessionRef{Place: domain.PlaceCloud, SessionID: "s\x1b[2J3"},
			LastReport: &domain.SessionCardReport{ID: "r\x1b[2J\n1", Text: "ok\x1b]0;t\x07" + strings.Repeat("b", 2000)}},
		{ID: "s3", Place: domain.PlaceCloud, Parent: &domain.SessionRef{Place: "h\n", SessionID: "s1"}},
		{ID: "s4", Place: domain.PlaceCloud, Parent: &domain.SessionRef{Place: domain.PlaceCloud, SessionID: "s1"}},
		{ID: "s\n2", Place: domain.PlaceCloud},
		{ID: "web-1", Place: "h_a"},
	}
	c.link("P", "h_b", "si\x1b[2Jte\n")
	c.link("P", "h\x1b[2Jc", "site")
	a.mustSync()
	view, err := a.List(context.Background(), "web")
	if err != nil {
		t.Fatal(err)
	}
	requireEqual(t, "places kept", len(view[0].Places), 2)
	requireEqual(t, "sessions kept", len(view[0].Sessions), 3)
	requireEqual(t, "a parent with a broken place", view[0].Sessions[1].Parent, nil)
	requireEqual(t, "a plain parent", view[0].Sessions[2].Parent, &domain.SessionRef{Place: domain.PlaceCloud, SessionID: "s1"})
	card := view[0].Sessions[0]
	requireEqual(t, "a parent with a broken id", card.Parent, nil)
	for _, text := range []string{string(card.Kind), card.LastReport.ID, view[0].Places[1].LocalProjectID} {
		if text == "" || strings.ContainsAny(text, "\x1b\n") {
			t.Errorf("kept as sent: %q", text)
		}
	}
	requireEqual(t, "pull requests kept", card.PullRequests, []domain.SessionCardPullRequest{{URL: "https://example.com/pull/8", Number: 8}})
	if strings.ContainsAny(card.Title+card.LastReport.Text, "\x1b\x07\n") || len([]rune(card.Title)) > 201 || len([]rune(card.LastReport.Text)) > 1000 {
		t.Fatalf("kept as sent: %q", card.Title)
	}
}

func TestCardNamesWhoTheSessionReportsTo(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	worker := func(change func(*domain.SessionRecord)) string {
		return string(a.session("web", change).ID)
	}
	want := map[string]domain.SessionRef{}
	mine := worker(func(rec *domain.SessionRecord) { rec.StartedByUser = true })
	fromCloud := worker(func(rec *domain.SessionRecord) {
		rec.StartedByUser, rec.CloudOrigin = true, &domain.CloudOrigin{SessionID: "s1"}
	})
	want[fromCloud] = domain.SessionRef{Place: "cloud", SessionID: "s1"}
	arrived := worker(nil)
	orchestrator := worker(func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	want[arrived] = domain.SessionRef{Place: "h_a", SessionID: orchestrator}
	child := worker(func(rec *domain.SessionRecord) { rec.ParentSessionID = domain.SessionID(arrived) })
	want[child] = domain.SessionRef{Place: "h_a", SessionID: arrived}
	a.mustSync()
	cards := c.projects["P"].computer["h_a"].cards
	got := map[string]domain.SessionRef{}
	for _, card := range cards {
		if card.Parent != nil {
			got[card.ID] = *card.Parent
		}
		requireEqual(t, card.ID+" is the user's own", card.StartedByUser, card.ID == mine)
	}
	requireEqual(t, "parents", got, want)
	requireEqual(t, "first card", cards[0].ID, orchestrator)

	moved := func(id string, as domain.SessionID) {
		t.Helper()
		move := domain.SessionMovedTo{TransferID: id, HostID: "h_b", ProjectID: "site"}
		if err := a.store.RecordPendingTransfer(context.Background(), domain.SessionID(id), move, a.d.Now()); err != nil {
			t.Fatal(err)
		}
		move.SessionID = as
		if ok, err := a.store.FinishPendingTransfer(context.Background(), domain.SessionID(id), move, a.d.Now()); !ok || err != nil {
			t.Fatal(ok, err)
		}
	}
	moved(arrived, "site-4")
	a.mustSync()
	ids := []string{}
	for _, card := range c.projects["P"].computer["h_a"].cards {
		ids = append(ids, card.ID)
		if card.ID == child && *card.Parent != (domain.SessionRef{Place: "h_a", SessionID: orchestrator}) {
			t.Fatalf("parent once the worker that started it moved: %+v, want the orchestrator here", card.Parent)
		}
	}
	c.link("P", "h_b", "site")
	c.projects["P"].computer["h_b"].cards = []domain.SessionCard{{ID: "site-1", Kind: domain.KindOrchestrator, Place: "h_b"}}
	a.mustSync()
	rec, _, err := a.store.GetSession(context.Background(), domain.SessionID(child))
	if err != nil {
		t.Fatal(err)
	}
	if elsewhere, err := a.OrchestratorElsewhere(context.Background(), rec); err != nil || elsewhere != nil {
		t.Fatalf("its reports go to %+v, %v, want the orchestrator here", elsewhere, err)
	}
	slices.Sort(ids)
	requireEqual(t, "cards after the move", ids, []string{mine, fromCloud, orchestrator, child})

	started := worker(func(rec *domain.SessionRecord) { rec.ParentSessionID = domain.SessionID(orchestrator) })
	moved(orchestrator, "site-1")
	a.mustSync()
	for _, card := range c.projects["P"].computer["h_a"].cards {
		if card.ID == started && *card.Parent != (domain.SessionRef{Place: "h_b", SessionID: "site-1"}) {
			t.Fatalf("parent once its orchestrator moved: %+v", card.Parent)
		}
	}
}

func TestAMovedWorkerReportsToTheSessionItLeft(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a, b := c.computer("h_a", "web"), c.computer("h_b", "site")
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	boss := a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	leaving, users := a.session("web", nil), a.session("web", func(rec *domain.SessionRecord) { rec.StartedByUser = true })
	b.session("site", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	arrived := b.session("site", nil)

	for host, want := range map[string]bool{"h_b": true, "h_c": false} {
		b.mustSync()
		a.mustSync()
		requireEqual(t, "web runs on "+host, a.RunsOn(ctx, "web", host), want)
		requireEqual(t, "a project with no link runs on "+host, a.RunsOn(ctx, "other", host), false)
	}
	for id, want := range map[domain.SessionID]*domain.SessionRef{leaving.ID: {Place: "h_a", SessionID: string(boss.ID)}, users.ID: nil, boss.ID: nil, "nope": nil} {
		got, err := a.ParentForMove(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, "parent that goes with "+string(id), got, want)
	}
	parent, err := a.ParentForMove(ctx, leaving.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []*domain.SessionRef{nil, {Place: "h_b", SessionID: "site-1"}, {Place: "h_a", SessionID: "x\ny"}} {
		if err := b.MovedHere(ctx, arrived.ID, bad); err != nil {
			t.Fatal(err)
		}
		if got, err := b.store.SessionParentElsewhere(ctx, arrived.ID); got != nil || err != nil {
			t.Fatalf("kept %+v, %v", got, err)
		}
	}
	if err := b.MovedHere(ctx, arrived.ID, parent); err != nil {
		t.Fatal(err)
	}
	reports := func(state domain.ReportState) {
		t.Helper()
		if _, err := b.store.CreateReport(ctx, domain.ReportRecord{ID: string(state), SessionID: arrived.ID, ProjectID: "site", State: state, Note: "note",
			CreatedAt: at.at, AvailableAt: at.at, RepeatCount: 1, DeliveryState: domain.ReportAbandoned}); err != nil {
			t.Fatal(err)
		}
	}
	hears := func(what, want string, last domain.ReportState) {
		t.Helper()
		a.mustSync()
		b.mustSync()
		b.mustSync()
		orchestrator, err := b.OrchestratorElsewhere(ctx, arrived)
		if err != nil {
			t.Fatal(err)
		}
		got, wantAddress := "", ""
		if orchestrator != nil {
			got, wantAddress = orchestrator.Place+"/"+orchestrator.ID, orchestrator.ID+" --place 'h_a name'"
		}
		requireEqual(t, what+": the orchestrator elsewhere", got, want)
		address, err := b.OrchestratorAddress(ctx, arrived)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, what+": how to send to it", address, wantAddress)
		for _, card := range c.projects["P"].computer["h_b"].cards {
			if card.ID != string(arrived.ID) {
				continue
			}
			requireEqual(t, what+": the card's last report", domain.ReportState(card.LastReport.State), last)
			requireEqual(t, what+": the card names the other computer", card.Parent.Place == "h_a", want != "")
		}
	}
	reports(domain.ReportCheckpoint)
	at.at = at.at.Add(time.Minute)
	reports(domain.ReportSilent)
	hears("moved", "h_a/"+string(boss.ID), domain.ReportSilent)
	at.at = at.at.Add(24 * time.Hour)
	b.mustSync()
	if got, err := b.OrchestratorElsewhere(ctx, arrived); err != nil || got == nil {
		t.Fatalf("a computer that is out of reach lost its worker: %+v, %v", got, err)
	}
	a.update(boss, func(rec *domain.SessionRecord) { rec.IsTerminated = true })
	hears("its orchestrator ended", "", domain.ReportCheckpoint)
	a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	hears("a new orchestrator there", "h_a/web-4", domain.ReportSilent)
	laptop := c.projects["P"].computer["h_a"]
	delete(c.projects["P"].computer, "h_a")
	hears("the other place was unlinked", "", domain.ReportCheckpoint)
	c.projects["P"].computer["h_a"] = laptop
	hears("linked again", "h_a/web-4", domain.ReportSilent)
	delete(c.projects["P"].computer, "h_b")
	b.mustSync()
	if got, err := b.OrchestratorElsewhere(ctx, arrived); err != nil || got != nil {
		t.Fatalf("after the unlink here: %+v, %v", got, err)
	}
	if got, err := b.ParentForMove(ctx, arrived.ID); err != nil || got != nil {
		t.Fatalf("an unlinked project's move carries %+v, %v", got, err)
	}
}

func TestAWorkerThatMovesBackReportsHereAgain(t *testing.T) {
	ctx := context.Background()
	c, _ := newCloud(t)
	a, b := c.computer("h_a", "web"), c.computer("h_b", "site")
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	boss := a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	b.session("site", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	move := func(from, to *computer, rec domain.SessionRecord, project string) domain.SessionRecord {
		t.Helper()
		parent, err := from.ParentForMove(ctx, rec.ID)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, "parent that goes with it", parent, &domain.SessionRef{Place: "h_a", SessionID: string(boss.ID)})
		arrived := to.session(project, nil)
		if err := to.MovedHere(ctx, arrived.ID, parent); err != nil {
			t.Fatal(err)
		}
		at := domain.SessionMovedTo{TransferID: "t" + string(rec.ID), HostID: to.d.HostID, ProjectID: domain.ProjectID(project)}
		if err := from.store.RecordPendingTransfer(ctx, rec.ID, at, from.d.Now()); err != nil {
			t.Fatal(err)
		}
		at.SessionID = arrived.ID
		if ok, err := from.store.FinishPendingTransfer(ctx, rec.ID, at, from.d.Now()); !ok || err != nil {
			t.Fatal(ok, err)
		}
		for range 2 {
			a.mustSync()
			b.mustSync()
		}
		return arrived
	}
	a.mustSync()
	b.mustSync()
	there := move(a, b, a.session("web", nil), "site")
	requireEqual(t, "elsewhere", a.elsewhere("web"), []string{"site-1 on h_b name", string(there.ID) + " on h_b name"})
	back := move(b, a, there, "web")
	if got, err := a.OrchestratorElsewhere(ctx, back); got != nil || err != nil {
		t.Fatalf("back here it reports to %+v, %v", got, err)
	}
	requireEqual(t, "elsewhere, once it is back", a.elsewhere("web"), []string{"site-1 on h_b name"})
	for _, card := range c.projects["P"].computer["h_a"].cards {
		if card.ID == string(back.ID) {
			requireEqual(t, "its parent", card.Parent, &domain.SessionRef{Place: "h_a", SessionID: string(boss.ID)})
		}
	}
	requireEqual(t, "cards of the laptop", len(c.projects["P"].computer["h_a"].cards), 2)
}

func TestACloudSessionsWorkerReportsOnlyToThatSession(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	worker := func(from string) domain.SessionRecord {
		return a.session("web", func(rec *domain.SessionRecord) {
			rec.StartedByUser, rec.CloudOrigin = true, &domain.CloudOrigin{SessionID: from}
		})
	}
	ofOrchestrator, ofOther, ofWorker := worker("s1"), worker("s2"), worker("s3")
	c.projects["P"].cards = []domain.SessionCard{
		{ID: "s1", Kind: domain.KindOrchestrator, Place: domain.PlaceCloud},
		{ID: "s2", Kind: domain.KindOrchestrator, Place: domain.PlaceCloud, Ended: true},
		{ID: "s3", Kind: domain.KindWorker, Place: domain.PlaceCloud},
	}
	a.mustSync()
	for _, rec := range []domain.SessionRecord{ofOrchestrator, ofOther, ofWorker} {
		got, err := a.OrchestratorElsewhere(context.Background(), rec)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, "reports to an orchestrator in Cloud: "+string(rec.ID), got != nil && got.ID == "s1", rec.ID == ofOrchestrator.ID)
		address, err := a.OrchestratorAddress(context.Background(), rec)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, "how "+string(rec.ID)+" sends to it", address == "s1 --place cloud", rec.ID == ofOrchestrator.ID)
	}

	c.projects["P"].cards = append(c.projects["P"].cards, domain.SessionCard{ID: "s4", Kind: domain.KindWorker, Place: domain.PlaceCloud, Parent: &domain.SessionRef{Place: domain.PlaceCloud, SessionID: "s1"}})
	a.mustSync()
	for from, want := range map[string]bool{"s4": true, "s3": false, "nope": false} {
		rec := a.session("web", nil)
		parent, err := a.ParentInCloud(context.Background(), "web", from)
		if err != nil {
			t.Fatal(err)
		}
		if err := a.MovedHere(context.Background(), rec.ID, parent); err != nil {
			t.Fatal(err)
		}
		got, err := a.OrchestratorElsewhere(context.Background(), rec)
		if err != nil {
			t.Fatal(err)
		}
		requireEqual(t, "a worker that was "+from+" in Cloud reports there", got != nil, want)
	}
}

func TestReportsGoToTheOrchestratorThatHasTheWorker(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	c.link("P", "h_a", "web")
	id := func(change func(*domain.SessionRecord)) string { return string(a.session("web", change).ID) }
	orchestrator := id(func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	worker := id(nil)
	users := id(func(rec *domain.SessionRecord) { rec.StartedByUser = true })
	move := func(id, to string) {
		at := domain.SessionMovedTo{TransferID: "t" + id, HostID: "h_b", ProjectID: "site"}
		if err := a.store.RecordPendingTransfer(context.Background(), domain.SessionID(id), at, a.d.Now()); err != nil {
			t.Fatal(err)
		}
		at.SessionID = domain.SessionID(to)
		if ok, err := a.store.FinishPendingTransfer(context.Background(), domain.SessionID(id), at, a.d.Now()); !ok || err != nil {
			t.Fatal(ok, err)
		}
	}
	move(id(nil), "moved")
	move(id(nil), "moved-has-parent")
	move(id(func(rec *domain.SessionRecord) { rec.StartedByUser = true }), "moved-users")

	want := map[string]bool{"of-orchestrator": true, "of-worker": true, "moved": true}
	card := func(id, place, parentPlace, parent string) {
		row := domain.SessionCard{ID: id, Kind: domain.KindWorker, Place: place}
		if parent != "" {
			row.Parent = &domain.SessionRef{Place: parentPlace, SessionID: parent}
		}
		c.projects["P"].cards = append(c.projects["P"].cards, row)
	}
	card("of-orchestrator", "cloud", "h_a", orchestrator)
	card("of-worker", "cloud", "h_a", worker)
	card("of-users-worker", "cloud", "h_a", users)
	card("of-unknown", "cloud", "h_a", "web-99")
	card("same-id-elsewhere", "cloud", "h_b", orchestrator)
	card("nobodys", "h_b", "", "")
	card("moved", "h_b", "", "")
	card("moved", "cloud", "", "")
	card("moved-users", "h_b", "", "")
	card("moved-has-parent", "h_b", "h_b", "site-1")
	a.mustSync()
	sessions, err := a.RemoteSessions(context.Background(), "web")
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range sessions {
		if row.ReportsHere != (want[row.ID] && (row.ID != "moved" || row.Place != "cloud")) {
			t.Errorf("%s on %s reports here: %v", row.ID, row.Place, row.ReportsHere)
		}
	}
	requireEqual(t, "sessions", len(sessions), len(c.projects["P"].cards))
}

func TestAWorkerThatStartsToReportHereDoesNotRepeatItsOldReport(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	for _, to := range []domain.SessionID{"site-2", "site-3", "site-4"} {
		moved := a.session("web", nil)
		where := domain.SessionMovedTo{TransferID: "t" + string(to), HostID: "h_b", ProjectID: "site"}
		if err := a.store.RecordPendingTransfer(ctx, moved.ID, where, at.at); err != nil {
			t.Fatal(err)
		}
		where.SessionID = to
		if ok, err := a.store.FinishPendingTransfer(ctx, moved.ID, where, at.at); !ok || err != nil {
			t.Fatal(ok, err)
		}
	}
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	studio := c.projects["P"].computer["h_b"]
	seen := at.at
	studio.LastSyncedAt = &seen
	a.mustSync()
	itsOrchestrator := &domain.SessionRef{Place: "h_b", SessionID: "site-1"}
	card := func(id, report string, parent *domain.SessionRef) domain.SessionCard {
		return domain.SessionCard{ID: id, Kind: domain.KindWorker, Place: "h_b", Parent: parent,
			LastReport: &domain.SessionCardReport{ID: report, State: "blocked", Text: report, At: at.at}}
	}
	news := func() []string {
		t.Helper()
		a.mustSync()
		sessions, err := a.RemoteSessions(ctx, "web")
		if err != nil {
			t.Fatal(err)
		}
		out := []string{}
		for _, sess := range sessions {
			if sess.ReportsHere && sess.NewReport() != nil {
				out = append(out, sess.LastReport.ID)
			}
		}
		return out
	}
	at.at = at.at.Add(time.Minute)
	studio.cards = []domain.SessionCard{card("site-2", "heard there", itsOrchestrator), card("site-3", "before", itsOrchestrator), card("site-4", "not heard yet", nil)}
	requireEqual(t, "while two have an orchestrator there", news(), []string{"not heard yet"})
	at.at = at.at.Add(time.Minute)
	studio.cards = []domain.SessionCard{card("site-2", "heard there", nil), card("site-3", "after", nil), card("site-4", "not heard yet", nil)}
	requireEqual(t, "once that ended", news(), []string{"after", "not heard yet"})
	at.at = at.at.Add(time.Minute)
	studio.cards[0] = card("site-2", "next", nil)
	requireEqual(t, "and its next report", news(), []string{"next", "after", "not heard yet"})
}

func TestASilentNoteWaitsForAReportThatNobodyHeard(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	boss := a.session("web", func(rec *domain.SessionRecord) { rec.Kind = domain.KindOrchestrator })
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	studio := c.projects["P"].computer["h_b"]
	seen := at.at
	studio.LastSyncedAt = &seen
	a.mustSync()
	report := func(parent string, state domain.ReportState) {
		t.Helper()
		at.at = at.at.Add(time.Minute)
		studio.cards = []domain.SessionCard{{ID: "site-2", Kind: domain.KindWorker, Place: "h_b", Parent: &domain.SessionRef{Place: "h_a", SessionID: parent},
			LastReport: &domain.SessionCardReport{ID: string(state), State: string(state), Text: "note", At: at.at}}}
	}
	sync := func(want domain.ReportState) domain.RemoteSession {
		t.Helper()
		a.mustSync()
		a.mustSync()
		sessions, err := a.RemoteSessions(ctx, "web")
		if err != nil || len(sessions) != 1 || sessions[0].LastReport.State != string(want) {
			t.Fatalf("sessions %+v, %v, want the report %s", sessions, err, want)
		}
		return sessions[0]
	}
	for _, state := range []domain.ReportState{domain.ReportDone, domain.ReportBlocked, domain.ReportStuck, domain.ReportNeedsInput} {
		report(string(boss.ID), state)
		sync(state)
		report(string(boss.ID), domain.ReportSilent)
		if err := a.ReportHandled(ctx, "web", sync(state)); err != nil {
			t.Fatal(err)
		}
		if silent := sync(domain.ReportSilent); silent.NewReport() == nil {
			t.Fatalf("the note after %s is not news", state)
		}
	}
	report(string(boss.ID), domain.ReportCheckpoint)
	sync(domain.ReportCheckpoint)
	report(string(boss.ID), domain.ReportSilent)
	sync(domain.ReportSilent)
	report("not from here", domain.ReportDone)
	sync(domain.ReportDone)
	report("not from here", domain.ReportSilent)
	sync(domain.ReportSilent)
}

func TestAReportIsFetchedOnceItsPlaceSynced(t *testing.T) {
	ctx := context.Background()
	c, at := newCloud(t)
	a, b := c.computer("h_a", "web"), c.computer("h_b", "site")
	c.link("P", "h_a", "web")
	c.link("P", "h_b", "site")
	worker := a.session("web", nil)
	report := func(id string) {
		t.Helper()
		if _, err := a.store.CreateReport(ctx, domain.ReportRecord{ID: id, SessionID: worker.ID, ProjectID: "web", State: domain.ReportBlocked, Note: id,
			CreatedAt: at.at, AvailableAt: at.at, RepeatCount: 1, DeliveryState: domain.ReportPending}); err != nil {
			t.Fatal(err)
		}
	}
	sync := func(who *computer) {
		at.at = at.at.Add(time.Minute)
		who.mustSync()
	}
	want := func(when, id string, cloud, studio bool) {
		t.Helper()
		for place, want := range map[string]bool{domain.PlaceCloud: cloud, "h_b": studio, "h_gone": false} {
			if got, err := a.ReportFetched(ctx, worker, id, place); err != nil || got != want {
				t.Errorf("%s: fetched by %s = %v, %v, want %v", when, place, got, err, want)
			}
		}
	}
	report("r1")
	want("before any sync", "r1", false, false)
	sync(b)
	sync(a)
	want("while Studio is away", "r1", true, false)
	sync(a)
	want("while Studio is still away", "r1", true, false)
	sync(b)
	want("before this computer knows that Studio was there", "r1", true, false)
	sync(a)
	want("once Studio was there", "r1", true, true)
	at.at = at.at.Add(time.Minute)
	report("r2")
	want("before the next one is sent", "r2", false, false)
	a.cloud.err = errors.New("offline")
	if _, _, err := a.sync(ctx, false); err == nil {
		t.Fatal("no error while offline")
	}
	want("while offline", "r2", false, false)
	a.cloud.err = nil
	sync(a)
	want("once the next one is sent", "r2", true, false)
	a.Service = New(a.d)
	want("after a restart", "r2", false, false)
	sync(a)
	want("after its first sync", "r2", true, false)
	sync(b)
	sync(a)
	want("once Studio was there again", "r2", true, true)
}

func TestTwoAccountsThatLinkedOneProject(t *testing.T) {
	c, _ := newCloud(t)
	a := c.computer("h_a", "web")
	a.session("web", nil)
	c.link("P1", "h_a", "web")
	c.projects["P1"].cards = []domain.SessionCard{{ID: "s1", Place: domain.PlaceCloud}}
	a.mustSync()
	c.link("P0", "h_a", "web")
	c.projects["P0"].cards = []domain.SessionCard{{ID: "s0", Place: domain.PlaceCloud}}
	c.projects["P0"].computer["h_a"].inbox = []Message{{ID: "m1", To: "web-1", Text: "hello"}}
	a.mustSync()
	before := len(a.cloud.requests)
	a.mustSync()
	requireEqual(t, "requests of a settled sync", len(a.cloud.requests)-before, 1)
	requireEqual(t, "shown", a.elsewhere("web"), []string{"s1 on Cloud"})
	requireEqual(t, "messages", len(a.delivered), 1)
	for name, project := range c.projects {
		requireEqual(t, "cards sent to "+name, len(project.computer["h_a"].cards), 1)
	}
	delete(c.projects, "P1")
	a.mustSync()
	requireEqual(t, "shown once the first is gone", a.elsewhere("web"), []string{"s0 on Cloud"})
}

// TestCardCarriesOnlyTheContractsFields fills every field a session has with a
// marker, so a value that reaches the wire without being named here fails.
func TestCardCarriesOnlyTheContractsFields(t *testing.T) {
	c, at := newCloud(t)
	a := c.computer("h_a", "web")
	rec := a.session("web", nil)
	if _, err := a.store.CreateReport(context.Background(), domain.ReportRecord{
		ID: "LEAK.report.ID", SessionID: rec.ID, ProjectID: "web", State: domain.ReportDone, Note: "LEAK.report.Note",
		CreatedAt: at.at, AvailableAt: at.at, SettlementDeadline: at.at, RepeatCount: 1, DeliveryState: domain.ReportPending,
		Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputArtifact, Reference: "LEAK.report.Output"}},
	}); err != nil {
		t.Fatal(err)
	}
	var sess domain.Session
	fill(reflect.ValueOf(&sess).Elem(), "LEAK", 0)
	sess.ID, sess.ProjectID, sess.ParentSessionID, sess.MovedTo = rec.ID, "web", "", nil

	card, err := a.card(context.Background(), sess, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(card)
	if err != nil {
		t.Fatal(err)
	}
	found := regexp.MustCompile(`LEAK[\w.]*`).FindAllString(string(body), -1)
	slices.Sort(found)
	requireEqual(t, "session values on the wire", slices.Compact(found), []string{
		"LEAK.PRs.URL", "LEAK.SessionRecord.CloudOrigin.SessionID", "LEAK.SessionRecord.DisplayName", "LEAK.SessionRecord.Harness",
		"LEAK.SessionRecord.Metadata.Branch", "LEAK.Status", "LEAK.report.ID", "LEAK.report.Note",
	})

	contract, err := os.ReadFile("../../../../contracts/cloud/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for name, kind := range map[string]reflect.Type{
		"SessionCard":            reflect.TypeFor[domain.SessionCard](),
		"SessionCardPullRequest": reflect.TypeFor[domain.SessionCardPullRequest](),
		"SessionCardReport":      reflect.TypeFor[domain.SessionCardReport](),
		"SessionRef":             reflect.TypeFor[domain.SessionRef](),
	} {
		var fields []string
		for i := range kind.NumField() {
			fields = append(fields, strings.Split(kind.Field(i).Tag.Get("json"), ",")[0])
		}
		slices.Sort(fields)
		requireEqual(t, name+" fields", fields, contractFields(t, string(contract), name))
	}
}

func contractFields(t *testing.T, contract, schema string) []string {
	t.Helper()
	_, after, ok := strings.Cut(contract, "\n    "+schema+":\n")
	if !ok {
		t.Fatalf("the contract has no %s", schema)
	}
	if end := regexp.MustCompile(`(?m)^    \w`).FindStringIndex(after); end != nil {
		after = after[:end[0]]
	}
	_, properties, _ := strings.Cut(after, "\n      properties:\n")
	var out []string
	for _, match := range regexp.MustCompile(`(?m)^        (\w+):$`).FindAllStringSubmatch(properties, -1) {
		out = append(out, match[1])
	}
	slices.Sort(out)
	return out
}

func fill(v reflect.Value, path string, depth int) {
	if !v.CanSet() || depth > 6 {
		return
	}
	switch v.Kind() {
	case reflect.String:
		v.SetString(path)
	case reflect.Bool:
		v.SetBool(true)
	case reflect.Int, reflect.Int64:
		v.SetInt(7)
	case reflect.Pointer:
		v.Set(reflect.New(v.Type().Elem()))
		fill(v.Elem(), path, depth+1)
	case reflect.Slice:
		v.Set(reflect.MakeSlice(v.Type(), 1, 1))
		fill(v.Index(0), path, depth+1)
	case reflect.Map:
		if v.Type().Key().Kind() == reflect.String {
			key, value := reflect.New(v.Type().Key()).Elem(), reflect.New(v.Type().Elem()).Elem()
			key.SetString(path + ".key")
			fill(value, path, depth+1)
			v.Set(reflect.MakeMap(v.Type()))
			v.SetMapIndex(key, value)
		}
	case reflect.Struct:
		for i := range v.NumField() {
			fill(v.Field(i), path+"."+v.Type().Field(i).Name, depth+1)
		}
	}
}
