package report

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// botInboxStore adds bots to the coordinator test store.
type botInboxStore struct {
	*coordinatorStore
	bots     map[domain.BotID]domain.Bot
	restored []domain.SessionID
}

func (s *botInboxStore) GetBot(_ context.Context, id domain.BotID) (domain.Bot, bool, error) {
	bot, ok := s.bots[id]
	return bot, ok, nil
}

func (s *botInboxStore) ListSessionsByBot(_ context.Context, id domain.BotID) ([]domain.SessionRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []domain.SessionRecord
	for _, rec := range s.sessions {
		if rec.BotID == id {
			out = append(out, rec)
		}
	}
	return out, nil
}

func (s *botInboxStore) restore(_ context.Context, id domain.SessionID) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.restored = append(s.restored, id)
	for i := range s.sessions {
		if s.sessions[i].ID == id {
			s.sessions[i].IsTerminated = false
		}
	}
	return nil
}

func newBotInboxStore(now time.Time) *botInboxStore {
	return &botInboxStore{
		coordinatorStore: newCoordinatorStore(now),
		bots:             map[domain.BotID]domain.Bot{"b": {ID: "b", HomeSessionID: "home"}},
	}
}

func botHome() domain.SessionRecord {
	return domain.SessionRecord{ID: "home", BotID: "b", Kind: domain.KindBot, Mode: domain.SessionModeChat}
}

func botWorker(id domain.SessionID, state domain.ActivityState, at time.Time) domain.SessionRecord {
	return domain.SessionRecord{ID: id, BotID: "b", Kind: domain.KindWorker, Activity: domain.Activity{State: state, LastActivityAt: at}}
}

func botDoneAt(id string, worker domain.SessionID, created time.Time, note string) domain.ReportRecord {
	rec := doneAt(id, worker, created, note)
	rec.Recipient = domain.BotReportRecipient("b")
	return rec
}

func newBotCoordinator(store *botInboxStore, delivery *coordinatorDelivery, now *time.Time) *Coordinator {
	return NewCoordinator(CoordinatorDeps{
		Store: store,
		Inbox: Inboxes{
			domain.ReportRecipientProject: ProjectInbox{Sessions: store},
			domain.ReportRecipientBot:     BotInbox{Store: store, Restore: store.restore},
		},
		Delivery:   delivery,
		Now:        func() time.Time { return *now },
		RetryDelay: time.Second,
	})
}

// A bot starts two workers and ends its turn. It is woken once, when both are
// done, in a home session restored to take the reports. A busy worker of a
// project does not hold the bot's batch.
func TestBotReportsWakeTheHomeOnceWhenItsWorkersAreDone(t *testing.T) {
	start := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	now := start
	store := newBotInboxStore(start)
	delivery := &coordinatorDelivery{}
	c := newBotCoordinator(store, delivery, &now)
	home := botHome()
	home.IsTerminated = true
	store.setSessions(home,
		botWorker("bw1", domain.ActivityIdle, start),
		botWorker("bw2", domain.ActivityActive, start),
		earlyOrchestrator(), earlyWorker("pw", domain.ActivityActive, start))

	store.add(botDoneAt("done-1", "bw1", start, "first finished"))
	now = start.Add(time.Minute)
	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := delivery.submitted(); len(got) != 0 {
		t.Fatalf("submitted while bw2 still works: %#v", got)
	}

	store.add(botDoneAt("done-2", "bw2", now, "second finished"))
	store.setSessions(home,
		botWorker("bw1", domain.ActivityIdle, start),
		botWorker("bw2", domain.ActivityIdle, now),
		earlyOrchestrator(), earlyWorker("pw", domain.ActivityActive, start))
	now = now.Add(domain.ReportEarlyFlushDebounce)
	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	// The stopped home starts outside the coordinator's lock, and the batch
	// goes out on the next pass.
	if got := delivery.submitted(); len(got) != 0 {
		t.Fatalf("submitted before the home started: %#v", got)
	}
	c.starts.Wait()
	now = now.Add(time.Second)
	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := delivery.submitted()
	if len(got) != 1 || got[0].target != "home" {
		t.Fatalf("submissions = %#v, want one to the bot home", got)
	}
	if !strings.Contains(got[0].message, "first finished") || !strings.Contains(got[0].message, "second finished") {
		t.Fatalf("message = %q, want both reports", got[0].message)
	}
	if strings.Contains(got[0].message, "ao://sessions/") {
		t.Fatalf("message = %q, bot sessions have no project link", got[0].message)
	}
	if len(store.restored) != 1 || store.restored[0] != "home" {
		t.Fatalf("restored = %v, want the stopped home once", store.restored)
	}
}

// Reports for a deleted bot can never be delivered. They fail instead of
// staying the earliest due work and holding up a project's reports.
func TestBotReportsFailWhenTheBotIsGone(t *testing.T) {
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	store := newBotInboxStore(now)
	delete(store.bots, "b")
	delivery := &coordinatorDelivery{}
	c := newBotCoordinator(store, delivery, &now)
	store.setSessions(earlyOrchestrator(), botWorker("bw1", domain.ActivityIdle, now))
	orphan := reportAt("orphan", "bw1", now, now, "decision")
	orphan.State, orphan.Recipient = domain.ReportNeedsInput, domain.BotReportRecipient("b")
	project := reportAt("project", "pw", now, now.Add(time.Second), "project decision")
	project.State = domain.ReportNeedsInput
	store.add(orphan, project)

	now = now.Add(time.Second)
	if _, err := c.RunDue(context.Background()); !errors.Is(err, ErrRecipientGone) {
		t.Fatalf("err = %v, want the bot reported gone", err)
	}
	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	if store.reports[0].DeliveryState != domain.ReportFailed {
		t.Fatalf("bot report = %s, want failed", store.reports[0].DeliveryState)
	}
	got := delivery.submitted()
	if len(got) != 1 || got[0].target != "orch" || !strings.Contains(got[0].message, "project decision") {
		t.Fatalf("submissions = %#v, want the project report delivered", got)
	}
}

// The user's message to the bot carries the bot's pending reports, and only
// the bot's.
func TestBotHomePiggybacksOnlyBotReports(t *testing.T) {
	now := time.Date(2026, 12, 7, 11, 0, 0, 0, time.UTC)
	store := newBotInboxStore(now)
	c := newBotCoordinator(store, &coordinatorDelivery{}, &now)
	store.setSessions(botHome(), earlyOrchestrator())
	bot := reportAt("bot", "bw1", now, now.Add(time.Hour), "bot checkpoint")
	bot.Recipient = domain.BotReportRecipient("b")
	store.add(bot, reportAt("project", "pw", now, now.Add(time.Hour), "project checkpoint"))

	batch, err := c.PreparePiggyback(context.Background(), "home")
	if err != nil {
		t.Fatal(err)
	}
	if len(batch.Reports) != 1 || batch.Reports[0].ID != "bot" || batch.Recipient != domain.BotReportRecipient("b") {
		t.Fatalf("piggyback = %+v, want only the bot report", batch)
	}
}

func TestReportAttributionNamesBotWorkersWithoutALink(t *testing.T) {
	named := reportAttribution(domain.ReportRecord{SessionID: "bw-1", Recipient: "bot:b", SessionDisplayName: "Fix [login]"})
	if named != "Fix [login] (bw-1)" {
		t.Fatalf("named = %q", named)
	}
	if bare := reportAttribution(domain.ReportRecord{SessionID: "bw-1", Recipient: "bot:b"}); bare != "bw-1" {
		t.Fatalf("bare = %q", bare)
	}
}

// A report that falls due while its bot is being deleted waits: restoring the
// home would bring back the session the delete is ending.
func TestBotInboxDoesNotRestoreAHomeBeingDeleted(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	store := newBotInboxStore(now)
	home := botHome()
	home.IsTerminated = true
	store.setSessions(home)
	inbox := BotInbox{Store: store, Restore: store.restore, Deleting: func(id domain.BotID) bool { return id == "b" }}

	if _, ok, err := inbox.Target(context.Background(), domain.BotReportRecipient("b")); ok || err != nil {
		t.Fatalf("target ok=%v err=%v, want the batch to wait", ok, err)
	}
	if _, ready, err := inbox.Workers(context.Background(), domain.BotReportRecipient("b")); ready || err != nil {
		t.Fatalf("workers ready=%v err=%v, want no early flush", ready, err)
	}
	if len(store.restored) != 0 {
		t.Fatalf("restored %v while the bot is being deleted", store.restored)
	}
}

// A bot home that keeps failing to start backs its batch off, so a project's
// reports that fall due later still go out.
func TestUnavailableBotHomeDoesNotHoldUpOtherReports(t *testing.T) {
	now := time.Date(2026, 12, 7, 13, 0, 0, 0, time.UTC)
	store := newBotInboxStore(now)
	delivery := &coordinatorDelivery{}
	c := NewCoordinator(CoordinatorDeps{
		Store: store,
		Inbox: Inboxes{
			domain.ReportRecipientProject: ProjectInbox{Sessions: store},
			domain.ReportRecipientBot: BotInbox{Store: store, Restore: func(context.Context, domain.SessionID) error {
				return errors.New("harness missing")
			}},
		},
		Delivery: delivery, Now: func() time.Time { return now }, RetryDelay: time.Second,
	})
	home := botHome()
	home.IsTerminated = true
	store.setSessions(home, earlyOrchestrator())
	bot := reportAt("bot", "bw1", now, now, "bot decision")
	bot.State, bot.Recipient = domain.ReportNeedsInput, domain.BotReportRecipient("b")
	project := reportAt("project", "pw", now, now.Add(time.Second), "project decision")
	project.State = domain.ReportNeedsInput
	store.add(bot, project)

	now = now.Add(time.Second)
	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := delivery.submitted()
	if len(got) != 1 || got[0].target != "orch" || !strings.Contains(got[0].message, "project decision") {
		t.Fatalf("submissions = %#v, want the project report delivered", got)
	}
	// The failed start is reported on the next pass and backs the batch off.
	c.starts.Wait()
	now = now.Add(time.Second)
	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	bot = store.reports[0]
	if bot.DeliveryState != domain.ReportPending || !strings.Contains(bot.LastError, "harness missing") || !bot.AvailableAt.Equal(now.Add(OrchestratorBusyRetry)) {
		t.Fatalf("bot report = %s (%q) at %v, want pending with the reason, retried in %v", bot.DeliveryState, bot.LastError, bot.AvailableAt, OrchestratorBusyRetry)
	}
}

// Starting a stopped home must not hold the coordinator's lock: a user's
// message to another session, which may carry reports, would wait on it.
func TestBotHomeStartsWithoutHoldingTheCoordinator(t *testing.T) {
	now := time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC)
	store := newBotInboxStore(now)
	release := make(chan struct{})
	started := make(chan struct{})
	c := NewCoordinator(CoordinatorDeps{
		Store: store,
		Inbox: Inboxes{
			domain.ReportRecipientProject: ProjectInbox{Sessions: store},
			domain.ReportRecipientBot: BotInbox{Store: store, Restore: func(ctx context.Context, id domain.SessionID) error {
				close(started)
				<-release
				return store.restore(ctx, id)
			}},
		},
		Delivery: &coordinatorDelivery{}, Now: func() time.Time { return now }, RetryDelay: time.Second,
	})
	home := botHome()
	home.IsTerminated = true
	store.setSessions(home, earlyOrchestrator())
	bot := reportAt("bot", "bw1", now, now, "bot decision")
	bot.State, bot.Recipient = domain.ReportNeedsInput, domain.BotReportRecipient("b")
	store.add(bot, reportAt("project", "pw", now, now.Add(time.Hour), "project checkpoint"))

	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	<-started
	done := make(chan error, 1)
	go func() {
		_, err := c.PreparePiggyback(context.Background(), "orch")
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("piggyback waited for the bot home to start")
	}
	close(release)
	c.starts.Wait()
}

// A delete that starts while a report restores the home skips the home as
// stopped. The inbox then ends the home itself instead of delivering to it.
func TestBotInboxEndsAHomeRestoredWhileItsBotWasDeleted(t *testing.T) {
	now := time.Date(2026, 12, 7, 14, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name     string
		delete   func(*botInboxStore, *bool)
		wantGone bool
	}{
		{"bot deleted", func(s *botInboxStore, _ *bool) { delete(s.bots, "b") }, true},
		{"delete running", func(_ *botInboxStore, deleting *bool) { *deleting = true }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := newBotInboxStore(now)
			home := botHome()
			home.IsTerminated = true
			store.setSessions(home)
			deleting := false
			var killed []domain.SessionID
			inbox := BotInbox{
				Store: store,
				Restore: func(ctx context.Context, id domain.SessionID) error {
					tc.delete(store, &deleting)
					return store.restore(ctx, id)
				},
				Kill:     func(_ context.Context, id domain.SessionID) error { killed = append(killed, id); return nil },
				Deleting: func(domain.BotID) bool { return deleting },
			}
			if err := inbox.Start(context.Background(), domain.BotReportRecipient("b")); err != nil {
				t.Fatal(err)
			}
			if len(killed) != 1 || killed[0] != "home" {
				t.Fatalf("killed = %v, want the restored home ended", killed)
			}
			_, ok, err := inbox.Target(context.Background(), domain.BotReportRecipient("b"))
			if ok || errors.Is(err, ErrRecipientGone) != tc.wantGone || (!tc.wantGone && err != nil) {
				t.Fatalf("target ok=%v err=%v, want no target (gone=%v)", ok, err, tc.wantGone)
			}
		})
	}
}

// A message to the home of a bot being deleted carries no reports: they wait
// like the coordinator's own delivery does.
func TestBotHomePiggybackWaitsWhileTheBotIsDeleted(t *testing.T) {
	deleting := true
	inbox := BotInbox{Deleting: func(domain.BotID) bool { return deleting }}
	if r, ok := inbox.RecipientFor(botHome()); ok {
		t.Fatalf("recipient = %q while the bot is being deleted, want none", r)
	}
	deleting = false
	if r, ok := inbox.RecipientFor(botHome()); !ok || r != domain.BotReportRecipient("b") {
		t.Fatalf("recipient = %q, %v; want the bot", r, ok)
	}
}

// A bot home that keeps failing to start is a failure, not a wait: its batch
// ends at the usual expiry instead of retrying forever.
func TestBotHomeThatNeverStartsExpiresItsBatch(t *testing.T) {
	now := time.Date(2026, 12, 7, 16, 0, 0, 0, time.UTC)
	store := newBotInboxStore(now)
	c := NewCoordinator(CoordinatorDeps{
		Store: store,
		Inbox: Inboxes{domain.ReportRecipientBot: BotInbox{Store: store, Restore: func(context.Context, domain.SessionID) error {
			return errors.New("harness missing")
		}}},
		Delivery: &coordinatorDelivery{}, Now: func() time.Time { return now }, RetryDelay: time.Second,
	})
	home := botHome()
	home.IsTerminated = true
	store.setSessions(home)
	bot := reportAt("bot", "bw1", now, now, "bot decision")
	bot.State, bot.Recipient = domain.ReportNeedsInput, domain.BotReportRecipient("b")
	store.add(bot)

	if _, err := c.RunDue(context.Background()); err != nil {
		t.Fatal(err)
	}
	c.starts.Wait()
	now = now.Add(DefaultReportExpiry)
	_, _ = c.RunDue(context.Background())
	if store.reports[0].DeliveryState != domain.ReportFailed {
		t.Fatalf("state = %s (%q), want failed at expiry", store.reports[0].DeliveryState, store.reports[0].LastError)
	}
}
