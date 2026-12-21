package daemon

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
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

func TestReportSemanticDeliveryMarksAComposerDraftAsBusy(t *testing.T) {
	// The coordinator backs off a busy orchestrator instead of retrying it ahead
	// of every other project, so the draft refusal must reach it as busy.
	sessions := &reportDeliverySession{sendErr: fmt.Errorf("send ao-1: %w", sessionmanager.ErrComposerBusy)}
	delivery := reportSemanticDelivery{sessions: sessions}
	_, err := delivery.Submit(context.Background(), "ao-1", "report context", "report-batch:abc123")
	if !errors.Is(err, reportsvc.ErrOrchestratorBusy) || !errors.Is(err, sessionmanager.ErrComposerBusy) {
		t.Fatalf("Submit error = %v, want ErrOrchestratorBusy wrapping ErrComposerBusy", err)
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
	return reportsvc.Wake{Key: key, Text: "Wake key: " + key, Input: in}, true
}

func (c *rewordingComposer) WakeDelivered(_ context.Context, w reportsvc.Wake, _ domain.SessionID, turnID string) {
	w.Text = turnID
	c.wakes = append(c.wakes, w)
}

func (*rewordingComposer) SubagentNote(context.Context) string { return "" }

type lostAcknowledgementStore struct {
	*sqlite.Store
	lost bool
}

func (s *lostAcknowledgementStore) AcknowledgeReportBatch(ctx context.Context, project domain.ProjectID, token string, at time.Time, turnID string) (int, error) {
	if !s.lost {
		s.lost = true
		return 0, errors.New("daemon stopped")
	}
	return s.Store.AcknowledgeReportBatch(ctx, project, token, at, turnID)
}

func TestReportDeliveryAcknowledgesARewordedWakeTheChatAlreadyHolds(t *testing.T) {
	ctx := context.Background()
	st := sqlitetest.MustOpen(t)
	now := time.Now().UTC()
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
	orchestrator, worker := session(domain.KindOrchestrator), session(domain.KindWorker)
	if ok, err := st.SetSessionHibernated(ctx, orchestrator.ID, orchestrator.Revision, &now); err != nil || !ok {
		t.Fatalf("hibernate = %v, err = %v", ok, err)
	}
	if _, err := st.CreateConversation(ctx, "conversation", domain.ConversationScopeProject, "proj", orchestrator.ID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateReport(ctx, domain.ReportRecord{
		ID: "report", SessionID: worker.ID, ProjectID: "proj", State: domain.ReportCheckpoint, Note: "halfway",
		CreatedAt: now, AvailableAt: now, DeliveryState: domain.ReportPending, RepeatCount: 1,
	}); err != nil {
		t.Fatal(err)
	}
	chat := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, NewID: uuid.NewString})
	asleep := make(chan struct{})
	t.Cleanup(func() { close(asleep) })
	chat.SetWakeCallback(func(context.Context, domain.SessionID) error {
		<-asleep
		return context.Canceled
	})
	manager := sessionmanager.New(sessionmanager.Deps{Store: st, Chat: chatLauncher{svc: chat}})
	composer := &rewordingComposer{}
	at := now
	coordinator := reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{
		Store: &lostAcknowledgementStore{Store: st}, Now: func() time.Time { return at },
		Delivery: reportSemanticDelivery{chat: chat, sessions: manager, store: st},
	})
	coordinator.SetWakeComposer(composer)
	if _, err := coordinator.RunDue(ctx); err == nil || err.Error() != "daemon stopped" {
		t.Fatalf("first delivery = %v, want its acknowledgement lost", err)
	}
	composer.wakes = append(composer.wakes, reportsvc.Wake{})
	if n, err := st.RequeueClaimedReports(ctx); err != nil || n != 1 {
		t.Fatalf("requeued %d reports, err = %v", n, err)
	}
	at = at.Add(time.Hour)
	if _, err := coordinator.RunDue(ctx); err != nil {
		t.Fatalf("redelivery = %v", err)
	}
	report, _, err := st.GetReport(ctx, "report")
	if err != nil || report.DeliveryState != domain.ReportAcknowledged {
		t.Fatalf("report = %s, err = %v, want acknowledged", report.DeliveryState, err)
	}
	snapshot, err := st.LoadConversationSnapshot(ctx, "conversation")
	if err != nil || len(snapshot.Turns) != 1 || composer.wakes[1].Text != snapshot.Turns[0].ID {
		t.Fatalf("turns = %+v, wakes = %+v, err = %v, want the first turn", snapshot.Turns, composer.wakes, err)
	}
}
