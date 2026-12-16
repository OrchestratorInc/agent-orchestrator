// Package orchestratorevent sends what may wake a V2 orchestrator into one event sink.
package orchestratorevent

import (
	"context"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Deps configures a Router. Logger is optional.
type Deps struct {
	Mode func(context.Context) domain.OrchestratorMode
	// Sink receives V2 events.
	Sink func(context.Context, domain.OrchestratorEvent) error
	// V1Report handles a report in V1, and a V2 report the event flow failed on.
	V1Report func(context.Context, domain.ReportRecord)
	Logger   *slog.Logger
}

// Router sends stored inputs into the V2 event flow, or the V1 path.
type Router struct{ d Deps }

// New constructs a Router.
func New(d Deps) *Router {
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	return &Router{d: d}
}

// ReportCreated routes a worker report that is already stored.
func (r *Router) ReportCreated(ctx context.Context, rec domain.ReportRecord) {
	if r.d.Mode != nil && r.d.Sink != nil && r.d.Mode(ctx).WithDefault() == domain.OrchestratorModeV2 {
		event, err := domain.EventFromReport(rec)
		if err == nil {
			err = r.d.Sink(ctx, event)
		}
		if err == nil {
			return
		}
		r.d.Logger.Warn("orchestrator event: route report", "reportID", rec.ID, "error", err)
	}
	if r.d.V1Report != nil {
		r.d.V1Report(ctx, rec)
	}
}

// ExternalEventCreated routes an external event that is already stored; in V1 it does nothing.
func (r *Router) ExternalEventCreated(ctx context.Context, e domain.ExternalEvent) {
	if r.d.Mode == nil || r.d.Sink == nil || r.d.Mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return
	}
	if err := r.d.Sink(ctx, domain.EventFromExternalEvent(e)); err != nil {
		r.d.Logger.Warn("orchestrator event: route external event", "eventID", e.ID, "error", err)
	}
}
