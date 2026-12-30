package daemon

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type reportDeliverySession struct {
	sentID      domain.SessionID
	sentMessage string
	sentKey     string
	interrupted domain.SessionID
	sendErr     error
	turnID      string
}

func TestSessionStopTurnRoutesByMode(t *testing.T) {
	for _, tc := range []struct {
		mode    domain.SessionMode
		wantTUI bool
	}{
		{domain.SessionModeTUI, true},
		{domain.SessionModeChat, false},
	} {
		t.Run(string(tc.mode), func(t *testing.T) {
			sessions := &fakeSessionLifecycle{}
			svc := sessionConversationService{
				Service:  chatsvc.New(chatsvc.Options{Sessions: reportDeliveryStore{rec: domain.SessionRecord{ID: "ao-1", Mode: tc.mode}}}),
				sessions: sessions,
			}
			err := svc.StopTurn(context.Background(), "ao-1")
			if tc.wantTUI {
				if err != nil || sessions.interrupted != "ao-1" {
					t.Fatalf("TUI interrupt = %v, routed to %q", err, sessions.interrupted)
				}
			} else if !errors.Is(err, chatsvc.ErrNoController) || sessions.interrupted != "" {
				t.Fatalf("Chat interrupt = %v, TUI routed to %q", err, sessions.interrupted)
			}
		})
	}
}

func TestSessionStopTurnReportsTUIRefusals(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code string
	}{
		{sessionmanager.ErrTerminated, "SESSION_TERMINATED"},
		{sessionmanager.ErrNoActiveTurn, "SESSION_NO_ACTIVE_TURN"},
		{sessionmanager.ErrInterruptUnsupported, "SESSION_INTERRUPT_UNAVAILABLE"},
		{sessionmanager.ErrTurnStopPending, "SESSION_TURN_STOP_PENDING"},
		{sessionmanager.ErrOperationInProgress, "SESSION_OPERATION_IN_PROGRESS"},
		{sessionmanager.ErrComposerBusy, "SESSION_COMPOSER_BUSY"},
	} {
		sessions := &fakeSessionLifecycle{interruptErr: tc.err}
		svc := sessionConversationService{
			Service:  chatsvc.New(chatsvc.Options{Sessions: reportDeliveryStore{rec: domain.SessionRecord{ID: "ao-1", Mode: domain.SessionModeTUI}}}),
			sessions: sessions,
		}
		err := svc.StopTurn(context.Background(), "ao-1")
		var api *apierr.Error
		if !errors.As(err, &api) || api.Code != tc.code {
			t.Fatalf("TUI refusal = %v, want %s", err, tc.code)
		}
	}
}

func (s *reportDeliverySession) SendSemantic(_ context.Context, id domain.SessionID, message, key string) (string, error) {
	s.sentID, s.sentMessage, s.sentKey = id, message, key
	if s.sendErr != nil {
		return "", s.sendErr
	}
	return s.turnID, nil
}

func (s *reportDeliverySession) InterruptTUI(_ context.Context, id domain.SessionID) error {
	s.interrupted = id
	return nil
}

type reportDeliveryStore struct{ rec domain.SessionRecord }

func (s reportDeliveryStore) GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error) {
	return s.rec, true, nil
}

func TestReportSemanticDeliveryUsesAcceptedTUIBoundary(t *testing.T) {
	sessions := &reportDeliverySession{turnID: "turn-7"}
	delivery := reportSemanticDelivery{
		sessions: sessions,
		store: reportDeliveryStore{rec: domain.SessionRecord{
			ID: "ao-1", Mode: domain.SessionModeTUI,
		}},
	}
	turnID, err := delivery.Submit(context.Background(), "ao-1", "report context", "report-batch:abc123")
	if err != nil {
		t.Fatal(err)
	}
	if turnID != "turn-7" {
		t.Fatalf("turn id = %q, want the accepted turn", turnID)
	}
	if sessions.sentID != "ao-1" || sessions.sentMessage != "report context" || sessions.sentKey != "report-batch:abc123" {
		t.Fatalf("semantic send = %+v", sessions)
	}
	if err := delivery.Interrupt(context.Background(), "ao-1"); err != nil {
		t.Fatal(err)
	}
	if sessions.interrupted != "ao-1" {
		t.Fatalf("interrupted = %q", sessions.interrupted)
	}
}

func TestReportSemanticDeliveryDefersWhileTerminalNeedsUser(t *testing.T) {
	sessions := &reportDeliverySession{}
	delivery := reportSemanticDelivery{sessions: sessions}
	for _, refusal := range []error{sessionmanager.ErrComposerBusy, sessionmanager.ErrAwaitingDecision} {
		sessions.sendErr = fmt.Errorf("send ao-1: %w", refusal)
		_, err := delivery.Submit(t.Context(), "ao-1", "report context", "report-batch:abc123")
		if !errors.Is(err, reportsvc.ErrOrchestratorBusy) || !errors.Is(err, refusal) {
			t.Fatalf("Submit error = %v, want ErrOrchestratorBusy wrapping %v", err, refusal)
		}
	}

	sessions.sendErr = sessionmanager.ErrTerminated
	if _, err := delivery.Submit(context.Background(), "ao-1", "report context", "report-batch:abc123"); errors.Is(err, reportsvc.ErrOrchestratorBusy) {
		t.Fatalf("Submit error = %v, want other failures left as they are", err)
	}
}

func TestReportSemanticDeliveryMarksPromptSubmissionUnobservedAsUnacknowledged(t *testing.T) {
	sessions := &reportDeliverySession{sendErr: fmt.Errorf("send ao-1: %w", sessionmanager.ErrPromptSubmissionUnobserved)}
	delivery := reportSemanticDelivery{sessions: sessions}
	_, err := delivery.Submit(context.Background(), "ao-1", "report context", "report-batch:abc123")
	if !errors.Is(err, reportsvc.ErrUnacknowledgedDelivery) || !errors.Is(err, sessionmanager.ErrPromptSubmissionUnobserved) {
		t.Fatalf("Submit error = %v, want ErrUnacknowledgedDelivery wrapping ErrPromptSubmissionUnobserved", err)
	}
}

func TestReportSemanticDeliveryMarksAHarnessWithoutAcceptanceAsUnsupported(t *testing.T) {
	sessions := &reportDeliverySession{sendErr: sessionmanager.ErrSemanticAcceptanceUnsupported}
	delivery := reportSemanticDelivery{sessions: sessions}
	if _, err := delivery.Submit(context.Background(), "ao-1", "report context", "report-batch:abc123"); !errors.Is(err, reportsvc.ErrReportDeliveryModeUnsupported) {
		t.Fatalf("Submit error = %v, want ErrReportDeliveryModeUnsupported", err)
	}

	sessions.sendErr = fmt.Errorf("%w: %w", sessionmanager.ErrSemanticAcceptanceUnsupported, sessionmanager.ErrPromptSubmissionUnobserved)
	if _, err := delivery.Submit(context.Background(), "ao-1", "report context", "report-batch:abc123"); errors.Is(err, reportsvc.ErrReportDeliveryModeUnsupported) {
		t.Fatalf("Submit error = %v, want an unobserved prompt left as unacknowledged", err)
	}
}

type rewordingComposer struct{ wakes []reportsvc.Wake }

func (c *rewordingComposer) ComposeWake(_ context.Context, in reportsvc.WakeInput) (reportsvc.Wake, bool) {
	key := fmt.Sprintf("wk_%d", len(c.wakes))
	return reportsvc.Wake{Key: key, Text: "Wake key: " + key + "\n" + in.Batch.Render(), Input: in}, true
}

func (c *rewordingComposer) WakeDelivered(_ context.Context, w reportsvc.Wake, _ domain.SessionID, turnID string) {
	w.Text = turnID
	c.wakes = append(c.wakes, w)
}

func (*rewordingComposer) SubagentNote(context.Context) string { return "" }

type lostAcknowledgementStore struct {
	*sqlite.Store
	lost    bool
	failErr error
}

func (s *lostAcknowledgementStore) FailReportBatch(ctx context.Context, project domain.ProjectID, token string, at time.Time, reason string) (int, error) {
	if s.failErr != nil {
		return 0, s.failErr
	}
	return s.Store.FailReportBatch(ctx, project, token, at, reason)
}

func (s *lostAcknowledgementStore) AcknowledgeReportBatch(ctx context.Context, project domain.ProjectID, token string, at time.Time, turnID string) (int, error) {
	if !s.lost {
		s.lost = true
		return 0, errors.New("daemon stopped")
	}
	return s.Store.AcknowledgeReportBatch(ctx, project, token, at, turnID)
}

type rewordedDelivery struct {
	t           *testing.T
	ctx         context.Context
	st          *sqlite.Store
	chat        *chatsvc.Service
	composer    *rewordingComposer
	coordinator *reportsvc.Coordinator
	health      *orchestratorevent.HealthLoop
	worker      domain.SessionID
	recipient   domain.SessionID
	answers     string
	acks        *lostAcknowledgementStore
	sessions    *slowSendSession
	now         time.Time
}

// slowSendSession runs sent between the chat taking a wake and the sender hearing about it.
type slowSendSession struct {
	reportSemanticSession
	sent func()
}

func (s *slowSendSession) SendSemantic(ctx context.Context, id domain.SessionID, message, key string) (string, error) {
	turnID, err := s.reportSemanticSession.SendSemantic(ctx, id, message, key)
	if s.sent != nil {
		s.sent()
	}
	return turnID, err
}

// newRewordedDelivery has a sleeping orchestrator, so the chat queues each wake, and loses the first acknowledgement.
func newRewordedDelivery(t *testing.T) *rewordedDelivery {
	t.Helper()
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	now := time.Now().UTC()
	d := &rewordedDelivery{t: t, ctx: ctx, st: st, composer: &rewordingComposer{}, now: now}
	if err := st.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	session := func(kind domain.SessionKind) domain.SessionRecord {
		rec, err := st.CreateSession(ctx, domain.SessionRecord{
			ProjectID: "proj", Kind: kind, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
			Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, CreatedAt: now, UpdatedAt: now,
		})
		if err != nil {
			t.Fatal(err)
		}
		return rec
	}
	orchestrator := session(domain.KindOrchestrator)
	d.worker, d.recipient = session(domain.KindWorker).ID, orchestrator.ID
	if ok, err := st.SetSessionHibernated(ctx, orchestrator.ID, orchestrator.Revision, &now); err != nil || !ok {
		t.Fatalf("hibernate = %v, err = %v", ok, err)
	}
	if _, err := st.CreateConversation(ctx, "conversation", domain.ConversationScopeProject, "proj", orchestrator.ID, now); err != nil {
		t.Fatal(err)
	}
	d.chat = chatsvc.New(chatsvc.Options{Store: st, Sessions: st, NewID: uuid.NewString})
	asleep := make(chan struct{})
	t.Cleanup(func() { close(asleep) })
	d.chat.SetWakeCallback(func(context.Context, domain.SessionID) error {
		<-asleep
		return context.Canceled
	})
	manager := sessionmanager.New(sessionmanager.Deps{Store: st, Chat: chatLauncher{svc: d.chat}})
	clock := func() time.Time { return d.now }
	d.acks, d.sessions = &lostAcknowledgementStore{Store: st}, &slowSendSession{reportSemanticSession: manager}
	d.coordinator = reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{
		Store: d.acks, Now: clock,
		Delivery: reportSemanticDelivery{chat: d.chat, sessions: d.sessions, store: st},
	})
	d.coordinator.SetWakeComposer(d.composer)
	filter := orchestratorevent.NewFilter(st, d.coordinator, clock)
	v2 := func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }
	d.health = orchestratorevent.NewHealthLoop(st, filter.Handle, v2, clock, nil)
	return d
}

func (d *rewordedDelivery) report(id string, state domain.ReportState, reason string) {
	d.t.Helper()
	d.now = d.now.Add(time.Second)
	rec := domain.ReportRecord{
		ID: id, SessionID: d.worker, ProjectID: "proj", State: state, Note: "note of " + id,
		CreatedAt: d.now, AvailableAt: d.now, DeliveryState: domain.ReportPending, RepeatCount: 1, FollowUpID: d.answers,
	}
	if state == domain.ReportDone {
		rec.SettlementDeadline = d.now
	}
	if _, err := d.st.CreateReport(d.ctx, rec); err != nil {
		d.t.Fatal(err)
	}
	if reason == "" {
		return
	}
	if ok, err := d.st.SetReportFilterDecision(d.ctx, id, domain.ReportFilterRideAlong, reason, domain.ReportHeldUntil); err != nil || !ok {
		d.t.Fatalf("hold %s = %v, err = %v", id, ok, err)
	}
}

func (d *rewordedDelivery) watch(state domain.ReportState) {
	d.t.Helper()
	if _, err := d.st.CreateOrchestratorFollowUp(d.ctx, domain.OrchestratorFollowUp{
		ID: "watch", ProjectID: "proj", Kind: domain.FollowUpEventWatch, TargetSessionID: d.worker, MatchState: string(state),
		Instruction: "look at it", CreatedAt: d.now, DueAt: d.now.Add(24 * time.Hour),
	}); err != nil {
		d.t.Fatal(err)
	}
}

func (d *rewordedDelivery) restart() {
	d.t.Helper()
	d.composer.wakes = append(d.composer.wakes, reportsvc.Wake{})
	if _, err := d.st.RequeueClaimedReports(d.ctx); err != nil {
		d.t.Fatal(err)
	}
	d.now = d.now.Add(time.Hour)
}

func (d *rewordedDelivery) loseFirstAcknowledgement(send func() error) string {
	d.t.Helper()
	if err := send(); err == nil || !strings.Contains(err.Error(), "daemon stopped") {
		d.t.Fatalf("first delivery = %v, want its acknowledgement lost", err)
	}
	d.restart()
	return d.turns(1)[0].ID
}

func (d *rewordedDelivery) runDue() error {
	_, err := d.coordinator.RunDue(d.ctx)
	return err
}

func (d *rewordedDelivery) turns(want int) []domain.ConversationTurn {
	d.t.Helper()
	snapshot, err := d.st.LoadConversationSnapshot(d.ctx, "conversation")
	if err != nil || len(snapshot.Turns) != want {
		d.t.Fatalf("turns = %+v, err = %v, want %d", snapshot.Turns, err, want)
	}
	return snapshot.Turns
}

func (d *rewordedDelivery) get(id string) domain.ReportRecord {
	d.t.Helper()
	rec, ok, err := d.st.GetReport(d.ctx, id)
	if err != nil || !ok {
		d.t.Fatalf("get report %s: %v %v", id, ok, err)
	}
	return rec
}

func (d *rewordedDelivery) wantDelivered(id, turnID string) {
	d.t.Helper()
	if got := d.get(id); got.DeliveryState != domain.ReportAcknowledged || got.DeliveredTurnID != turnID {
		d.t.Fatalf("%s = %s in turn %q, want delivered in %q", id, got.DeliveryState, got.DeliveredTurnID, turnID)
	}
}

// heard counts the messages that carry note.
func (d *rewordedDelivery) heard(note string) int {
	d.t.Helper()
	snapshot, err := d.st.LoadConversationSnapshot(d.ctx, "conversation")
	if err != nil {
		d.t.Fatal(err)
	}
	n := 0
	for _, message := range snapshot.Messages {
		n += strings.Count(message.Text, note)
	}
	return n
}

func TestReportDeliveryAcknowledgesARewordedWakeTheChatAlreadyHolds(t *testing.T) {
	d := newRewordedDelivery(t)
	d.report("R1", domain.ReportCheckpoint, "")
	first := d.loseFirstAcknowledgement(d.runDue)
	if err := d.runDue(); err != nil {
		t.Fatalf("redelivery = %v", err)
	}
	d.wantDelivered("R1", first)
	if d.turns(1); d.composer.wakes[1].Text != first {
		t.Fatalf("wakes = %+v, want the first turn", d.composer.wakes)
	}
}

func TestReportDeliveryUnpauseLeavesReportsTheAcceptedWakeDidNotCarry(t *testing.T) {
	for _, state := range []domain.ReportState{domain.ReportCheckpoint, domain.ReportDone} {
		t.Run(string(state), func(t *testing.T) {
			d := newRewordedDelivery(t)
			tick := func() error { return d.health.Tick(d.ctx) }
			d.report("R1", domain.ReportNeedsInput, domain.ReportHeldPaused)
			first := d.loseFirstAcknowledgement(tick)
			d.report("R2", state, domain.ReportHeldPaused)
			if err := tick(); err != nil {
				t.Fatalf("redelivery = %v", err)
			}
			d.wantDelivered("R1", first)
			if got := d.get("R2"); got.DeliveryState != domain.ReportPending || got.DeliveredTurnID != "" {
				t.Fatalf("R2 = %s in turn %q, want pending: no message carried it", got.DeliveryState, got.DeliveredTurnID)
			}
			d.turns(1)

			d.report("R3", domain.ReportNeedsInput, domain.ReportHeldPaused)
			if err := tick(); err != nil {
				t.Fatalf("next wake = %v", err)
			}
			second := d.turns(2)[1].ID
			d.wantDelivered("R2", second)
			d.wantDelivered("R3", second)
			for _, id := range []string{"R1", "R2", "R3"} {
				if n := d.heard("note of " + id); n != 1 {
					t.Errorf("%s heard %d times, want once", id, n)
				}
			}
		})
	}
}

func TestReportDeliveryKeepsRepeatsTheAcceptedWakeDidNotCount(t *testing.T) {
	d := newRewordedDelivery(t)
	d.report("R1", domain.ReportNeedsInput, "")
	first := d.loseFirstAcknowledgement(d.runDue)
	d.report("R2", domain.ReportNeedsInput, "")
	if absorbed, err := d.st.AbsorbRepeatReport(d.ctx, d.get("R1"), d.get("R2"), "repeat of R1", d.now); err != nil || absorbed {
		t.Fatalf("absorbed = %v, err = %v, want the repeat kept", absorbed, err)
	}
	if err := d.runDue(); err != nil {
		t.Fatalf("redelivery = %v", err)
	}
	d.wantDelivered("R1", first)
	d.wantDelivered("R2", d.turns(2)[1].ID)
}

func TestReportDeliveryKeepsReportsOfAWithdrawnWakeForTheNextOne(t *testing.T) {
	for _, state := range []domain.TurnState{domain.TurnStateCancelled, domain.TurnStateInterrupted} {
		t.Run(string(state), func(t *testing.T) {
			d := newRewordedDelivery(t)
			d.report("R1", domain.ReportNeedsInput, "")
			first := d.loseFirstAcknowledgement(d.runDue)
			if state == domain.TurnStateCancelled {
				if err := d.st.CancelQueuedTurnByID(d.ctx, "conversation", first, d.now); err != nil {
					t.Fatal(err)
				}
			} else if err := d.st.CancelQueuedTurns(d.ctx, "conversation", d.now, d.now, domain.HarnessCodex); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				if err := d.runDue(); err != nil {
					t.Fatalf("redelivery = %v", err)
				}
				d.now = d.now.Add(48 * time.Hour)
			}
			if got := d.turns(1)[0]; got.State != state {
				t.Fatalf("turn = %s, want it left %s", got.State, state)
			}
			if got := d.get("R1"); got.DeliveryState != domain.ReportPending || got.DeliveredTurnID != "" {
				t.Fatalf("R1 = %s in turn %q, want pending", got.DeliveryState, got.DeliveredTurnID)
			}

			d.report("R2", domain.ReportNeedsInput, "")
			if err := d.runDue(); err != nil {
				t.Fatalf("next wake = %v", err)
			}
			second := d.turns(2)[1].ID
			d.wantDelivered("R1", second)
			d.wantDelivered("R2", second)
		})
	}
}

func TestReportDeliverySetsAsideTheUsersOwnReportsAsTheirs(t *testing.T) {
	d := newRewordedDelivery(t)
	reasons := map[string]string{"mine": domain.ReportReasonUserStarted, "asked": domain.ReportReasonUserAsked}
	for id, reason := range reasons {
		d.report(id, domain.ReportBlocked, reason)
	}
	d.report("R1", domain.ReportNeedsInput, "")
	first := d.loseFirstAcknowledgement(d.runDue)
	if err := d.st.CancelQueuedTurnByID(d.ctx, "conversation", first, d.now); err != nil {
		t.Fatal(err)
	}
	if err := d.runDue(); err != nil {
		t.Fatal(err)
	}
	if got := d.get("R1").FilterReason; got != domain.ReportHeldStopped {
		t.Fatalf("R1 = %q, want set aside", got)
	}
	for id, reason := range reasons {
		if got := d.get(id); got.DeliveryState != domain.ReportPending || got.FilterReason != reason {
			t.Errorf("%s = %s %q, want pending as %q", id, got.DeliveryState, got.FilterReason, reason)
		}
	}
}

// endQueue ends the first wake while it is still queued, in ways no user asked for.
func (d *rewordedDelivery) endQueue(how string) {
	d.t.Helper()
	var err error
	switch how {
	case "daemon died":
		err = d.st.SettleOrphanedTurns(d.ctx, d.recipient, "", d.now)
	case "app quit":
		if err = d.st.ClaimChatControllerGeneration(d.ctx, d.recipient, "gen"); err == nil {
			var owned bool
			owned, err = d.st.CleanupOwnedControllerWorkForQuit(d.ctx, d.recipient, "conversation", "gen", d.now)
			if !owned {
				d.t.Fatal("the controller did not own its queue")
			}
		}
	case "interface switch":
		_, err = d.st.CancelAllQueuedTurns(d.ctx, "conversation", d.now)
	}
	if err != nil {
		d.t.Fatal(err)
	}
}

func TestReportDeliverySendsAWakeAgainWhenItsQueueEndedWithoutTheUser(t *testing.T) {
	for _, how := range []string{"daemon died", "app quit", "interface switch"} {
		for _, paused := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, unpause wake %v", how, paused), func(t *testing.T) {
				d := newRewordedDelivery(t)
				reason, send := "", d.runDue
				if paused {
					reason, send = domain.ReportHeldPaused, func() error { return d.health.Tick(d.ctx) }
				}
				d.report("R1", domain.ReportNeedsInput, reason)
				d.loseFirstAcknowledgement(send)
				d.endQueue(how)
				d.acks.lost = false
				if err := send(); err == nil {
					t.Fatal("the second acknowledgement was not lost")
				}
				d.restart()
				if err := send(); err != nil {
					t.Fatalf("redelivery = %v", err)
				}
				d.wantDelivered("R1", d.turns(2)[1].ID)
			})
		}
	}
}

func TestReportDeliverySendsAWakeAgainWhenTheAgentCouldNotBeStarted(t *testing.T) {
	d := newRewordedDelivery(t)
	recorded := make(chan struct{})
	d.chat.SetWakeCallback(func(context.Context, domain.SessionID) error {
		<-recorded
		return errors.New("agent not installed")
	})
	d.report("R1", domain.ReportNeedsInput, "")
	d.loseFirstAcknowledgement(d.runDue)
	close(recorded)
	d.waitUntilFailed(1)
	d.chat.SetWakeCallback(func(ctx context.Context, _ domain.SessionID) error {
		<-ctx.Done()
		return ctx.Err()
	})
	if err := d.runDue(); err != nil {
		t.Fatalf("redelivery = %v", err)
	}
	d.wantDelivered("R1", d.turns(2)[1].ID)
}

func (d *rewordedDelivery) waitUntilFailed(turns int) {
	d.t.Helper()
	for deadline := time.Now().Add(5 * time.Second); d.turns(turns)[turns-1].State != domain.TurnStateFailed; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			d.t.Fatal("the queued wake was not failed")
		}
	}
}

func TestReportDeliverySendsOneWakeARetryWhileTheAgentFailsToStartAtOnce(t *testing.T) {
	d := newRewordedDelivery(t)
	d.chat.SetWakeCallback(func(context.Context, domain.SessionID) error { return errors.New("agent not installed") })
	d.report("R1", domain.ReportNeedsInput, "")
	for sent := 1; sent <= 2; sent++ {
		d.sessions.sent = func() { d.waitUntilFailed(sent) }
		if err := d.runDue(); !errors.Is(err, errWakeNeverSent) {
			t.Fatalf("delivery %d = %v, want it not sent", sent, err)
		}
		d.turns(sent)
		if got := d.get("R1"); got.DeliveryState != domain.ReportPending || !got.AvailableAt.After(d.now) {
			t.Fatalf("R1 = %s, available at %s, want it to wait after %s", got.DeliveryState, got.AvailableAt, d.now)
		}
		d.now = d.now.Add(time.Hour)
	}
	d.sessions.sent, d.acks.lost = nil, true
	d.chat.SetWakeCallback(func(ctx context.Context, _ domain.SessionID) error {
		<-ctx.Done()
		return ctx.Err()
	})
	if err := d.runDue(); err != nil {
		t.Fatalf("delivery once the agent starts = %v", err)
	}
	d.wantDelivered("R1", d.turns(3)[2].ID)
}

func TestReportDeliveryStopsSendingAWakeThatNeverGoesOut(t *testing.T) {
	d := newRewordedDelivery(t)
	d.report("R1", domain.ReportNeedsInput, "")
	for range maxUnsentWakes {
		d.acks.lost = false
		if err := d.runDue(); err == nil {
			t.Fatal("the acknowledgement was not lost")
		}
		d.endQueue("daemon died")
		d.restart()
	}
	if err := d.runDue(); !errors.Is(err, reportsvc.ErrDeliveryUnclear) {
		t.Fatalf("last delivery = %v, want it given up", err)
	}
	d.turns(maxUnsentWakes)
	if got := d.get("R1"); got.DeliveryState != domain.ReportFailed {
		t.Fatalf("R1 = %s, want failed", got.DeliveryState)
	}
}

func TestReportDeliveryAnUnclearUnpauseWakeDoesNotHoldTheProject(t *testing.T) {
	d := newRewordedDelivery(t)
	tick := func() error { return d.health.Tick(d.ctx) }
	d.watch(domain.ReportNeedsInput)
	d.report("R1", domain.ReportNeedsInput, domain.ReportHeldPaused)
	first := d.loseFirstAcknowledgement(tick)
	if err := d.st.MarkTurnDispatching(d.ctx, first); err != nil {
		t.Fatal(err)
	}
	d.endQueue("daemon died")
	d.report("R2", domain.ReportNeedsInput, domain.ReportHeldPaused)
	for range 2 {
		if err := tick(); err != nil {
			t.Fatalf("tick = %v", err)
		}
		d.now = d.now.Add(time.Minute)
	}
	if watch, _, err := d.st.GetOrchestratorFollowUp(d.ctx, "watch"); err != nil || watch.FiredReportID != "R2" {
		t.Fatalf("watch fired on %q, err = %v, want R2: the wake with R1 may never have arrived", watch.FiredReportID, err)
	}
	if got := d.get("R1"); got.DeliveryState != domain.ReportFailed {
		t.Fatalf("R1 = %s, want failed: nobody knows whether the agent got it", got.DeliveryState)
	}
	d.wantDelivered("R2", d.turns(2)[1].ID)
}

type reportDuringUnpauseStore struct {
	*sqlite.Store
	reads int
	file  func()
}

func (s *reportDuringUnpauseStore) ListHeldReports(ctx context.Context) ([]domain.ReportRecord, error) {
	held, err := s.Store.ListHeldReports(ctx)
	if s.reads++; s.reads == 2 {
		s.file()
	}
	return held, err
}

func TestReportDeliveryUnpauseFiresNoWatchForAReportItsWakeDidNotCarry(t *testing.T) {
	d := newRewordedDelivery(t)
	d.watch(domain.ReportNeedsInput)
	d.report("R1", domain.ReportNeedsInput, domain.ReportHeldPaused)
	first := d.loseFirstAcknowledgement(func() error { return d.health.Tick(d.ctx) })
	clock := func() time.Time { return d.now }
	h := orchestratorevent.NewHealthLoop(
		&reportDuringUnpauseStore{Store: d.st, file: func() { d.report("R2", domain.ReportNeedsInput, "") }},
		orchestratorevent.NewFilter(d.st, d.coordinator, clock).Handle,
		func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 }, clock, nil,
	)
	for range 3 {
		if err := h.Tick(d.ctx); err != nil {
			t.Fatalf("tick = %v", err)
		}
		d.now = d.now.Add(time.Minute)
	}
	d.wantDelivered("R1", first)
	d.wantDelivered("R2", d.turns(2)[1].ID)
	if watch, _, err := d.st.GetOrchestratorFollowUp(d.ctx, "watch"); err != nil || watch.FiredReportID != "R1" {
		t.Fatalf("watch fired on %q, err = %v, want R1", watch.FiredReportID, err)
	}
}

func TestReportDeliveryChecksTheTurnOfARepeatedSendThatNamesNone(t *testing.T) {
	d := newRewordedDelivery(t)
	key := "report-batch:R1"
	send := reportSemanticDelivery{chat: d.chat, sessions: &reportDeliverySession{}, store: d.st}
	if _, err := d.chat.Send(d.ctx, d.recipient, ports.ChatUserMessage{Text: "R1", ClientMessageID: key, Origin: domain.MessageOriginAutomation}); err != nil {
		t.Fatal(err)
	}
	queued := d.turns(1)[0].ID
	if turnID, err := send.Submit(d.ctx, d.recipient, "R1", key); err != nil || turnID != queued {
		t.Fatalf("queued turn = %q, %v, want %q", turnID, err, queued)
	}
	if err := d.st.CancelQueuedTurnByID(d.ctx, "conversation", queued, d.now); err != nil {
		t.Fatal(err)
	}
	if _, err := send.Submit(d.ctx, d.recipient, "R1", key); !errors.Is(err, reportsvc.ErrDeliveryWithdrawn) {
		t.Fatalf("cancelled turn = %v, want withdrawn", err)
	}
}

func TestReportDeliveryWaitsForAPromptThatIsBeingWritten(t *testing.T) {
	for _, written := range []bool{true, false} {
		t.Run(fmt.Sprintf("written %v", written), func(t *testing.T) {
			d := newRewordedDelivery(t)
			key := "report-batch:R1"
			if _, err := d.chat.Send(d.ctx, d.recipient, ports.ChatUserMessage{Text: "R1", ClientMessageID: key, Origin: domain.MessageOriginAutomation}); err != nil {
				t.Fatal(err)
			}
			batch, err := d.st.ClaimQueuedBatch(d.ctx, "conversation", true, 0, d.now)
			if err != nil {
				t.Fatal(err)
			}
			if err := errors.Join(d.st.SetTurnStartUnconfirmed(d.ctx, batch[0].TurnID), d.st.BindTurnToProvider(d.ctx, batch[0].TurnID, "p", d.now)); err != nil {
				t.Fatal(err)
			}
			ended := make(chan error, 1)
			var ending atomic.Bool
			go func() {
				time.Sleep(100 * time.Millisecond)
				ending.Store(true)
				if written {
					ended <- d.st.ConfirmTurnStart(d.ctx, "conversation", "p")
				} else {
					ended <- d.st.SettleTurn(d.ctx, "conversation", "p", domain.TurnStateFailed, "broken pipe", d.now)
				}
			}()
			turnID, err := reportSemanticDelivery{chat: d.chat, sessions: &reportDeliverySession{}, store: d.st}.Submit(d.ctx, d.recipient, "R1", key)
			if !ending.Load() {
				t.Fatalf("Submit = %q, %v before the prompt's fate was known", turnID, err)
			}
			if endErr := <-ended; endErr != nil {
				t.Fatal(endErr)
			}
			if written && (err != nil || turnID != batch[0].TurnID) || !written && !errors.Is(err, reportsvc.ErrDeliveryUnclear) {
				t.Fatalf("Submit = %q, %v", turnID, err)
			}
		})
	}
}

func TestReportDeliveryACancelledUnpauseWakeKeepsItsWatchInstruction(t *testing.T) {
	d := newRewordedDelivery(t)
	tick := func() error { return d.health.Tick(d.ctx) }
	d.watch(domain.ReportNeedsInput)
	d.report("R1", domain.ReportNeedsInput, domain.ReportHeldPaused)
	first := d.loseFirstAcknowledgement(tick)
	if err := d.st.CancelQueuedTurnByID(d.ctx, "conversation", first, d.now); err != nil {
		t.Fatal(err)
	}
	if err := tick(); err != nil {
		t.Fatalf("tick = %v", err)
	}
	batch, err := d.coordinator.PreparePiggyback(d.ctx, d.recipient)
	if err != nil {
		t.Fatal(err)
	}
	if fired := batch.FollowUps["R1"]; len(batch.Reports) != 1 || len(fired) != 1 || fired[0].Instruction != "look at it" {
		t.Fatalf("next message carries %+v with %+v, want R1 with its instruction", batch.Reports, fired)
	}
}

func TestReportDeliveryReportsAnUnclearWakeItCouldNotRecordAsFailed(t *testing.T) {
	d := newRewordedDelivery(t)
	tick := func() error { return d.health.Tick(d.ctx) }
	always := false
	if err := d.st.UpsertProject(d.ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: d.now, Config: domain.ProjectConfig{
		Routines: []domain.OrchestratorRoutine{{
			ID: "rt", Name: "Yearly", Schedule: "0 0 1 1 *", Instruction: "look back", OnlyIfChanged: &always, CreatedAt: d.now.AddDate(-1, 0, 0),
		}},
	}}); err != nil {
		t.Fatal(err)
	}
	d.report("R1", domain.ReportNeedsInput, domain.ReportHeldPaused)
	first := d.loseFirstAcknowledgement(tick)
	if err := d.st.MarkTurnDispatching(d.ctx, first); err != nil {
		t.Fatal(err)
	}
	d.endQueue("daemon died")
	d.acks.failErr = errors.New("disk full")
	if err := tick(); !errors.Is(err, d.acks.failErr) {
		t.Fatalf("tick = %v, want the write failure", err)
	}
	if err := tick(); err != nil {
		t.Fatalf("next tick = %v", err)
	}
	d.turns(1)
}

func TestReportDeliveryIgnoresTheChatTurnOnceTheRecipientIsATerminal(t *testing.T) {
	for _, how := range []string{"unclear", "never sent", "cancelled"} {
		t.Run(how, func(t *testing.T) {
			d := newRewordedDelivery(t)
			d.report("R1", domain.ReportNeedsInput, "")
			first := d.loseFirstAcknowledgement(d.runDue)
			var err error
			switch how {
			case "unclear":
				err = d.st.MarkTurnDispatching(d.ctx, first)
				d.endQueue("daemon died")
			case "never sent":
				d.endQueue("interface switch")
			case "cancelled":
				err = d.st.CancelQueuedTurnByID(d.ctx, "conversation", first, d.now)
			}
			if err != nil {
				t.Fatal(err)
			}
			key := "report-batch:R1"
			terminal := &reportDeliverySession{}
			delivery := reportSemanticDelivery{chat: d.chat, sessions: terminal, store: reportDeliveryStore{rec: domain.SessionRecord{ID: d.recipient, Mode: domain.SessionModeTUI}}}
			if _, err := delivery.Submit(d.ctx, d.recipient, "report", key); err != nil || terminal.sentKey != key {
				t.Fatalf("accepted by the terminal = %v, last key %q, want one send under %q", err, terminal.sentKey, key)
			}
			terminal.sendErr = sessionmanager.ErrComposerBusy
			if _, err := delivery.Submit(d.ctx, d.recipient, "report", key); !errors.Is(err, reportsvc.ErrOrchestratorBusy) {
				t.Fatalf("a busy terminal = %v, want ErrOrchestratorBusy", err)
			}
		})
	}
}

func TestReportDeliveryUnpauseReachesAWatchedCheckpointBehindAnUnclearBatch(t *testing.T) {
	d := newRewordedDelivery(t)
	d.report("R1", domain.ReportCheckpoint, "")
	d.loseFirstAcknowledgement(d.runDue)
	d.watch(domain.ReportCheckpoint)
	d.answers = "watch"
	d.report("R2", domain.ReportCheckpoint, domain.ReportHeldPaused)
	for i, id := range []string{"R1", "R2"} {
		if err := d.health.Tick(d.ctx); err != nil {
			t.Fatalf("unpause = %v", err)
		}
		d.wantDelivered(id, d.turns(i + 2)[i+1].ID)
	}
}

func TestReportDeliveryChecksTheTurnOfAWakeTheChatAlreadyHolds(t *testing.T) {
	for _, how := range []string{"daemon died", "user stopped"} {
		t.Run(how, func(t *testing.T) {
			d := newRewordedDelivery(t)
			d.coordinator.SetWakeComposer(nil)
			d.report("R1", domain.ReportNeedsInput, "")
			first := d.loseFirstAcknowledgement(d.runDue)
			if how == "user stopped" {
				if err := d.st.CancelQueuedTurnByID(d.ctx, "conversation", first, d.now); err != nil {
					t.Fatal(err)
				}
			} else {
				d.endQueue(how)
			}
			if err := d.runDue(); err != nil {
				t.Fatalf("redelivery = %v", err)
			}
			if how != "user stopped" {
				d.wantDelivered("R1", d.turns(2)[1].ID)
				return
			}
			d.turns(1)
			if got := d.get("R1"); got.DeliveryState != domain.ReportPending {
				t.Fatalf("R1 = %s in turn %q, want pending", got.DeliveryState, got.DeliveredTurnID)
			}
		})
	}
}

func TestReportDeliveryUnpauseSendsTheReportsItNames(t *testing.T) {
	d := newRewordedDelivery(t)
	d.report("R1", domain.ReportCheckpoint, "rides along on the next wake")
	d.loseFirstAcknowledgement(func() error {
		return d.coordinator.DeliverWake(d.ctx, "proj", reportsvc.WakeTrigger{Text: "a timer is due"}, "timer")
	})
	d.report("R2", domain.ReportNeedsInput, domain.ReportHeldPaused)
	if err := d.health.Tick(d.ctx); err != nil {
		t.Fatalf("unpause = %v", err)
	}
	d.wantDelivered("R2", d.turns(2)[1].ID)
	if got := d.get("R1"); got.DeliveryState != domain.ReportPending {
		t.Fatalf("R1 = %s, want it left for the next message", got.DeliveryState)
	}
}

func TestReportDeliveryUnpauseNamesNoReportOfALaterWake(t *testing.T) {
	d := newRewordedDelivery(t)
	d.report("R1", domain.ReportCheckpoint, "")
	d.loseFirstAcknowledgement(d.runDue)
	d.report("R2", domain.ReportDone, domain.ReportHeldPaused)
	for i, id := range []string{"R1", "R2"} {
		if err := d.health.Tick(d.ctx); err != nil {
			t.Fatalf("unpause = %v", err)
		}
		d.wantDelivered(id, d.turns(i + 2)[i+1].ID)
		text := d.composer.wakes[len(d.composer.wakes)-1].Input.Trigger.Text
		if strings.Contains(text, " done") != (id == "R2") || strings.Contains(text, " checkpoint") != (id == "R1") {
			t.Errorf("the wake with %s says %q", id, text)
		}
	}
}

func TestWakeOutcomeCountsOnlyWhatStoredStateProves(t *testing.T) {
	at := time.Now()
	for name, tc := range map[string]struct {
		turn domain.ConversationTurn
		want error
	}{
		"queued":                         {domain.ConversationTurn{State: domain.TurnStateQueued}, nil},
		"queued again, not started":      {domain.ConversationTurn{State: domain.TurnStateQueued, QueueEnd: domain.ConversationQueueEndUnconfirmed}, nil},
		"cancelled in the queue":         {domain.ConversationTurn{State: domain.TurnStateCancelled}, reportsvc.ErrDeliveryWithdrawn},
		"stopped in the queue":           {domain.ConversationTurn{State: domain.TurnStateInterrupted, QueueEnd: domain.ConversationQueueEndWithdrawn}, reportsvc.ErrDeliveryWithdrawn},
		"cancelled by a quit":            {domain.ConversationTurn{State: domain.TurnStateCancelled, QueueEnd: domain.ConversationQueueEndNeverSent}, errWakeNeverSent},
		"never handed to the provider":   {domain.ConversationTurn{State: domain.TurnStateFailed, ProviderTurnID: "p", QueueEnd: domain.ConversationQueueEndNeverSent}, errWakeNeverSent},
		"crashed before the start":       {domain.ConversationTurn{State: domain.TurnStateFailed, ProviderTurnID: "p", QueueEnd: domain.ConversationQueueEndUnconfirmed}, reportsvc.ErrDeliveryUnclear},
		"about to start":                 {domain.ConversationTurn{State: domain.TurnStateRunning, ProviderTurnID: "p", QueueEnd: domain.ConversationQueueEndUnconfirmed}, nil},
		"stopped while being sent":       {domain.ConversationTurn{State: domain.TurnStateInterrupted}, reportsvc.ErrDeliveryUnclear},
		"stopped after it started":       {domain.ConversationTurn{State: domain.TurnStateInterrupted, StartedAt: &at}, nil},
		"failed while being sent":        {domain.ConversationTurn{State: domain.TurnStateFailed}, reportsvc.ErrDeliveryUnclear},
		"failed after the provider took": {domain.ConversationTurn{State: domain.TurnStateFailed, ProviderTurnID: "p"}, nil},
	} {
		if got := wakeOutcome(tc.turn); !errors.Is(got, tc.want) {
			t.Errorf("%s = %v, want %v", name, got, tc.want)
		}
	}
}
