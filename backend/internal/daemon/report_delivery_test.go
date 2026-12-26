package daemon

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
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

// A report to an orchestrator whose chat has no running agent wakes it, once,
// and is delivered when the coordinator retries after the wake.
func TestReportDeliveryWakesASleepingOrchestrator(t *testing.T) {
	sessions := &reportDeliverySession{sendErr: fmt.Errorf("send ai-stack-3: %w", chatsvc.ErrNoController)}
	woke := make(chan domain.SessionID, 2)
	wake := &orchestratorWaker{now: time.Now, wake: func(_ context.Context, id domain.SessionID) error {
		sessions.sendErr = nil
		woke <- id
		return nil
	}}
	delivery := reportSemanticDelivery{sessions: sessions, wake: wake}
	if _, err := delivery.Submit(context.Background(), "ai-stack-3", "Reports since your previous turn:", "report-batch:1"); !errors.Is(err, reportsvc.ErrOrchestratorAsleep) {
		t.Fatalf("err = %v, want ErrOrchestratorAsleep while it wakes", err)
	}
	select {
	case id := <-woke:
		if id != "ai-stack-3" {
			t.Fatalf("woke %q", id)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the orchestrator was not woken")
	}
	if wake.start("ai-stack-3") {
		t.Fatal("woke the same orchestrator again within orchestratorWakeRetry")
	}
	if _, err := delivery.Submit(context.Background(), "ai-stack-3", "Reports since your previous turn:", "report-batch:1"); err != nil || sessions.sentID != "ai-stack-3" {
		t.Fatalf("err = %v, sent to %q; want the report delivered once awake", err, sessions.sentID)
	}
}

type deliveredTurns map[string]string

func (d deliveredTurns) DeliveredTurnID(_ context.Context, _ domain.SessionID, key string) (string, bool, error) {
	turn, ok := d[key]
	return turn, ok, nil
}

// A retry whose wake text changed meets the message an earlier attempt already
// delivered under the same id: that delivery stands instead of a conflict until
// the reports expire.
func TestReportSemanticDeliveryTakesAnEarlierDeliveryOfTheSameID(t *testing.T) {
	sessions := &reportDeliverySession{sendErr: fmt.Errorf("send: %w", domain.ErrClientMessageConflict)}
	delivery := reportSemanticDelivery{sessions: sessions, delivered: deliveredTurns{"report-batch:abc123": "turn-3"}}
	if turnID, err := delivery.Submit(context.Background(), "ao-1", "newer wake text", "report-batch:abc123"); err != nil || turnID != "turn-3" {
		t.Fatalf("Submit = %q, %v; want the earlier turn", turnID, err)
	}
	if _, err := delivery.Submit(context.Background(), "ao-1", "newer wake text", "report-batch:other"); !errors.Is(err, domain.ErrClientMessageConflict) {
		t.Fatalf("Submit without an earlier delivery = %v, want the conflict", err)
	}
}
