package httpd

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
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
	"POST /api/v1/repo-setup/apply":              "setting up a repo",
	"POST /api/v1/repo-setup/apply/stream":       "setting up a repo",
}

// userSettingRoutes decide what agents may do on this machine: the app-wide
// permission defaults, the orchestrator mode, machine access and agent tokens.
// In Orchestrator V2 only the user changes them.
var userSettingRoutes = map[string]string{
	"PATCH /api/v1/settings/harness-defaults/{agent}": "changing an agent's default permission mode",
	"PATCH /api/v1/settings/orchestrator-mode":        "changing the orchestrator mode",
	"PATCH /api/v1/settings/computer-use":             "changing computer use",
	"PATCH /api/v1/settings/claude-in-chrome":         "changing browser access",
	"POST /api/v1/access/tokens":                      "ao token create",
	"DELETE /api/v1/access/tokens/{tokenId}":          "ao token revoke",
}

// workerGuard refuses orchestrator-only commands from an orchestrator's worker in Orchestrator V2:
// only the orchestrator starts workers. A worker still starts its own subagents, and a
// standalone session, in a project with no orchestrator, keeps every command.
type workerGuard struct {
	sessions guardSessions
	routes   chi.Routes
	mode     func(context.Context) domain.OrchestratorMode
	// loadMode is mode with its read error, for refusals that must not read a failure as V1. Nil falls back to mode.
	loadMode func(context.Context) (domain.OrchestratorMode, error)
	// orchestratedWorker reports a worker session in a project with a live orchestrator, or a
	// subagent of one: a subagent acts for its worker and may start subagents but not workers.
	orchestratedWorker func(context.Context, domain.SessionID) bool
}

func (g *workerGuard) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := caller.From(r.Context())
		if id == "" {
			if access.CallerFrom(r.Context()).Kind == access.CallerToken && ((r.Method != http.MethodGet && !(r.Method == http.MethodPost && r.URL.Path == "/api/v1/access/check")) || r.Header.Get("Upgrade") != "") {
				envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "SESSION_SCOPE_REQUIRED", "Use a scoped session credential for agent actions.", nil)
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		rctx := chi.NewRouteContext()
		if r.Header.Get("Upgrade") != "" || !g.routes.Match(rctx, r.Method, routePath(r)) {
			notFoundJSON(w, r)
			return
		}
		route := r.Method + " " + rctx.RoutePattern()
		if code, message := userOnly(r, route); code != "" {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", code, message, nil)
			return
		}
		if g.sessions == nil || !g.permitted(r, rctx, domain.SessionID(id)) {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "SESSION_SCOPE_REQUIRED", "Only the operator can authorize this action outside the current task.", nil)
			return
		}
		if g.mode == nil || g.orchestratedWorker == nil || r.Method != http.MethodPost {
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

func (g *workerGuard) currentMode(ctx context.Context) (domain.OrchestratorMode, error) {
	if g.loadMode == nil {
		return g.mode(ctx).WithDefault(), nil
	}
	mode, err := g.loadMode(ctx)
	return mode.WithDefault(), err
}

// userOnly names why an agent may not make this request in Orchestrator V2, or "".
func userOnly(r *http.Request, route string) (code, message string) {
	if command, ok := projectAdminRoutes[route]; ok {
		return "PROJECT_ADMIN_USER_ONLY", command + " is not available to agents in Orchestrator V2. Ask the user to change projects and repos in the app."
	}
	if command, ok := userSettingRoutes[route]; ok {
		return "SETTINGS_USER_ONLY", command + " is not available to agents in Orchestrator V2. Ask the user to do it in the app."
	}
	return "", ""
}

func (g *workerGuard) permitted(r *http.Request, rc *chi.Context, id domain.SessionID) bool {
	if r.URL.Path == "/readyz" || r.URL.Path == "/healthz" {
		return r.Method == http.MethodGet
	}
	src, err := g.sessions.Get(r.Context(), id)
	if err != nil || src.ID != id || src.IsTerminated {
		return false
	}
	path := rc.RoutePattern()
	if p := rc.URLParam("id"); strings.HasPrefix(path, "/api/v1/projects/") && p != "" && p != string(src.ProjectID) {
		return false
	}
	if target := domain.SessionID(rc.URLParam("sessionId")); target != "" {
		dst, err := g.sessions.Get(r.Context(), target)
		if err != nil || dst.ProjectID != src.ProjectID || dst.ID != target {
			return false
		}
		if target != id && dst.ParentSessionID != id && src.ParentSessionID != target && src.Kind != domain.KindOrchestrator {
			return false
		}
		directChild := src.ProjectID != "" && dst.ParentSessionID == id && src.BotID == dst.BotID &&
			(src.Kind == domain.KindOrchestrator && dst.Kind == domain.KindWorker || dst.Kind == domain.KindSubagent && src.Kind != domain.KindSubagent)
		if r.Method == http.MethodGet {
			switch path {
			case "/api/v1/sessions/{sessionId}/conversation", "/api/v1/sessions/{sessionId}/history", "/api/v1/sessions/{sessionId}/task", "/api/v1/sessions/{sessionId}/background-tasks":
				return id == target || directChild
			}
			switch path {
			case "/api/v1/sessions/{sessionId}", "/api/v1/sessions/{sessionId}/activity", "/api/v1/sessions/{sessionId}/artifacts", "/api/v1/sessions/{sessionId}/diff", "/api/v1/sessions/{sessionId}/changes":
				return true
			}
			return false
		}
		switch path {
		case "/api/v1/sessions/{sessionId}/activity", "/api/v1/sessions/{sessionId}/activity/codewhale", "/api/v1/sessions/{sessionId}/artifact-registrations", "/api/v1/sessions/{sessionId}/preview":
			return id == target
		case "/api/v1/sessions/{sessionId}/send":
			nativeWorker := src.Kind == domain.KindOrchestrator && dst.Kind == domain.KindWorker && dst.Mode == domain.SessionModeTUI &&
				dst.Harness == domain.HarnessClaudeCode && dst.Metadata.IsDirectCheckout()
			return directChild && target != id && (dst.Mode == domain.SessionModeChat || nativeWorker) && !dst.IsTerminated &&
				(dst.Metadata.WorkspacePath != "" || dst.Kind == domain.KindSubagent && src.Metadata.WorkspacePath != "")
		case "/api/v1/sessions/{sessionId}/reviews/trigger", "/api/v1/sessions/{sessionId}/stop-turn", "/api/v1/sessions/{sessionId}/follow-ups":
			return src.Kind == domain.KindOrchestrator && dst.Kind == domain.KindWorker
		}
		return false
	}
	if r.Method == http.MethodGet {
		switch path {
		case "/api/v1/projects/{id}":
			return src.ProjectID != "" && rc.URLParam("id") == string(src.ProjectID)
		case "/api/v1/sessions":
			return src.ProjectID != "" && r.URL.Query().Get("project") == string(src.ProjectID)
		case "/api/v1/access/whoami", "/api/v1/access/actions", "/api/v1/agents":
			return true
		case "/api/v1/reports":
			return src.ProjectID != "" && r.URL.Query().Get("projectId") == string(src.ProjectID)
		}
	}
	if r.Method != http.MethodPost {
		return false
	}
	switch path {
	case "/api/v1/access/check":
		return true
	case "/api/v1/reports":
		data, err := peekBody(r)
		var req controllers.CreateReportRequest
		return err == nil && json.Unmarshal(data, &req) == nil && src.ProjectID != "" && req.SessionID == string(id)
	case "/api/v1/orchestrators/delegate":
		data, err := peekBody(r)
		var req controllers.DelegateTaskRequest
		return src.Kind == domain.KindOrchestrator && err == nil && json.Unmarshal(data, &req) == nil && req.ProjectID == src.ProjectID && req.ApprovalMode == ""
	case "/api/v1/sessions":
		data, err := peekBody(r)
		var req controllers.SpawnSessionRequest
		if err != nil || json.Unmarshal(data, &req) != nil || src.ProjectID == "" || req.ParentSessionID != id || req.ApprovalMode != "" || req.SenderSessionID != "" && req.SenderSessionID != id {
			return false
		}
		inheritsProject := req.Kind == domain.KindSubagent && req.ProjectID == "" && req.SenderSessionID == id
		if !inheritsProject && req.ProjectID != src.ProjectID {
			return false
		}
		return src.Kind == domain.KindOrchestrator && (req.Kind == "" || req.Kind == domain.KindWorker) || src.Kind != domain.KindSubagent && req.Kind == domain.KindSubagent
	}
	return false
}

// subagentSpawn reports a session start for a subagent, which a worker may make. It reads as much
// as the session controller accepts and hands the handler the whole body: what it read, then the rest.
func subagentSpawn(r *http.Request) bool {
	body, err := peekBody(r)
	if err != nil {
		return false
	}
	var req struct {
		Kind domain.SessionKind `json:"kind"`
	}
	return json.Unmarshal(body, &req) == nil && req.Kind == domain.KindSubagent
}

// peekBody reads as much of the body as the session controller accepts and puts it back for the handler.
func peekBody(r *http.Request) ([]byte, error) {
	original := r.Body
	body, err := io.ReadAll(io.LimitReader(original, controllers.MaxSpawnBodyBytes))
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(body), original), original}
	return body, err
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
