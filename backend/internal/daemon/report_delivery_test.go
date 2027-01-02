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

type wakeConversation struct {
	events     chan ports.ChatEvent
	heard      chan string
	sent       int
	interrupts atomic.Int32
}

func (*wakeConversation) ProviderConversationID() string { return "thread" }
func (*wakeConversation) Capabilities() ports.ChatCapabilities {
	return ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityApprovals: true, ports.ChatCapabilityInterrupt: true, ports.ChatCapabilityResume: true}
}
func (c *wakeConversation) SendTurn(_ context.Context, msg ports.ChatUserMessage) (ports.ChatTurnRef, error) {
	c.sent++
	c.heard <- msg.Text
	return ports.ChatTurnRef{ProviderTurnID: fmt.Sprintf("provider-turn-%d", c.sent)}, nil
}
func (c *wakeConversation) Interrupt(context.Context, string) error { c.interrupts.Add(1); return nil }
func (*wakeConversation) ResolveRequest(context.Context, string, ports.ChatDecision) error {
	return nil
}
func (c *wakeConversation) Events() <-chan ports.ChatEvent { return c.events }
func (c *wakeConversation) Close() error                   { close(c.events); return nil }

type wakeDriver struct{ conversation *wakeConversation }

func (wakeDriver) Harness() domain.AgentHarness { return domain.HarnessCodex }
func (d wakeDriver) Probe(context.Context) (ports.ChatCapabilities, error) {
	return d.conversation.Capabilities(), nil
}
func (d wakeDriver) Start(context.Context, ports.ChatStartConfig) (ports.ChatConversation, error) {
	return d.conversation, nil
}
func (d wakeDriver) Resume(context.Context, ports.ChatResumeConfig) (ports.ChatConversation, error) {
	return d.conversation, nil
}
func (d wakeDriver) Driver(domain.AgentHarness) (ports.ChatDriver, error) { return d, nil }
func (wakeDriver) SupportsChat(domain.AgentHarness) bool                  { return true }

type wakeHarness struct {
	*reportsvc.Coordinator
	store        *sqlite.Store
	chat         *chatsvc.Service
	conversation *wakeConversation
	orchestrator domain.SessionID
	worker       domain.SessionID
	at           time.Time
	paused       bool
}

func newWakeHarness(t *testing.T) *wakeHarness {
	t.Helper()
	ctx := context.Background()
	h := &wakeHarness{
		store:        sqlitetest.MustOpen(t),
		conversation: &wakeConversation{events: make(chan ports.ChatEvent), heard: make(chan string, 8)}, at: time.Now().UTC(),
	}
	if err := h.store.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: h.at}); err != nil {
		t.Fatal(err)
	}
	h.orchestrator, h.worker = h.session(t, domain.KindOrchestrator), h.session(t, domain.KindWorker)
	h.chat = chatsvc.New(chatsvc.Options{Store: h.store, Sessions: h.store, NewID: uuid.NewString, Drivers: wakeDriver{h.conversation}})
	if _, err := h.chat.Start(ctx, chatsvc.StartConfig{SessionID: h.orchestrator, ProjectID: "proj", Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	manager := sessionmanager.New(sessionmanager.Deps{Store: h.store, Chat: chatLauncher{svc: h.chat}})
	h.Coordinator = reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{
		Store: h.store, Now: func() time.Time { return h.at },
		Held:     func(context.Context, domain.ProjectID) bool { return h.paused },
		Delivery: reportSemanticDelivery{chat: h.chat, sessions: manager, store: h.store},
	})
	return h
}

func (h *wakeHarness) session(t *testing.T, kind domain.SessionKind) domain.SessionID {
	t.Helper()
	rec, err := h.store.CreateSession(context.Background(), domain.SessionRecord{
		ProjectID: "proj", Kind: kind, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: h.at}, CreatedAt: h.at, UpdatedAt: h.at,
	})
	if err != nil {
		t.Fatal(err)
	}
	return rec.ID
}

func (h *wakeHarness) report(t *testing.T, id string, state domain.ReportState) {
	t.Helper()
	if _, err := h.store.CreateReport(context.Background(), domain.ReportRecord{
		ID: id, SessionID: h.worker, ProjectID: "proj", State: state, Note: "note of " + id,
		CreatedAt: h.at, AvailableAt: h.at, DeliveryState: domain.ReportPending, RepeatCount: 1,
	}); err != nil {
		t.Fatal(err)
	}
}

func (h *wakeHarness) nextHeard(t *testing.T) string {
	t.Helper()
	select {
	case text := <-h.conversation.heard:
		return text
	case <-time.After(5 * time.Second):
		t.Fatal("the agent got nothing")
		return ""
	}
}

func TestStuckReportKeepsWhatIsQueuedForTheOrchestrator(t *testing.T) {
	ctx := context.Background()
	h := newWakeHarness(t)
	runDue := func() {
		t.Helper()
		if _, err := h.RunDue(ctx); err != nil {
			t.Fatal(err)
		}
	}
	send := func(text string) {
		t.Helper()
		if _, err := h.chat.Send(ctx, h.orchestrator, ports.ChatUserMessage{Text: text, Origin: domain.MessageOriginHuman}); err != nil {
			t.Fatal(err)
		}
	}
	end := func(turn string, state domain.TurnState) {
		h.conversation.events <- ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn, TurnState: state}
	}
	send("user work")
	h.nextHeard(t)
	h.conversation.events <- ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "provider-turn-1"}
	h.report(t, "queued", domain.ReportCheckpoint)
	runDue()
	send("typed while busy")

	h.report(t, "stuck", domain.ReportStuck)
	runDue()
	if got := h.conversation.interrupts.Load(); got != 1 {
		t.Fatalf("interrupts = %d, want 1", got)
	}
	end("provider-turn-1", domain.TurnStateInterrupted)
	text, last := h.nextHeard(t), -1
	for _, want := range []string{"typed while busy", "note of queued", "note of stuck"} {
		at := strings.Index(text, want)
		if at <= last || strings.Count(text, want) != 1 {
			t.Fatalf("agent got %q, want each message once, the stuck report last", text)
		}
		last = at
	}

	h.at = h.at.Add(reportsvc.ReportInterruptWindow)
	end("provider-turn-2", domain.TurnStateCompleted)
	h.report(t, "stuck again", domain.ReportStuck)
	runDue()
	if text := h.nextHeard(t); strings.Count(text, "note of stuck again") != 1 || strings.Contains(text, "typed while busy") {
		t.Fatalf("agent got %q, want only the new stuck report", text)
	}

	h.at = h.at.Add(reportsvc.ReportInterruptWindow)
	before := h.conversation.interrupts.Load()
	h.report(t, "stuck while paused", domain.ReportStuck)
	h.paused = true
	runDue()
	if h.conversation.interrupts.Load() != before {
		t.Fatal("a paused orchestrator was interrupted")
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
