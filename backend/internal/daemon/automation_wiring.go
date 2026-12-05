package daemon

import (
	"context"
	"log/slog"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	automationobserver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/automations"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	automationsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/automation"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
)

// startAutomations repairs crash-interrupted durable state before launching the
// cadence-only observer. Reconciliation is best effort so one malformed legacy
// row cannot prevent daemon readiness.
func startAutomations(ctx context.Context, store *sqlite.Store, sessions *sessionsvc.Service, manager sessionLifecycle, telemetry ports.EventSink, logger *slog.Logger) (*automationsvc.Service, <-chan struct{}) {
	service := automationsvc.New(automationsvc.Deps{Store: store, Spawner: automationSessions{sessions, manager}, Telemetry: telemetry, Logger: logger})
	if err := service.Reconcile(ctx); err != nil {
		logger.Warn("automation startup reconciliation completed with errors", "err", err)
	}
	observer := automationobserver.New(service, automationobserver.Config{Logger: logger, Trigger: service.Kicks()})
	return service, observer.Start(ctx)
}

type automationSessions struct {
	*sessionsvc.Service
	manager sessionLifecycle
}

func (s automationSessions) ResumeAgent(ctx context.Context, id domain.SessionID) error {
	_, err := s.Service.ResumeAgent(ctx, id)
	return err
}

func (s automationSessions) SendWithClientMessageID(ctx context.Context, id domain.SessionID, message, clientMessageID string) error {
	return s.manager.SendWithClientMessageID(ctx, id, message, clientMessageID)
}
