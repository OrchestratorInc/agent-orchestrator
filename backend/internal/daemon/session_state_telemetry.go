package daemon

import (
	"context"
	"log/slog"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionstates"
)

// startSessionStateTelemetry sends a window a previous run left unsent, hooks
// every derived display status, and samples live sessions once a minute.
// Returns nil (every method is a no-op) when remote telemetry is off.
func startSessionStateTelemetry(ctx context.Context, store sessionstates.Store, sink ports.EventSink, identity ports.TelemetryIdentityStore, sessions *sessionsvc.Service, active bool, log *slog.Logger) *sessionstates.Recorder {
	if !active || identity == nil || sessions == nil {
		return nil
	}
	liveOnly := true
	rec := sessionstates.New(store, sink, func(ctx context.Context) ([]domain.Session, error) {
		return sessions.List(ctx, sessionsvc.ListFilter{Active: &liveOnly})
	}, identity.ExportSuppressed, log)
	rec.Recover(ctx)
	sessions.SetStatusObserver(rec.Observe)
	go rec.Run(ctx)
	return rec
}

// flushSessionStatesOnShutdown sends the open window with trigger shutdown.
func flushSessionStatesOnShutdown(rec *sessionstates.Recorder) {
	if rec == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	rec.Flush(ctx, sessionstates.TriggerShutdown, "")
}
