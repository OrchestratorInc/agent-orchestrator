package httpd

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// orchestratorOnlyRoutes are the commands only an Orchestrator V2 orchestrator runs:
// starting sessions (ao spawn, fork, delegate), its follow-ups, ending its wakes, and pausing its routines.
var orchestratorOnlyRoutes = map[string]string{
	"POST /api/v1/sessions":                                            "ao spawn",
	"POST /api/v1/orchestrators":                                       "starting an orchestrator",
	"POST /api/v1/orchestrators/delegate":                              "delegating a task",
	"POST /api/v1/sessions/{sessionId}/fork":                           "forking a session",
	"POST /api/v1/sessions/{sessionId}/follow-ups":                     "ao follow-up",
	"POST /api/v1/sessions/{sessionId}/follow-ups/{followUpId}/cancel": "ao follow-up cancel",
	"POST /api/v1/sessions/{sessionId}/wake/done":                      "ao wake done",
	"POST /api/v1/projects/{id}/routines/{routineId}/pause":            "ao orchestrator routine pause",
}

// workerGuard refuses orchestrator-only commands from an orchestrator's worker in Orchestrator V2:
// only the orchestrator starts workers. A worker still starts its own subagents, and a
// standalone session, in a project with no orchestrator, keeps every command.
type workerGuard struct {
	routes chi.Routes
	mode   func(context.Context) domain.OrchestratorMode
	// orchestratedWorker reports a worker session in a project with a live orchestrator.
	orchestratedWorker func(context.Context, domain.SessionID) bool
}

func (g *workerGuard) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := caller.From(r.Context())
		if id == "" || g.mode == nil || g.orchestratedWorker == nil || r.Method != http.MethodPost {
			next.ServeHTTP(w, r)
			return
		}
		rctx := chi.NewRouteContext()
		if !g.routes.Match(rctx, r.Method, routePath(r)) {
			next.ServeHTTP(w, r)
			return
		}
		command, guarded := orchestratorOnlyRoutes[r.Method+" "+rctx.RoutePattern()]
		if !guarded || g.mode(r.Context()).WithDefault() != domain.OrchestratorModeV2 {
			next.ServeHTTP(w, r)
			return
		}
		if !g.orchestratedWorker(r.Context(), domain.SessionID(id)) {
			next.ServeHTTP(w, r)
			return
		}
		if rctx.RoutePattern() == "/api/v1/sessions" && subagentSpawn(r) {
			next.ServeHTTP(w, r)
			return
		}
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "ORCHESTRATOR_ONLY",
			command+" is for the orchestrator, not a worker. Only the orchestrator starts workers and sets follow-ups. "+
				"If the work needs another worker, report --blocked with what is needed. For help inside this task, use ao subagent start.", nil)
	})
}

// subagentSpawn reports a session start for a subagent, which a worker may make; the body is restored for the handler.
func subagentSpawn(r *http.Request) bool {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxGatedBodyBytes))
	_ = r.Body.Close()
	r.Body = io.NopCloser(bytes.NewReader(body))
	if err != nil {
		return false
	}
	var req struct {
		Kind domain.SessionKind `json:"kind"`
	}
	return json.Unmarshal(body, &req) == nil && req.Kind == domain.KindSubagent
}
