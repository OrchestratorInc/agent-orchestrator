package httpd

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// automationRoutes is the prefix of the standalone automation API (ao automation and the
// automation_* MCP tools). The outside hook route (/hooks/{hookKey}) is not under it.
const automationRoutes = "/api/v1/automations"

// v2OrchestratorGuard refuses the standalone automation commands to an Orchestrator V2
// orchestrator: a V2 orchestrator schedules recurring work with routines. V1 orchestrators,
// workers, standalone sessions and the user keep automations.
type v2OrchestratorGuard struct {
	routes chi.Routes
	// mode reads the saved orchestrator mode; a read error refuses the request rather than reading as V1.
	mode func(context.Context) (domain.OrchestratorMode, error)
	// orchestrator reports whether a session is an orchestrator; an unknown session is not one.
	orchestrator func(context.Context, domain.SessionID) (bool, error)
}

func (g *v2OrchestratorGuard) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := g.refusal(r); err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// refusal says why this caller may not make the request, or nil. The access check asks it too.
func (g *v2OrchestratorGuard) refusal(r *http.Request) error {
	id := caller.From(r.Context())
	if id == "" || g.mode == nil || g.orchestrator == nil || !strings.HasPrefix(routePath(r), automationRoutes) {
		return nil
	}
	rctx := chi.NewRouteContext()
	if !g.routes.Match(rctx, r.Method, routePath(r)) || !strings.HasPrefix(rctx.RoutePattern(), automationRoutes) {
		return nil
	}
	// The caller's kind comes first, so a confirmed non-orchestrator keeps automations even
	// when the mode cannot be read.
	orchestrator, err := g.orchestrator(r.Context(), domain.SessionID(id))
	if err != nil {
		// Fail closed: a V2 orchestrator must not reach automations because its row could not be read.
		return err
	}
	if !orchestrator {
		return nil
	}
	mode, err := g.mode(r.Context())
	if err != nil {
		// Fail closed: the saved mode may be V2.
		return err
	}
	if mode.WithDefault() != domain.OrchestratorModeV2 {
		return nil
	}
	return apierr.Forbidden("AUTOMATIONS_NOT_FOR_ORCHESTRATOR",
		"Automations are not available to an orchestrator. For a recurring schedule, add a routine: "+
			"ao orchestrator routine add <your-id> --name <name> --schedule \"<cron>\" <instruction> (commands/routine.md).")
}

// orchestratorSessionCheck reports whether a session is an orchestrator from its stored row, so a
// failure in the read model Get adds (PR facts, artifacts) cannot lift the guard. An unknown session
// is not an orchestrator; any other read error is returned.
func orchestratorSessionCheck(sessions interface {
	GetRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error)
}) func(context.Context, domain.SessionID) (bool, error) {
	return func(ctx context.Context, id domain.SessionID) (bool, error) {
		rec, err := sessions.GetRecord(ctx, id)
		var apiErr *apierr.Error
		if errors.As(err, &apiErr) && apiErr.Kind == apierr.KindNotFound {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return rec.Kind == domain.KindOrchestrator, nil
	}
}
