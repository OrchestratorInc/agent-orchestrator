package httpd

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
	mode   func(context.Context) domain.OrchestratorMode
	// orchestrator reports whether a session is an orchestrator.
	orchestrator func(context.Context, domain.SessionID) bool
}

func (g *v2OrchestratorGuard) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := caller.From(r.Context())
		if id == "" || g.mode == nil || g.orchestrator == nil || !strings.HasPrefix(routePath(r), automationRoutes) {
			next.ServeHTTP(w, r)
			return
		}
		rctx := chi.NewRouteContext()
		if !g.routes.Match(rctx, r.Method, routePath(r)) || !strings.HasPrefix(rctx.RoutePattern(), automationRoutes) {
			next.ServeHTTP(w, r)
			return
		}
		if g.mode(r.Context()).WithDefault() != domain.OrchestratorModeV2 || !g.orchestrator(r.Context(), domain.SessionID(id)) {
			next.ServeHTTP(w, r)
			return
		}
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "AUTOMATIONS_NOT_FOR_ORCHESTRATOR",
			"Automations are not available to an orchestrator. For a recurring schedule, add a routine: "+
				"ao orchestrator routine add <your-id> --name <name> --schedule \"<cron>\" <instruction> (commands/routine.md).", nil)
	})
}

// orchestratorSessionCheck reports whether a session is an orchestrator.
func orchestratorSessionCheck(sessions interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
}) func(context.Context, domain.SessionID) bool {
	return func(ctx context.Context, id domain.SessionID) bool {
		rec, err := sessions.Get(ctx, id)
		return err == nil && rec.Kind == domain.KindOrchestrator
	}
}
