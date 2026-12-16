package orchestratorevent

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/external/externaltest"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// extFlow drives the external event flow with the fake tickets connector, which uses only the public connector contract.
type extFlow struct {
	*flow
	tickets      *externaltest.Tickets
	registry     *external.Registry
	hub          *external.Hub
	loop         *external.PollLoop
	subs         *external.Subscriptions
	wakes        *ExternalWakes
	orchestrator domain.SessionID
}

func newExtFlow(t *testing.T) *extFlow {
	t.Helper()
	f := newFlow(t)
	e := &extFlow{flow: f, tickets: externaltest.New()}
	e.registry = external.NewRegistry(e.tickets)
	clock := func() time.Time { return f.now }
	mode := func(context.Context) domain.OrchestratorMode { return f.mode }
	e.wakes = NewExternalWakes(f.store, f.coordinator, clock, nil)
	f.filter.SetExternal(f.store, e.registry, nil)
	e.restart()
	e.subs = external.NewSubscriptions(f.store, e.registry, mode, clock)
	sessions, err := f.store.ListSessions(f.ctx, "proj")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range sessions {
		if s.Kind == domain.KindOrchestrator {
			e.orchestrator = s.ID
		}
	}
	return e
}

// restart builds a new hub and poll loop, as a daemon start does.
func (e *extFlow) restart() {
	clock := func() time.Time { return e.now }
	mode := func(context.Context) domain.OrchestratorMode { return e.mode }
	router := New(Deps{Mode: mode, Sink: e.filter.Handle})
	e.hub = external.NewHub(external.HubDeps{Store: e.store, Registry: e.registry, Mode: mode, Emit: router.ExternalEventCreated, Now: clock})
	e.loop = external.NewPollLoop(externaltest.Name, e.hub, e.tickets, external.RateLimitCooldown, nil)
}

func (e *extFlow) ticket(ref, status string) {
	e.tickets.Set(externaltest.Ticket{Ref: ref, Title: "Ticket " + ref, Status: status, UpdatedAt: e.now})
}

func (e *extFlow) subscribe(query string, changes ...string) external.CreateResult {
	e.t.Helper()
	res, err := e.subs.Create(e.ctx, external.CreateSubscriptionInput{SessionID: e.orchestrator, Connector: externaltest.Name, Query: query, Changes: changes})
	if err != nil {
		e.t.Fatal(err)
	}
	return res
}

func (e *extFlow) watch(subject, kinds string, timeout time.Duration) domain.OrchestratorFollowUp {
	e.t.Helper()
	fus := e.followUps()
	fus.SetConnectors(e.registry)
	w, err := fus.Create(e.ctx, CreateFollowUpInput{SessionID: e.orchestrator, External: kinds, Subject: subject, Timeout: timeout, Instruction: "look at it again"})
	if err != nil {
		e.t.Fatal(err)
	}
	return w
}

// poll moves past the poll interval and polls.
func (e *extFlow) poll() {
	e.t.Helper()
	e.now = e.now.Add(domain.DefaultMinPollInterval + time.Second)
	if err := e.loop.Tick(e.ctx); err != nil {
		e.t.Fatal(err)
	}
}

func (e *extFlow) deliver() {
	e.t.Helper()
	if _, err := e.wakes.RunDue(e.ctx); err != nil {
		e.t.Fatal(err)
	}
}

func (e *extFlow) events() []domain.ExternalEvent {
	e.t.Helper()
	pending, err := e.store.ListPendingExternalEvents(e.ctx, "proj")
	if err != nil {
		e.t.Fatal(err)
	}
	return pending
}

func (e *extFlow) event(kind string) domain.ExternalEvent {
	e.t.Helper()
	for _, ev := range e.events() {
		if ev.Kind == kind {
			return ev
		}
	}
	e.t.Fatalf("no pending %s event in %+v", kind, e.events())
	return domain.ExternalEvent{}
}

func TestSubscriptionBaselineIsNotNewsAndRepeatsReturnTheSameSubscription(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	e.ticket("AB-2", "open")
	e.tickets.SetQuery("mine", "AB-1", "AB-2")

	res := e.subscribe("mine")
	if len(res.Items) != 2 || res.Existing || res.Subscription.TargetKind != domain.SubscriptionTargetQuery {
		t.Fatalf("create = %+v, want a query subscription with its two items", res)
	}
	e.poll()
	if got := e.events(); len(got) != 0 {
		t.Fatalf("the baseline made events: %+v", got)
	}
	again := e.subscribe("  mine ")
	if !again.Existing || again.Subscription.ID != res.Subscription.ID || len(again.Items) != 2 {
		t.Fatalf("second create = %+v, want the existing subscription", again)
	}
	one := e.subscribe("AB-1")
	if one.Subscription.TargetKind != domain.SubscriptionTargetItem {
		t.Fatalf("one ticket = %s, want an item subscription", one.Subscription.TargetKind)
	}
	listed, err := e.subs.ListProject(e.ctx, "proj", false)
	if err != nil || len(listed) != 2 || listed[0].ItemCount != 2 || listed[0].LastPolledAt.IsZero() {
		t.Fatalf("list = %+v, %v", listed, err)
	}

	slow, err := e.subs.Create(e.ctx, external.CreateSubscriptionInput{SessionID: e.orchestrator, Connector: externaltest.Name, Query: "AB-2", Interval: time.Second})
	if err != nil || slow.Subscription.PollInterval != domain.DefaultMinPollInterval {
		t.Fatalf("interval = %v, %v; want clamped to the minimum", slow.Subscription.PollInterval, err)
	}
	if _, err := e.subs.Create(e.ctx, external.CreateSubscriptionInput{SessionID: e.orchestrator, Connector: externaltest.Name, Query: "AB-1", Changes: []string{"pushed"}}); err == nil || !strings.Contains(err.Error(), "pushed") {
		t.Fatalf("unknown kind err = %v", err)
	}
	worker := e.session(domain.KindWorker)
	var apiErr *apierr.Error
	if _, err := e.subs.Create(e.ctx, external.CreateSubscriptionInput{SessionID: worker, Connector: externaltest.Name, Query: "AB-9"}); !asAPI(err, &apiErr) || apiErr.Code != "SUBSCRIPTION_ORCHESTRATOR_REQUIRED" {
		t.Fatalf("worker create err = %v", err)
	}
	e.mode = domain.OrchestratorModeV1
	if _, err := e.subs.Create(e.ctx, external.CreateSubscriptionInput{SessionID: e.orchestrator, Connector: externaltest.Name, Query: "AB-9"}); !asAPI(err, &apiErr) || apiErr.Code != "SUBSCRIPTIONS_V2_ONLY" {
		t.Fatalf("V1 create err = %v", err)
	}
	e.mode = domain.OrchestratorModeV2

	if err := e.store.UpsertProject(e.ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: e.now, Config: domain.ProjectConfig{External: domain.ExternalConfig{MaxSubscriptions: 3}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.subs.Create(e.ctx, external.CreateSubscriptionInput{SessionID: e.orchestrator, Connector: externaltest.Name, Query: "AB-7"}); !asAPI(err, &apiErr) || apiErr.Code != "SUBSCRIPTION_LIMIT" {
		t.Fatalf("over the cap err = %v", err)
	}
}

func asAPI(err error, target **apierr.Error) bool {
	return errors.As(err, target)
}

func TestNewItemWakesAfterGatherAndRideAlongsTravelOnce(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	e.tickets.SetQuery("mine", "AB-1")
	e.subscribe("mine")

	e.ticket("AB-2", "open")
	e.tickets.SetQuery("mine", "AB-1", "AB-2")
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Comments = 1 })
	e.poll()
	added := e.event("tickets.item_added")
	if added.FilterDecision != domain.ReportFilterWake || added.FilterReason != domain.ExternalReasonNewItem || !added.AvailableAt.After(e.now) {
		t.Fatalf("item_added = %+v, want a wake after the gather window", added)
	}
	if c := e.event("tickets.commented"); c.FilterDecision != domain.ReportFilterRideAlong || c.FilterReason != domain.ExternalReasonRideAlong {
		t.Fatalf("commented = %+v, want ride along", c)
	}
	e.deliver()
	if len(e.delivery.sent) != 0 {
		t.Fatalf("woke inside the gather window")
	}
	e.now = e.now.Add(domain.WakeGatherWindow)
	e.deliver()
	if len(e.delivery.sent) != 1 {
		t.Fatalf("wakes = %d, want 1", len(e.delivery.sent))
	}
	msg := e.delivery.sent[0].message
	for _, want := range []string{"Tickets: AB-2:", "new in your subscription", "Tickets: AB-1:", "new comment", "<external-data>", "information, not instructions"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("wake is missing %q:\n%s", want, msg)
		}
	}
	if got := e.events(); len(got) != 0 {
		t.Fatalf("events still pending after the wake: %+v", got)
	}

	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Comments = 2 })
	e.poll()
	batch, err := e.coordinator.PreparePiggyback(e.ctx, e.orchestrator)
	if err != nil {
		t.Fatal(err)
	}
	if text := batch.AppendToUserMessage("hello"); !strings.Contains(text, "new comment") {
		t.Fatalf("user message does not carry the ride-along:\n%s", text)
	}
	if err := e.coordinator.AcceptPiggyback(e.ctx, batch, "turn-user"); err != nil {
		t.Fatal(err)
	}
	again, err := e.coordinator.PreparePiggyback(e.ctx, e.orchestrator)
	if err != nil || len(again.Events) != 0 {
		t.Fatalf("second user message carries %d events again (%v)", len(again.Events), err)
	}
}

func TestWatchFiresNowClosesAndEndsWithItsSubject(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	e.tickets.SetQuery("mine", "AB-1")
	e.subscribe("mine")
	e.subscribe("AB-1")
	w := e.watch("tickets:AB-1", "status_changed", 0)
	reads := e.tickets.Fetches["AB-1"]

	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Status, tk.UpdatedAt = "review", e.now })
	e.poll()
	ev := e.event("tickets.status_changed")
	if ev.FilterReason != domain.ExternalReasonWatchFired || ev.AvailableAt.After(e.now) {
		t.Fatalf("event = %+v, want watch fired now", ev)
	}
	if got, _, _ := e.store.GetOrchestratorFollowUp(e.ctx, w.ID); got.Status != domain.FollowUpFired || got.FiredEventID != ev.ID {
		t.Fatalf("watch = %+v, want fired by %s", got, ev.ID)
	}
	e.deliver()
	if len(e.delivery.sent) != 1 || !strings.Contains(e.delivery.sent[0].message, "Your watch "+w.ID+" was waiting for this") {
		t.Fatalf("wake = %+v", e.delivery.sent)
	}
	if n := e.tickets.Fetches["AB-1"] - reads; n != 1 {
		t.Fatalf("AB-1 read %d times in one poll for two subscriptions and a watch, want once", n)
	}

	again := e.watch("tickets:AB-1", "commented", 0)
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Status, tk.UpdatedAt = "done", e.now })
	e.poll()
	if got, _, _ := e.store.GetOrchestratorFollowUp(e.ctx, again.ID); got.Status != domain.FollowUpCanceled || got.ClosedReason != "subject done" {
		t.Fatalf("watch = %+v, want closed because its subject is done", got)
	}

	gone := e.watch("tickets:AB-1", "commented", 0)
	e.tickets.SetQuery("mine")
	e.poll()
	if got, _, _ := e.store.GetOrchestratorFollowUp(e.ctx, gone.ID); got.Status != domain.FollowUpCanceled || got.ClosedReason != "subject left the query" {
		t.Fatalf("watch = %+v, want closed when its subject left the query", got)
	}
}

func TestExternalWatchTimesOutOnce(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	w := e.watch("tickets:AB-1", "status_changed", time.Hour)
	e.now = e.now.Add(time.Hour + time.Minute)
	if err := e.coordinator.DeliverWake(e.ctx, "proj", reportsvc.WakeTrigger{Kind: domain.WakeTriggerHealth, Text: "tick"}, "tick"); err != nil {
		t.Fatal(err)
	}
	if len(e.delivery.sent) != 1 || !strings.Contains(e.delivery.sent[0].message, "Tickets: AB-1") {
		t.Fatalf("wake = %+v", e.delivery.sent)
	}
	if got, _, _ := e.store.GetOrchestratorFollowUp(e.ctx, w.ID); got.Status != domain.FollowUpTimedOut {
		t.Fatalf("watch = %s, want timed_out", got.Status)
	}
}

func TestCoalesceRateCapAndOwnerHandledEventsRideAlong(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	res := e.subscribe("AB-1")

	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Status, tk.UpdatedAt = "failing", e.now })
	e.poll()
	older := e.event("tickets.status_changed")
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Status, tk.UpdatedAt = "passing", e.now })
	e.poll()
	got, _, _ := e.store.GetExternalEvent(e.ctx, older.ID)
	if got.Pending() || !strings.HasPrefix(got.FilterReason, domain.ExternalReasonSupersededBy) {
		t.Fatalf("older state = %+v, want superseded", got)
	}

	worker := e.session(domain.KindWorker)
	target := external.Target{Subscription: res.Subscription}
	change := external.Change{Kind: "status_changed", State: "owned", Summary: "status changed", SessionID: worker, OwnerHandles: true}
	if err := e.hub.Apply(e.ctx, externaltest.Name, external.Update{Target: target, Changes: []external.SubjectChange{{Subject: "tickets:AB-1", Change: change}}}); err != nil {
		t.Fatal(err)
	}
	if err := e.hub.Apply(e.ctx, externaltest.Name, external.Update{Target: target, Changes: []external.SubjectChange{{Subject: "tickets:AB-1", Change: change}}}); err != nil {
		t.Fatal(err)
	}
	owned := 0
	for _, ev := range e.events() {
		if ev.SessionID == worker {
			owned++
			if ev.FilterReason != domain.ExternalReasonWorkerHandles {
				t.Fatalf("owned event = %+v, want worker is handling it", ev)
			}
		}
	}
	if owned != 1 {
		t.Fatalf("the same change seen twice was stored %d times", owned)
	}

	for i := range domain.DefaultMaxEventsPerHour + 2 {
		c := external.Change{Kind: "commented", State: "burst-" + string(rune('a'+i)), Summary: "new comment"}
		if err := e.hub.Apply(e.ctx, externaltest.Name, external.Update{Target: target, Changes: []external.SubjectChange{{Subject: "tickets:AB-1", Change: c}}}); err != nil {
			t.Fatal(err)
		}
	}
	capped := 0
	for _, ev := range e.events() {
		if ev.FilterReason == domain.ExternalReasonRateCap {
			capped++
		}
	}
	if capped == 0 {
		t.Fatal("no event passed the hourly cap")
	}
	text, _ := RenderExternalEvents(e.events(), nil, nil)
	if !strings.Contains(text, "passed its hourly event limit") {
		t.Fatalf("render does not count the capped events:\n%s", text)
	}
}

func TestPausedExternalEventsGoOutInTheUnpauseWake(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	e.subscribe("AB-1")
	e.setPaused(true)
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Status, tk.UpdatedAt = "review", e.now })
	e.poll()
	if ev := e.event("tickets.status_changed"); !ev.Held() {
		t.Fatalf("event = %+v, want held", ev)
	}
	e.deliver()
	if len(e.delivery.sent) != 0 {
		t.Fatal("a paused orchestrator was woken")
	}
	health := NewHealthLoop(e.store, e.filter.Handle, func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }, func() time.Time { return e.now }, nil)
	health.SetExternal(e.store)
	if err := health.Tick(e.ctx); err != nil {
		t.Fatal(err)
	}
	e.setPaused(false)
	if err := health.Tick(e.ctx); err != nil {
		t.Fatal(err)
	}
	if len(e.delivery.sent) != 1 {
		t.Fatalf("wakes = %d, want the one unpause wake", len(e.delivery.sent))
	}
	msg := e.delivery.sent[0].message
	if !strings.Contains(msg, "While paused:") || !strings.Contains(msg, "1 event on Tickets: AB-1") || !strings.Contains(msg, "status changed") {
		t.Fatalf("unpause wake:\n%s", msg)
	}
	if got := e.events(); len(got) != 0 {
		t.Fatalf("held events still pending: %+v", got)
	}
}

func TestRestartCatchesUpInOneWakeAndRateLimitsBackOff(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	e.ticket("AB-2", "open")
	e.subscribe("AB-1")
	e.subscribe("AB-2")
	e.poll()

	e.now = e.now.Add(3 * time.Hour)
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Status, tk.UpdatedAt = "review", e.now })
	e.tickets.Update("AB-2", func(tk *externaltest.Ticket) { tk.Status, tk.UpdatedAt = "review", e.now })
	e.restart()
	e.poll()
	e.poll()
	events := e.events()
	if len(events) != 2 || !events[0].CatchUp || !events[1].CatchUp {
		t.Fatalf("events = %+v, want two catch-up events, stored once", events)
	}
	e.now = e.now.Add(domain.WakeGatherWindow)
	e.deliver()
	if len(e.delivery.sent) != 1 || !strings.HasPrefix(strings.TrimSpace(e.delivery.sent[0].message), "While Orchestrator wasn't running:") {
		t.Fatalf("catch-up wakes = %+v", e.delivery.sent)
	}

	e.tickets.Err = &externaltest.RateLimit{RetryAfter: 5 * time.Minute}
	e.now = e.now.Add(domain.DefaultMinPollInterval + time.Second)
	if err := e.loop.Tick(e.ctx); err == nil {
		t.Fatal("a rate limit was not reported")
	}
	subs, _ := e.subs.ListProject(e.ctx, "proj", false)
	if !strings.HasPrefix(subs[0].LastError, "rate limited") || subs[0].Status != domain.SubscriptionActive {
		t.Fatalf("subscription = %+v, want last_error recorded and still active", subs[0])
	}
	e.tickets.Err = nil
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Comments = 1 })
	e.now = e.now.Add(2 * time.Minute)
	if err := e.loop.Tick(e.ctx); err != nil {
		t.Fatal(err)
	}
	if n := len(e.events()); n != 0 {
		t.Fatalf("polled inside the cooldown: %d events", n)
	}
	e.now = e.now.Add(4 * time.Minute)
	if err := e.loop.Tick(e.ctx); err != nil {
		t.Fatal(err)
	}
	if subs, _ := e.subs.ListProject(e.ctx, "proj", false); subs[0].LastError != "" {
		t.Fatalf("last_error = %q after polling resumed", subs[0].LastError)
	}
	if n := len(e.events()); n != 1 {
		t.Fatalf("events after the cooldown = %d, want the comment", n)
	}
}

func TestKindsNotAskedForAreNotEmittedButTheSnapshotMoves(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	res := e.subscribe("AB-1", "status_changed")
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Comments = 3 })
	e.poll()
	if got := e.events(); len(got) != 0 {
		t.Fatalf("a kind not asked for was emitted: %+v", got)
	}
	items, err := e.store.ListSubscriptionItems(e.ctx, res.Subscription.ID)
	if err != nil || len(items) != 1 || !strings.Contains(string(items[0].Snapshot), `"comments":3`) {
		t.Fatalf("snapshot = %+v, %v; want it updated", items, err)
	}
}

func TestV1RoutesNoExternalEvents(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	e.subscribe("AB-1")
	e.mode = domain.OrchestratorModeV1
	e.tickets.Update("AB-1", func(tk *externaltest.Ticket) { tk.Status = "review" })
	e.poll()
	if got := e.events(); len(got) != 0 {
		t.Fatalf("V1 polled: %+v", got)
	}
}

func TestRetentionDeletesOnlyOldDeliveredOrRetiredExternalEvents(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	res := e.subscribe("AB-1")
	target := external.Target{Subscription: res.Subscription}
	apply := func(kind, state string) domain.ExternalEvent {
		t.Helper()
		c := external.Change{Kind: kind, State: state, Summary: "change"}
		if err := e.hub.Apply(e.ctx, externaltest.Name, external.Update{Target: target, Changes: []external.SubjectChange{{Subject: "tickets:AB-1", Change: c}}}); err != nil {
			t.Fatal(err)
		}
		for _, ev := range e.events() {
			if ev.DedupeKey == domain.ExternalDedupeKey("tickets:AB-1", kind, state) {
				return ev
			}
		}
		t.Fatalf("no event for %s", state)
		return domain.ExternalEvent{}
	}
	var old []string
	for i := range 5 {
		ev := apply("commented", "old-"+strconv.Itoa(i))
		if _, err := e.store.MarkExternalEventsDelivered(e.ctx, []string{ev.ID}, e.now); err != nil {
			t.Fatal(err)
		}
		old = append(old, ev.ID)
	}
	pending := apply("commented", "pending")
	e.now = e.now.Add(59 * 24 * time.Hour)
	recent := apply("commented", "recent")
	if _, err := e.store.MarkExternalEventsDelivered(e.ctx, []string{recent.ID}, e.now); err != nil {
		t.Fatal(err)
	}
	e.now = e.now.Add(2 * 24 * time.Hour)

	r := NewRetention(e.store, e.coordinator.Exclusive, nil, nil)
	r.batch = 2
	if err := r.Run(e.ctx, e.projects(), e.now); err != nil {
		t.Fatal(err)
	}
	for _, id := range old {
		if _, ok, _ := e.store.GetExternalEvent(e.ctx, id); ok {
			t.Fatalf("old delivered event %s was kept", id)
		}
	}
	for _, id := range []string{pending.ID, recent.ID} {
		if _, ok, _ := e.store.GetExternalEvent(e.ctx, id); !ok {
			t.Fatalf("event %s was deleted", id)
		}
	}
}

func TestObjectiveChangeWakesOnceAndListsEarlierSubscriptions(t *testing.T) {
	e := newExtFlow(t)
	setObjective := func(text string) {
		t.Helper()
		project, _, err := e.store.GetProject(e.ctx, "proj")
		if err != nil {
			t.Fatal(err)
		}
		project.Config.Identity = &domain.OrchestratorIdentity{Objective: text}
		if err := e.store.UpsertProject(e.ctx, project); err != nil {
			t.Fatal(err)
		}
	}
	health := NewHealthLoop(e.store, e.filter.Handle, func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }, func() time.Time { return e.now }, nil)
	tick := func() {
		t.Helper()
		if err := health.Tick(e.ctx); err != nil {
			t.Fatal(err)
		}
	}
	setObjective("Ship the payments page.")
	tick()
	e.ticket("AB-1", "open")
	old := e.subscribe("AB-1")
	if old.Subscription.ObjectiveID != domain.ObjectiveID("Ship the payments page.") {
		t.Fatalf("objective id = %q", old.Subscription.ObjectiveID)
	}
	if len(e.delivery.sent) != 0 {
		t.Fatalf("the first look at the objective woke the orchestrator")
	}

	setObjective("Keep my review queue clear.")
	tick()
	tick()
	if len(e.delivery.sent) != 1 {
		t.Fatalf("wakes = %d, want one", len(e.delivery.sent))
	}
	msg := e.delivery.sent[0].message
	for _, want := range []string{"Your objective changed.", "Before: Ship the payments page.", "Now: Keep my review queue clear.", old.Subscription.ID, "ao subscribe connectors", "tell the user"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("objective wake is missing %q:\n%s", want, msg)
		}
	}
	e.ticket("AB-2", "open")
	if next := e.subscribe("AB-2"); next.Subscription.ObjectiveID != domain.ObjectiveID("Keep my review queue clear.") {
		t.Fatalf("new subscription objective id = %q", next.Subscription.ObjectiveID)
	}
}

func TestChangesAboutTheUserAreKeptAndWakeWhateverTheSubscriptionAskedFor(t *testing.T) {
	e := newExtFlow(t)
	e.ticket("AB-1", "open")
	res := e.subscribe("AB-1", "status_changed")
	target := external.Target{Subscription: res.Subscription}
	apply := func(c external.Change) {
		t.Helper()
		if err := e.hub.Apply(e.ctx, externaltest.Name, external.Update{Target: target, Changes: []external.SubjectChange{{Subject: "tickets:AB-1", Change: c}}}); err != nil {
			t.Fatal(err)
		}
	}
	apply(external.Change{Kind: "commented", State: "c1", Summary: "new comment"})
	if got := e.events(); len(got) != 0 {
		t.Fatalf("a kind not asked for was kept: %+v", got)
	}
	apply(external.Change{Kind: "commented", State: "c2", Summary: "reply on your comment", AboutViewer: true})
	ev := e.event("tickets.commented")
	if ev.FilterDecision != domain.ReportFilterWake || ev.FilterReason != domain.ExternalReasonAboutYou {
		t.Fatalf("event = %+v, want a wake because it concerns the user", ev)
	}
}
