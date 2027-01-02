package botmention_test

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/botmention"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	sqlitestore "github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type fakeChat struct {
	mu        sync.Mutex
	inFlight  sync.WaitGroup
	together  bool
	t         *testing.T
	store     *sqlitestore.Store
	now       time.Time
	delivered map[domain.SessionID]string
	turns     map[domain.SessionID]string
	replies   []domain.BotReply
	refuse    error
	silent    bool
	locked    chan struct{}
	relayIDs  []string
	replyKeys []string
	working   []string
	unconfirm error
}

func (c *fakeChat) RelaySharedChatTurn(ctx context.Context, id domain.SessionID, text, clientMessageID, _ string) error {
	if c.locked != nil {
		<-c.locked
		ctx = context.WithoutCancel(ctx)
	}
	if c.silent {
		<-ctx.Done()
		return ctx.Err()
	}
	if c.together {
		c.inFlight.Done()
		c.inFlight.Wait()
	}
	if c.refuse != nil {
		return c.refuse
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	conversation, err := c.store.ConversationForSession(ctx, id)
	if err != nil {
		return err
	}
	turn := uuid.NewString()
	c.delivered[id], c.turns[id] = text, turn
	c.relayIDs = append(c.relayIDs, clientMessageID)
	_, err = c.store.AppendUserMessage(ctx, conversation.ID, id, "gen", domain.ConversationMessage{
		ID: uuid.NewString(), Text: text, Origin: domain.MessageOriginAutomation, ClientMessageID: clientMessageID,
	}, turn, c.now)
	return errors.Join(err, c.unconfirm)
}

func (c *fakeChat) RecordBotReply(_ context.Context, _ domain.SessionID, _, key string, reply domain.BotReply) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if reply.Status == domain.BotReplyWorking {
		c.working = append(c.working, key)
		return nil
	}
	c.replyKeys = append(c.replyKeys, key)
	c.replies = append(c.replies, reply)
	return nil
}

func (c *fakeChat) finish(id domain.SessionID, state domain.TurnState, answer string) {
	c.t.Helper()
	ctx := context.Background()
	conversation, err := c.store.ConversationForSession(ctx, id)
	must(c.t, err)
	provider := uuid.NewString()
	must(c.t, c.store.BindTurnToProvider(ctx, c.turns[id], provider, c.now))
	if answer != "" {
		must(c.t, c.store.AppendAssistantDelta(ctx, conversation.ID, uuid.NewString(), provider, answer, uuid.NewString(), c.now))
	}
	must(c.t, c.store.SettleTurn(ctx, conversation.ID, provider, state, "", c.now))
}

type fixture struct {
	store   *sqlitestore.Store
	chat    *fakeChat
	service *botmention.Service
	origin  domain.SessionID
	target  domain.SessionID
	now     time.Time
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	store, err := sqlite.Open(t.TempDir())
	must(t, err)
	t.Cleanup(func() { _ = store.Close() })
	f := &fixture{store: store, now: time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)}
	f.origin = addOrchestrator(t, store, f.now, "app", "Ada")
	f.target = addOrchestrator(t, store, f.now, "web", "Bo")
	f.chat = &fakeChat{t: t, store: store, now: f.now, delivered: map[domain.SessionID]string{}, turns: map[domain.SessionID]string{}}
	f.service = f.newService(0)
	return f
}

func addOrchestrator(t *testing.T, store *sqlitestore.Store, now time.Time, id, name string) domain.SessionID {
	t.Helper()
	ctx := context.Background()
	must(t, store.UpsertProject(ctx, domain.ProjectRecord{
		ID: id, Path: "/repo/" + id, RegisteredAt: now,
		Config: domain.ProjectConfig{Identity: &domain.OrchestratorIdentity{Name: name, Color: "blue"}},
	}))
	session, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: domain.ProjectID(id), Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now,
	})
	must(t, err)
	_, err = store.CreateConversation(ctx, uuid.NewString(), domain.ConversationScopeProject, domain.ProjectID(id), session.ID, now)
	must(t, err)
	must(t, store.ClaimChatControllerGeneration(ctx, session.ID, "gen"))
	return session.ID
}

func (f *fixture) newService(deliveryTimeout time.Duration) *botmention.Service {
	return botmention.New(botmention.Deps{
		Store: f.store, Chat: f.chat, Now: func() time.Time { return f.now }, DeliveryTimeout: deliveryTimeout,
		Mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 },
	})
}

func (f *fixture) share(t *testing.T, id string) {
	t.Helper()
	plan, err := f.service.Prepare(context.Background(), f.origin, id, []botmention.Mention{{ProjectID: "web", Name: "Bo"}})
	must(t, err)
	f.service.Deliver(context.Background(), plan, "@Bo what broke?")
}

func TestMentionIsDeliveredOnceAndAnsweredOnce(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.share(t, "m1")
	if text := f.chat.delivered[f.target]; !strings.HasPrefix(text, "[via Ada] @Bo what broke?") {
		t.Fatalf("delivered %q", text)
	}
	first := f.chat.turns[f.target]
	f.share(t, "m1")
	if f.chat.turns[f.target] != first {
		t.Fatal("a retried send delivered again")
	}
	if f.service.RunPending(ctx); len(f.chat.replies) != 0 {
		t.Fatalf("answered before the turn ended: %+v", f.chat.replies)
	}
	f.chat.finish(f.target, domain.TurnStateCompleted, "The migration.")
	f.service.RunPending(ctx)
	f.service.RunPending(ctx)
	if len(f.chat.replies) != 1 || f.chat.replies[0].Status != domain.BotReplyAnswered || f.chat.replies[0].Text != "The migration." || f.chat.replies[0].Name != "Bo" {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
	origin, _, err := f.store.GetSession(ctx, f.origin)
	must(t, err)
	note, accepted := f.service.UserMessage(ctx, origin)
	if !strings.Contains(note, "Bo: The migration.") {
		t.Fatalf("note = %q", note)
	}
	accepted(true)
	if note, _ := f.service.UserMessage(ctx, origin); note != "" {
		t.Fatalf("reply shared twice: %q", note)
	}
}

func TestUnansweredMentionIsNeverSilent(t *testing.T) {
	for name, end := range map[string]func(*testing.T, *fixture){
		"turn failed":                  func(_ *testing.T, f *fixture) { f.chat.finish(f.target, domain.TurnStateFailed, "") },
		"turn stopped":                 func(_ *testing.T, f *fixture) { f.chat.finish(f.target, domain.TurnStateInterrupted, "") },
		"turn recovered with no reply": func(_ *testing.T, f *fixture) { f.chat.finish(f.target, domain.TurnStateRecovered, "") },
		"bot removed": func(t *testing.T, f *fixture) {
			_, err := f.store.ArchiveProject(context.Background(), "web", f.now)
			must(t, err)
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.share(t, "m1")
			end(t, f)
			f.service.RunPending(context.Background())
			f.service.RunPending(context.Background())
			if len(f.chat.replies) != 1 || f.chat.replies[0].Status != domain.BotReplyFailed {
				t.Fatalf("replies = %+v", f.chat.replies)
			}
		})
	}
	t.Run("silent provider", func(t *testing.T) {
		f := newFixture(t)
		f.chat.silent = true
		f.service = f.newService(50 * time.Millisecond)
		f.share(t, "m1")
		if len(f.chat.replies) != 0 {
			t.Fatalf("settled before the grace period: %+v", f.chat.replies)
		}
		f.now = f.now.Add(time.Hour)
		f.service.RunPending(context.Background())
		if len(f.chat.replies) != 1 || f.chat.replies[0].Reason != domain.BotReplyUnconfirmed {
			t.Fatalf("replies = %+v", f.chat.replies)
		}
	})
	t.Run("delivery refused", func(t *testing.T) {
		f := newFixture(t)
		f.chat.refuse = errors.New("no controller")
		f.share(t, "m1")
		if len(f.chat.replies) != 1 || f.chat.replies[0].Status != domain.BotReplyFailed {
			t.Fatalf("replies = %+v", f.chat.replies)
		}
		origin, _, err := f.store.GetSession(context.Background(), f.origin)
		must(t, err)
		if note, _ := f.service.UserMessage(context.Background(), origin); !strings.Contains(note, "Bo (did not answer): Your message did not reach Bo.") {
			t.Fatalf("origin orchestrator not told: %q", note)
		}
	})
}

func TestTwoChatsReusingAMessageIDDeliverSeparately(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	must(t, f.store.UpsertProject(ctx, domain.ProjectRecord{ID: "docs", Path: "/repo/docs", RegisteredAt: f.now}))
	other, err := f.store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "docs", Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now}, CreatedAt: f.now, UpdatedAt: f.now,
	})
	must(t, err)
	f.share(t, "m1")
	f.origin = other.ID
	f.share(t, "m1")
	if len(f.chat.relayIDs) != 2 || f.chat.relayIDs[0] == f.chat.relayIDs[1] {
		t.Fatalf("relay ids = %v, want two different", f.chat.relayIDs)
	}
}

func TestMentionUsesTheNameTheUserSees(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	project, _, err := f.store.GetProject(ctx, "web")
	must(t, err)
	project.Config.Identity.Name = "Ada"
	must(t, f.store.UpsertProject(ctx, project))
	_, err = f.store.SetProjectIdentity(ctx, "web", domain.OrchestratorIdentityEdit{Name: new("Ada")})
	must(t, err)
	f.share(t, "m1")
	f.chat.finish(f.target, domain.TurnStateCompleted, "Done.")
	f.service.RunPending(ctx)
	if len(f.chat.replies) != 1 || f.chat.replies[0].Name != "Ada-2" {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
}

func TestUnreachableBotRefusesTheWholeMessage(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	refused := func(mention botmention.Mention, want string) {
		t.Helper()
		_, err := f.service.Prepare(ctx, f.origin, "m1", []botmention.Mention{mention})
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("Prepare(%+v) = %v, want %q", mention, err, want)
		}
	}
	refused(botmention.Mention{ProjectID: "app"}, "already is the orchestrator")
	refused(botmention.Mention{ProjectID: "gone", Name: "Cy"}, "Cy was removed")
	project, _, err := f.store.GetProject(ctx, "web")
	must(t, err)
	project.Config.Paused = true
	must(t, f.store.UpsertProject(ctx, project))
	refused(botmention.Mention{ProjectID: "web"}, "Bo is paused")
}

func TestALateDeliveryIsStillAnswered(t *testing.T) {
	f := newFixture(t)
	f.chat.locked = make(chan struct{})
	f.service = f.newService(50 * time.Millisecond)
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.share(t, "m1")
	}()
	select {
	case <-done:
	case <-time.After(time.Minute):
		t.Fatal("delivery waited for the lock past its deadline")
	}
	if len(f.chat.replies) != 0 {
		t.Fatalf("settled at the deadline: %+v", f.chat.replies)
	}
	close(f.chat.locked)
	for delivered := false; !delivered; time.Sleep(10 * time.Millisecond) {
		f.chat.mu.Lock()
		delivered = f.chat.turns[f.target] != ""
		f.chat.mu.Unlock()
	}
	f.chat.finish(f.target, domain.TurnStateCompleted, "Landed late.")
	f.service.RunPending(context.Background())
	if len(f.chat.replies) != 1 || f.chat.replies[0].Text != "Landed late." {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
}

func TestMentionedBotsAreDeliveredAtTheSameTime(t *testing.T) {
	f := newFixture(t)
	other := addOrchestrator(t, f.store, f.now, "docs", "Dee")
	f.chat.together = true
	f.chat.inFlight.Add(2)
	f.service = f.newService(time.Hour)
	plan, err := f.service.Prepare(context.Background(), f.origin, "m1",
		[]botmention.Mention{{ProjectID: "web", Name: "Bo"}, {ProjectID: "docs", Name: "Dee"}})
	must(t, err)
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.service.Deliver(context.Background(), plan, "@Bo @Dee what broke?")
	}()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("each bot waited for the one before it")
	}
	if f.chat.delivered[f.target] == "" || f.chat.delivered[other] == "" || len(f.chat.working) != 2 {
		t.Fatalf("delivered = %q, working = %q", f.chat.delivered, f.chat.working)
	}
}

type stalePoll struct {
	*sqlitestore.Store
	snapshot []domain.BotMention
}

func (s *stalePoll) PendingBotMentions(ctx context.Context) ([]domain.BotMention, error) {
	if snapshot := s.snapshot; snapshot != nil {
		s.snapshot = nil
		return snapshot, nil
	}
	return s.Store.PendingBotMentions(ctx)
}

func TestStalePollKeepsTheFirstOutcome(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	store := &stalePoll{Store: f.store}
	f.service = botmention.New(botmention.Deps{
		Store: store, Chat: f.chat, Now: func() time.Time { return f.now.Add(time.Hour) },
		Mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 },
	})
	f.chat.refuse = context.DeadlineExceeded
	f.share(t, "m1")
	store.snapshot = []domain.BotMention{{
		OriginSessionID: f.origin, OriginProjectID: "app", ClientMessageID: "m1",
		TargetProjectID: "web", TargetSessionID: f.target, TargetName: "Bo", CreatedAt: f.now,
	}}
	f.service.RunPending(ctx)
	if len(f.chat.replies) != 1 {
		t.Fatalf("a stale poll replaced the outcome: %+v", f.chat.replies)
	}
}

type failingInsert struct{ *sqlitestore.Store }

func (failingInsert) InsertBotMention(context.Context, domain.BotMention) (bool, error) {
	return false, errors.New("disk full")
}

func TestUnrecordedMentionIsStillReported(t *testing.T) {
	f := newFixture(t)
	f.service = botmention.New(botmention.Deps{
		Store: failingInsert{f.store}, Chat: f.chat,
		Mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 },
	})
	f.share(t, "m1")
	if len(f.chat.replies) != 1 || f.chat.replies[0].Status != domain.BotReplyFailed {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
	if len(f.chat.delivered) != 0 {
		t.Fatalf("delivered %v", f.chat.delivered)
	}
}

type failingSettle struct {
	*sqlitestore.Store
	failed bool
}

func (s *failingSettle) SettleBotMention(ctx context.Context, m domain.BotMention, state domain.BotMentionState, reply string) error {
	if !s.failed {
		s.failed = true
		return errors.New("disk full")
	}
	return s.Store.SettleBotMention(ctx, m, state, reply)
}

func TestLaterOutcomeAfterAFailedSettleReplacesTheNotice(t *testing.T) {
	f := newFixture(t)
	f.service = botmention.New(botmention.Deps{
		Store: &failingSettle{Store: f.store}, Chat: f.chat, Now: func() time.Time { return f.now },
		Mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 },
	})
	f.share(t, "m1")
	f.chat.finish(f.target, domain.TurnStateFailed, "")
	f.service.RunPending(context.Background())
	f.service.RunPending(context.Background())
	if len(f.chat.replyKeys) != 2 || f.chat.replyKeys[0] != f.chat.replyKeys[1] {
		t.Fatalf("keys = %q", f.chat.replyKeys)
	}
}

type failingTurnLookup struct {
	*sqlitestore.Store
	failing domain.SessionID
}

func (s *failingTurnLookup) BotMentionTurn(ctx context.Context, session domain.SessionID, clientMessageID string) (string, bool, error) {
	if session == s.failing {
		return "", false, errors.New("database is locked")
	}
	return s.Store.BotMentionTurn(ctx, session, clientMessageID)
}

func TestADeliveryErrorAfterTheMessageWasSavedIsFollowed(t *testing.T) {
	f := newFixture(t)
	f.chat.unconfirm = errors.New("connection lost")
	f.share(t, "m1")
	if len(f.chat.replies) != 0 {
		t.Fatalf("reported as not delivered: %+v", f.chat.replies)
	}
	f.chat.finish(f.target, domain.TurnStateFailed, "")
	f.service.RunPending(context.Background())
	if len(f.chat.replies) != 1 || !strings.Contains(f.chat.replies[0].Text, "its turn failed") {
		t.Fatalf("replies = %+v, want the target's own failure", f.chat.replies)
	}
}

func TestADeliveryErrorStaysPendingWhenTheChatCannotBeRead(t *testing.T) {
	f := newFixture(t)
	store := &failingTurnLookup{Store: f.store, failing: f.target}
	f.service = botmention.New(botmention.Deps{
		Store: store, Chat: f.chat, Now: func() time.Time { return f.now },
		Mode: func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 },
	})
	f.chat.refuse = errors.New("no controller")
	f.share(t, "m1")
	if len(f.chat.replies) != 0 {
		t.Fatalf("settled without knowing whether the message was saved: %+v", f.chat.replies)
	}
	store.failing = ""
	f.now = f.now.Add(time.Hour)
	f.service.RunPending(context.Background())
	if len(f.chat.replies) != 1 || f.chat.replies[0].Status != domain.BotReplyFailed {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
}

func TestProgressNoticesFollowTheBot(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.share(t, "m1")
	setActivity := func(state domain.ActivityState) {
		session, _, err := f.store.GetSession(ctx, f.target)
		must(t, err)
		session.Activity.State = state
		must(t, f.store.UpdateSession(ctx, session))
		f.service.RunPending(ctx)
		f.service.RunPending(ctx)
	}
	setActivity(domain.ActivityWaitingInput)
	setActivity(domain.ActivityActive)
	f.chat.finish(f.target, domain.TurnStateCompleted, "Done.")
	f.service.RunPending(ctx)

	base := "app-1:m1:web:"
	if want := []string{base + "working", base + "needs_input"}; !slices.Equal(f.chat.working, want) {
		t.Fatalf("working notices = %q, want %q", f.chat.working, want)
	}
	if want := []string{base + "needs_input", base + "final"}; !slices.Equal(f.chat.replyKeys, want) {
		t.Fatalf("notices = %q, want %q", f.chat.replyKeys, want)
	}
}

func TestAnExitedBotIsNotLeftWorking(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.share(t, "m1")
	exitedSince := func(at time.Time) {
		session, _, err := f.store.GetSession(ctx, f.target)
		must(t, err)
		session.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: at}
		must(t, f.store.UpdateSession(ctx, session))
		f.service.RunPending(ctx)
	}
	exitedSince(f.now)
	if len(f.chat.replyKeys) != 0 {
		t.Fatalf("notices = %q, want none during the grace period", f.chat.replyKeys)
	}
	exitedSince(f.now.Add(-time.Hour))
	if want := []string{"app-1:m1:web:final"}; !slices.Equal(f.chat.replyKeys, want) {
		t.Fatalf("notices = %q, want %q", f.chat.replyKeys, want)
	}
}

func TestABotExitedBeforeARestartGetsTimeToComeBack(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.share(t, "m1")
	session, _, err := f.store.GetSession(ctx, f.target)
	must(t, err)
	session.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: f.now.Add(-time.Hour)}
	must(t, f.store.UpdateSession(ctx, session))
	run, stop := context.WithCancel(ctx)
	done := f.service.Start(run)
	f.service.RunPending(ctx)
	stop()
	<-done
	if len(f.chat.replyKeys) != 0 {
		t.Fatalf("notices = %q, want none right after the daemon started", f.chat.replyKeys)
	}
}

func TestAnOldMentionIsCheckedLessOftenAndThenGivenUp(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.share(t, "m1")
	if recent := f.service.RunPending(ctx); recent != 1 {
		t.Fatalf("recent = %d, want 1", recent)
	}
	f.now = f.now.Add(time.Hour)
	if recent := f.service.RunPending(ctx); recent != 0 || len(f.chat.replies) != 0 {
		t.Fatalf("recent = %d, replies = %+v, want a slow check and no notice", recent, f.chat.replies)
	}
	f.now = f.now.Add(7 * 24 * time.Hour)
	f.service.RunPending(ctx)
	if len(f.chat.replies) != 1 || f.chat.replies[0].Status != domain.BotReplyFailed {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
}

func TestARecoveredTurnStillGivesItsAnswer(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.share(t, "m1")
	f.chat.finish(f.target, domain.TurnStateRecovered, "Found it before the restart.")
	f.service.RunPending(ctx)
	if len(f.chat.replies) != 1 || f.chat.replies[0].Status != domain.BotReplyAnswered || f.chat.replies[0].Text != "Found it before the restart." {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
}

func (f *fixture) shareCloud(t *testing.T, id string) {
	t.Helper()
	plan, err := f.service.Prepare(context.Background(), f.origin, id, []botmention.Mention{
		{ProjectID: "cloud", Name: "Cy", CloudOrgID: "org", CloudSessionID: "cloud-1"},
	})
	must(t, err)
	if !strings.Contains(plan.OriginNote, "The user mentioned Cy") {
		t.Fatalf("note = %q", plan.OriginNote)
	}
	f.service.Deliver(context.Background(), plan, "@Cy what broke?")
}

func TestCloudMentionIsFollowedByTheAppAndSettledOnce(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.shareCloud(t, "m1")
	f.shareCloud(t, "m1")
	pending, err := f.service.PendingCloud(ctx)
	must(t, err)
	if len(f.chat.delivered) != 0 || len(pending) != 1 || pending[0].TargetSessionID != "cloud-1" || pending[0].CloudSequence != 0 {
		t.Fatalf("delivered %v, pending %+v", f.chat.delivered, pending)
	}
	record := func(outcome botmention.CloudOutcome) {
		t.Helper()
		must(t, f.service.RecordCloud(ctx, f.origin, "m1", "cloud", outcome))
	}
	record(botmention.CloudOutcome{Status: domain.BotReplyWorking, Sequence: 7})
	f.now = f.now.Add(time.Hour)
	f.service.RunPending(ctx)
	if pending, err = f.service.PendingCloud(ctx); err != nil || len(pending) != 1 || pending[0].CloudSequence != 7 {
		t.Fatalf("pending after delivery = %+v, %v", pending, err)
	}
	record(botmention.CloudOutcome{Status: domain.BotReplyNeedsInput})
	record(botmention.CloudOutcome{Status: domain.BotReplyNeedsInput})
	record(botmention.CloudOutcome{Status: domain.BotReplyAnswered, Text: "The migration."})
	record(botmention.CloudOutcome{Status: domain.BotReplyAnswered, Text: "Again."})
	record(botmention.CloudOutcome{Status: domain.BotReplyFailed})
	if len(f.chat.replies) != 2 || f.chat.replies[0].Status != domain.BotReplyNeedsInput ||
		f.chat.replies[1].Text != "The migration." || f.chat.replies[1].CloudOrgID != "org" {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
	origin, _, err := f.store.GetSession(ctx, f.origin)
	must(t, err)
	if note, _ := f.service.UserMessage(ctx, origin); !strings.Contains(note, "Cy: The migration.") {
		t.Fatalf("note = %q", note)
	}
}

func TestCloudMentionTheAppNeverDeliveredIsReported(t *testing.T) {
	f := newFixture(t)
	f.shareCloud(t, "m1")
	f.service.RunPending(context.Background())
	if len(f.chat.replies) != 0 {
		t.Fatalf("settled before the grace period: %+v", f.chat.replies)
	}
	f.now = f.now.Add(2 * time.Minute)
	f.service.RunPending(context.Background())
	if len(f.chat.replies) != 1 || f.chat.replies[0].Reason != domain.BotReplyUnconfirmed {
		t.Fatalf("replies = %+v", f.chat.replies)
	}
}

func TestCloudDeliveryConfirmedDuringTheTimeoutCheckStaysPending(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.shareCloud(t, "m1")
	f.now = f.now.Add(2 * time.Minute)
	confirm := true
	service := botmention.New(botmention.Deps{
		Store: f.store, Chat: f.chat, Now: func() time.Time {
			if confirm {
				confirm = false
				must(t, f.service.RecordCloud(ctx, f.origin, "m1", "cloud", botmention.CloudOutcome{Status: domain.BotReplyWorking, Sequence: 7}))
			}
			return f.now
		},
	})
	service.RunPending(ctx)
	if pending, err := service.PendingCloud(ctx); err != nil || len(pending) != 1 || pending[0].CloudSequence != 7 {
		t.Fatalf("pending = %+v, %v", pending, err)
	}
}
