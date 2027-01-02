package httpd

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// orchestratorOnlyRoutes are the commands only an Orchestrator V2 orchestrator runs:
// starting sessions (ao spawn, fork, delegate), its follow-ups, ending its wakes, and pausing its routines.
var orchestratorOnlyRoutes = map[string]string{
	"POST /api/v1/sessions":                                            "ao spawn",
	"POST /api/v1/cloud-spawns":                                        "ao spawn",
	"POST /api/v1/orchestrators":                                       "starting an orchestrator",
	"POST /api/v1/orchestrators/delegate":                              "delegating a task",
	"POST /api/v1/sessions/{sessionId}/fork":                           "forking a session",
	"POST /api/v1/sessions/{sessionId}/follow-ups":                     "ao follow-up",
	"POST /api/v1/sessions/{sessionId}/follow-ups/{followUpId}/cancel": "ao follow-up cancel",
	"POST /api/v1/sessions/{sessionId}/slack-messages":                 "ao slack send",
	"POST /api/v1/projects/{id}/routines/{routineId}/pause":            "ao orchestrator routine pause",
	"POST /api/v1/projects/{id}/follow-ups/{followUpId}/cancel":        "canceling a follow-up",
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
	"POST /api/v1/sessions/move/clone":           "cloning a project",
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
	"PATCH /api/v1/settings/background-ci":                "changing Background CI",
	"PATCH /api/v1/settings/harness-defaults/{agent}":     "changing an agent's defaults",
	"PATCH /api/v1/settings/orchestrator-mode":            "changing the orchestrator mode",
	"PATCH /api/v1/settings/computer-use":                 "changing computer use",
	"PATCH /api/v1/settings/claude-in-chrome":             "changing browser access",
	"PUT /api/v1/received-skills/{device}/{folder}":       "changing the skills shared with this computer",
	"DELETE /api/v1/received-skills/{device}/{folder}":    "changing the skills shared with this computer",
	"DELETE /api/v1/received-skills/{device}":             "changing the skills shared with this computer",
	"POST /api/v1/cloud-access-requests/{cloudSessionId}": "letting a Cloud session use this computer",
	"POST /api/v1/access/tokens":                          "ao token create",
	"DELETE /api/v1/access/tokens/{tokenId}":              "ao token revoke",
}

// switchRoutes move a session to another agent or account, or resume it there. In Orchestrator V2 an
// orchestrator or its worker switches only itself and the sessions it started.
var switchRoutes = map[string]bool{
	"POST /api/v1/sessions/{sessionId}/provider-switch":                  true,
	"POST /api/v1/sessions/{sessionId}/conversation/fresh-session":       true,
	"POST /api/v1/sessions/{sessionId}/conversation/switch-and-continue": true,
	"POST /api/v1/sessions/{sessionId}/conversation/usage-limit/resume":  true,
	"PUT /api/v1/agents/accounts/sessions/{sessionId}":                   true,
	"PUT /api/v1/agents/accounts/sessions/{sessionId}/next":              true,
}

// workerGuard refuses orchestrator-only commands from an orchestrator's worker in Orchestrator V2:
// only the orchestrator starts workers. A worker still starts its own subagents, and a
// standalone session, in a project with no orchestrator, keeps every command.
type workerGuard struct {
	routes chi.Routes
	mode   func(context.Context) domain.OrchestratorMode
	// loadMode is mode with its read error, for refusals that must not read a failure as V1. Nil falls back to mode.
	loadMode func(context.Context) (domain.OrchestratorMode, error)
	// orchestratedWorker reports a worker session in a project with a live orchestrator, or a
	// subagent of one: a subagent acts for its worker and may start subagents but not workers.
	orchestratedWorker func(context.Context, domain.SessionID) bool
	// maySwitch reports whether caller may switch target (switchRoutes).
	maySwitch func(ctx context.Context, caller, target domain.SessionID) (bool, error)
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
		if code, message := userOnly(r, r.Method+" "+rctx.RoutePattern()); code != "" {
			mode, err := g.currentMode(r.Context())
			if err != nil {
				envelope.WriteError(w, r, err)
				return
			}
			if mode == domain.OrchestratorModeV2 {
				envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", code, message, nil)
				return
			}
		}
		if g.maySwitch != nil && switchRoutes[r.Method+" "+rctx.RoutePattern()] {
			mode, err := g.currentMode(r.Context())
			allowed := true
			if err == nil && mode == domain.OrchestratorModeV2 {
				target := rctx.URLParam("sessionId")
				if unescaped, unescapeErr := url.PathUnescape(target); unescapeErr == nil {
					target = unescaped
				}
				// The account route trims the id too.
				allowed, err = g.maySwitch(r.Context(), domain.SessionID(id), domain.SessionID(strings.TrimSpace(target)))
			}
			if err != nil {
				envelope.WriteError(w, r, err)
				return
			}
			if !allowed {
				envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "NOT_YOUR_WORKER",
					"That session is not one of your workers. An agent can switch only itself and the sessions it started. Ask the user to switch this one.", nil)
				return
			}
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
		if route == "PATCH /api/v1/settings/harness-defaults/{agent}" {
			command = agentDefaultsChange(r)
		}
		return "SETTINGS_USER_ONLY", command + " is not available to agents in Orchestrator V2. Ask the user to do it in the app."
	}
	switch route {
	case "POST /api/v1/sessions/{sessionId}/provider-switch", "POST /api/v1/sessions/{sessionId}/conversation/fresh-session",
		"POST /api/v1/sessions/{sessionId}/conversation/switch-and-continue":
		if !switchLoosens(r) {
			return "", ""
		}
		return "SWITCH_PERMISSION_USER_ONLY", "An agent can switch a session to auto or a stricter permission mode in Orchestrator V2, not to one that bypasses permissions. Ask the user to do it in the app."
	}
	if route == "PATCH /api/v1/sessions/{sessionId}/conversation/config-options/{configId}" && configOptionLoosens(r) {
		return "SWITCH_PERMISSION_USER_ONLY", "An agent can switch a session to auto or a stricter permission mode in Orchestrator V2, not to one that bypasses permissions. Ask the user to do it in the app."
	}
	return "", ""
}

// maxAgentDefaultsPeek bounds what is read only to word a refusal; a longer body is named as a whole.
const maxAgentDefaultsPeek = 1 << 20

// agentDefaultsChange names the one agent default a request changes, or the defaults as a whole.
func agentDefaultsChange(r *http.Request) string {
	body, err := peekBodyUpTo(r, maxAgentDefaultsPeek+1)
	var req controllers.UpdateHarnessDefaultRequest
	var changes []string
	if err == nil && len(body) <= maxAgentDefaultsPeek && json.Unmarshal(body, &req) == nil {
		if req.DefaultModel != nil {
			changes = append(changes, "default model")
		}
		if req.DefaultEffort != nil {
			changes = append(changes, "default effort")
		}
		if req.Permissions != nil {
			changes = append(changes, "default permission mode")
		}
		if req.DisabledModels != nil {
			changes = append(changes, "hidden models")
		}
	}
	if len(changes) != 1 {
		changes = []string{"defaults"}
	}
	return "changing an agent's " + changes[0]
}

// switchLoosens reports a session switch that asks for more than Auto, or that cannot be read.
func switchLoosens(r *http.Request) bool {
	body, err := peekBody(r)
	if err != nil {
		return true
	}
	var req struct {
		TargetHarness  domain.AgentHarness   `json:"targetHarness"`
		PermissionMode domain.PermissionMode `json:"permissionMode"`
		ConfigOptions  map[string]struct {
			Value   string `json:"value"`
			Enabled *bool  `json:"enabled"`
		} `json:"configOptions"`
	}
	if json.Unmarshal(body, &req) != nil || domain.AgentHarness(strings.TrimSpace(string(req.TargetHarness))) == domain.HarnessUnreal {
		return true
	}
	targetHarness := domain.AgentHarness(strings.TrimSpace(string(req.TargetHarness)))
	for rawKey, opt := range req.ConfigOptions {
		key := strings.TrimSpace(rawKey)
		if !isPermissionModeConfigID(key) {
			continue
		}
		if opt.Enabled != nil || !configOptionModeSafe(opt.Value, targetHarness, true) {
			return true
		}
	}
	mode := domain.PermissionMode(strings.TrimSpace(string(req.PermissionMode)))
	switch mode {
	case "", domain.PermissionModeAcceptEdits, domain.PermissionModeAuto:
		return false
	}
	// "default" asks on most agents and is full access on Codex; with no agent named it could be either.
	return targetHarness == "" || domain.PortablePermissionMode(targetHarness, mode) == domain.PermissionModeBypassPermissions
}

func configOptionLoosens(r *http.Request) bool {
	configID := strings.TrimSpace(configIDFromPath(r.URL.Path))
	if !isPermissionModeConfigID(configID) {
		return false
	}
	body, err := peekBody(r)
	if err != nil {
		return true
	}
	var req struct {
		Value   string `json:"value"`
		Enabled *bool  `json:"enabled"`
	}
	if json.Unmarshal(body, &req) != nil || req.Enabled != nil {
		return true
	}
	return !configOptionModeSafe(req.Value, "", false)
}

func configIDFromPath(path string) string {
	idx := strings.LastIndex(path, "/")
	if idx < 0 {
		return ""
	}
	return path[idx+1:]
}

func isPermissionModeConfigID(id string) bool {
	return strings.EqualFold(id, "mode") || strings.EqualFold(id, "permissions-mode")
}

func configOptionModeSafe(raw string, targetHarness domain.AgentHarness, requireKnownTargetForDefault bool) bool {
	value := strings.TrimSpace(raw)
	switch value {
	case "manual", "acceptEdits", "accept-edits", "auto_edit", "auto-accept", "auto", "plan", "dontAsk",
		"ao-default", "ao-accept-edits", "ao-auto", "ao-auto-approve", "build":
		return true
	case "default":
		if requireKnownTargetForDefault {
			return targetHarness != "" && targetHarness != domain.HarnessCodex
		}
		return true
	default:
		// Refuse bypassPermissions, ao-bypass, bypass, yolo, empty, and any unrecognized mode.
		return false
	}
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
	return peekBodyUpTo(r, controllers.MaxSpawnBodyBytes)
}

func peekBodyUpTo(r *http.Request, limit int64) ([]byte, error) {
	original := r.Body
	body, err := io.ReadAll(io.LimitReader(original, limit))
	rest := io.Reader(original)
	if err != nil {
		rest = failedRead{err}
	}
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(body), rest), original}
	return body, err
}

// failedRead repeats a body's read error, which net/http reports only once.
type failedRead struct{ err error }

func (f failedRead) Read([]byte) (int, error) { return 0, f.err }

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

// maySwitchCheck lets an orchestrator, its worker or their subagent switch itself and the
// sessions it started; an orchestrator also those of the ended orchestrator it replaced.
// A session in a project with no orchestrator is not held to this. A caller whose owner
// cannot be told is; one that cannot be read is an error.
func maySwitchCheck(sessions interface {
	guardSessions
	GetRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error)
}) func(context.Context, domain.SessionID, domain.SessionID) (bool, error) {
	record := func(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
		rec, err := sessions.GetRecord(ctx, id)
		var apiErr *apierr.Error
		if errors.As(err, &apiErr) && apiErr.Kind == apierr.KindNotFound {
			return rec, false, nil
		}
		return rec, err == nil, err
	}
	standalone := func(ctx context.Context, rec domain.SessionRecord) (bool, error) {
		seen := map[domain.SessionID]bool{rec.ID: true}
		for rec.Kind == domain.KindSubagent {
			parent, found, err := record(ctx, rec.ParentSessionID)
			if err != nil || !found || seen[parent.ID] {
				return false, err
			}
			seen[parent.ID] = true
			rec = parent
		}
		if rec.Kind != domain.KindWorker || rec.ProjectID == "" {
			return rec.Kind == domain.KindWorker, nil
		}
		active := true
		orchestrators, err := sessions.List(ctx, sessionsvc.ListFilter{ProjectID: rec.ProjectID, Active: &active, OrchestratorOnly: true})
		return err == nil && len(orchestrators) == 0, err
	}
	return func(ctx context.Context, from, to domain.SessionID) (bool, error) {
		if from == to {
			return true, nil
		}
		self, found, err := record(ctx, from)
		if err != nil {
			return false, err
		}
		if found {
			if free, err := standalone(ctx, self); free || err != nil {
				return free, err
			}
		}
		// An unknown target goes on, for the route's own 404.
		target, targetFound, err := record(ctx, to)
		if err != nil || !targetFound || target.ParentSessionID == from {
			return err == nil, err
		}
		if !found || self.Kind != domain.KindOrchestrator || self.ProjectID == "" || target.ParentSessionID == "" || target.ProjectID != self.ProjectID {
			return false, nil
		}
		parent, found, err := record(ctx, target.ParentSessionID)
		return found && parent.Kind == domain.KindOrchestrator && parent.IsTerminated && parent.ProjectID == self.ProjectID, err
	}
}
