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
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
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
	"POST /api/v1/projects/{id}/orchestrator/ensure-chat":              "starting the orchestrator chat",
}

// projectAdminRoutes add, remove, move or re-wire projects and their repos. In
// Orchestrator V2 the user does that in the app; no agent session does.
// The config routes stay open for rules and routines: the project service
// refuses an agent's change to permissions, env or hooks there.
var projectAdminRoutes = map[string]string{
	"POST /api/v1/projects":                      "ao project add",
	"POST /api/v1/projects/clone":                "cloning a project",
	"POST /api/v1/projects/clone/prepare":        "cloning a project",
	"POST /api/v1/projects/clone/prepare/stream": "cloning a project",
	"POST /api/v1/projects/initialize":           "creating a project",
	"DELETE /api/v1/projects/{id}":               "ao project rm",
	"POST /api/v1/projects/{id}/move":            "moving a project",
	"POST /api/v1/projects/{id}/repos":           "ao project repo add",
	"PATCH /api/v1/projects/{id}/repos/{name}":   "changing a project repo",
	"DELETE /api/v1/projects/{id}/repos/{name}":  "ao project repo rm",
	"PATCH /api/v1/projects/{id}/permissions":    "changing the permission mode",
	"DELETE /api/v1/projects/{id}/permissions":   "changing the permission mode",
}

// workerGuard refuses orchestrator-only commands from an orchestrator's worker in Orchestrator V2:
// only the orchestrator starts workers. A worker still starts its own subagents, and a
// standalone session, in a project with no orchestrator, keeps every command.
type workerGuard struct {
	routes chi.Routes
	mode   func(context.Context) domain.OrchestratorMode
	// orchestratedWorker reports a worker session in a project with a live orchestrator, or a
	// subagent of one: a subagent acts for its worker and may start subagents but not workers.
	orchestratedWorker func(context.Context, domain.SessionID) bool
}

func (g *workerGuard) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := caller.From(r.Context())
		if id == "" || g.mode == nil {
			next.ServeHTTP(w, r)
			return
		}
		rctx := chi.NewRouteContext()
		if !g.routes.Match(rctx, r.Method, routePath(r)) {
			next.ServeHTTP(w, r)
			return
		}
		if command, admin := projectAdminRoutes[r.Method+" "+rctx.RoutePattern()]; admin &&
			g.mode(r.Context()).WithDefault() == domain.OrchestratorModeV2 {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "PROJECT_ADMIN_USER_ONLY",
				command+" is not available to agents in Orchestrator V2. Ask the user to change projects and repos in the app.", nil)
			return
		}
		if g.orchestratedWorker == nil || r.Method != http.MethodPost {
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

// subagentSpawn reports a session start for a subagent, which a worker may make. It reads as much
// as the session controller accepts and hands the handler the whole body: what it read, then the rest.
func subagentSpawn(r *http.Request) bool {
	original := r.Body
	body, err := io.ReadAll(io.LimitReader(original, controllers.MaxSpawnBodyBytes))
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(body), original), original}
	if err != nil {
		return false
	}
	var req struct {
		Kind domain.SessionKind `json:"kind"`
	}
	return json.Unmarshal(body, &req) == nil && req.Kind == domain.KindSubagent
}

// guardSessions is what the worker guard reads about sessions.
type guardSessions interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
	List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error)
}

// orchestratedWorkerCheck reports a worker in a project with a live orchestrator, or a subagent of
// one: a worker's subagent acts for that worker, so it may not start workers either.
func orchestratedWorkerCheck(sessions guardSessions) func(context.Context, domain.SessionID) bool {
	return func(ctx context.Context, id domain.SessionID) bool {
		rec, err := sessions.Get(ctx, id)
		// A subagent may start subagents of its own: walk up to the session they all act for.
		seen := map[domain.SessionID]bool{id: true}
		for err == nil && rec.Kind == domain.KindSubagent && rec.ParentSessionID != "" {
			if seen[rec.ParentSessionID] {
				return false
			}
			seen[rec.ParentSessionID] = true
			rec, err = sessions.Get(ctx, rec.ParentSessionID)
		}
		if err != nil || rec.Kind != domain.KindWorker || rec.ProjectID == "" {
			return false
		}
		active := true
		orchestrators, err := sessions.List(ctx, sessionsvc.ListFilter{ProjectID: rec.ProjectID, Active: &active, OrchestratorOnly: true})
		return err == nil && len(orchestrators) > 0
	}
}
