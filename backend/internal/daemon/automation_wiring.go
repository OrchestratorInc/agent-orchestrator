package daemon

import (
	"context"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	automationobserver "github.com/aoagents/agent-orchestrator/backend/internal/observe/automations"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	automationsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/automation"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// startAutomations builds the service synchronously (API handlers need it) and
// repairs crash-interrupted durable state in the background before launching
// the cadence-only observer. Reconcile can kill finished reviewer sessions,
// which wait for reviewer chat recovery, which only starts after the listener
// is up, so running it inline deadlocks port binding until the kill times out.
// Reconciliation is best effort so one malformed legacy row cannot prevent
// daemon readiness.
func startAutomations(ctx context.Context, store *sqlite.Store, sessions *sessionsvc.Service, manager sessionLifecycle, telemetry ports.EventSink, logger *slog.Logger) (*automationsvc.Service, <-chan struct{}) {
	service := automationsvc.New(automationsvc.Deps{Store: store, Spawner: automationSessions{sessions, manager}, Telemetry: telemetry, Logger: logger})
	observer := automationobserver.New(service, automationobserver.Config{Logger: logger, Trigger: service.Kicks()})
	return service, runAutomations(ctx, service.Reconcile, observer.Start, logger)
}

// runAutomations reconciles and then runs the observer on one goroutine, so
// reconcile still finishes before the first dispatch. The returned channel
// closes exactly once, when the observer stops or when shutdown cuts the
// reconcile short.
func runAutomations(ctx context.Context, reconcile func(context.Context) error, start func(context.Context) <-chan struct{}, logger *slog.Logger) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer sentryobs.RecoverBackground()
		if err := reconcile(ctx); err != nil {
			logger.Warn("automation startup reconciliation completed with errors", "err", err)
		}
		if ctx.Err() != nil {
			return
		}
		<-start(ctx)
	}()
	return done
}

type automationSessions struct {
	*sessionsvc.Service
	manager sessionLifecycle
}

func (s automationSessions) SendAutomationPrompt(ctx context.Context, id domain.SessionID, message, clientMessageID, automationName, ownerID string) error {
	return s.manager.SendAutomationPrompt(ctx, id, message, clientMessageID, automationName, ownerID)
}

func (s automationSessions) SendAutomationPromptState(ctx context.Context, id domain.SessionID, message, clientMessageID, automationName, ownerID string) (string, ports.MessageDeliveryState, error) {
	if sender, ok := s.manager.(interface {
		SendAutomationPromptState(context.Context, domain.SessionID, string, string, string, string) (string, ports.MessageDeliveryState, error)
	}); ok {
		return sender.SendAutomationPromptState(ctx, id, message, clientMessageID, automationName, ownerID)
	}
	return "", "", s.manager.SendAutomationPrompt(ctx, id, message, clientMessageID, automationName, ownerID)
}

func (s automationSessions) ResumeAfterQuitPending(id domain.SessionID) bool {
	return s.manager != nil && s.manager.ResumeAfterQuitPending(id)
}

func (s automationSessions) ChatDrainPending(id domain.SessionID) bool {
	checker, ok := s.manager.(interface{ ChatDrainPending(domain.SessionID) bool })
	return ok && checker.ChatDrainPending(id)
}

func (s automationSessions) WithChatDrainFence(id domain.SessionID, fn func() (bool, error)) (bool, error) {
	if fence, ok := s.manager.(interface {
		WithChatDrainFence(domain.SessionID, func() (bool, error)) (bool, error)
	}); ok {
		return fence.WithChatDrainFence(id, fn)
	}
	if s.ChatDrainPending(id) {
		return false, nil
	}
	return fn()
}
