// Package httpd builds and runs the daemon's HTTP surface: middleware, health
// probes, daemon control, REST APIs, and terminal WebSocket routing.
package httpd

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/daemonmeta"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/terminal"
)

// ControlDeps carries the daemon-control hooks the router exposes, such as the
// callback that requests a graceful shutdown.
type ControlDeps struct {
	RequestShutdown      func()
	RequestAgentShutdown func(appRunID string) bool
	// IPv6Loopback reports that the daemon also serves [::1] at its port; the
	// health probes carry it as ipv6Loopback.
	IPv6Loopback bool
}

// NewRouterWithControl builds the root router with the standard middleware
// stack, the API surface, and the daemon-control hooks wired from ControlDeps.
// Missing Managers in deps keep routes registered but return OpenAPI-backed 501
// responses.
//
// Middleware order (outermost first):
//
//	RequestID     → attach a request id for correlation
//	requestLogger → slog-backed access log + 5xx telemetry, carries the request id
//	recoverer     → turn a handler panic into 500 instead of crashing the daemon
//	accessGate    → resolve the caller; hold a caller with a grant to the action catalog
//	rendererOrigin → exact renderer-origin boundary for Codex account management
//	                 and computer use
//	cors          → CORS allowlist for the Electron renderer / dev origins
//	surface       → tag the request desktop/mobile/cli for product telemetry
//
// The per-request timeout is deliberately not global: it wraps only bounded
// REST routes, never long-lived terminal streams or health probes.
func NewRouterWithControl(cfg config.Config, log *slog.Logger, termMgr *terminal.Manager, deps APIDeps, control ControlDeps) chi.Router {
	log = loggerOrDefault(log)
	deps = normalizeAPIDeps(deps, log)
	r := chi.NewRouter()
	api := newAPIWithLogger(cfg, deps, log)

	r.Use(middleware.RequestID)
	r.Use(caller.Middleware)
	r.Use(requestLogger(log, deps.Telemetry))
	r.Use(recoverTelemetry(log, deps.Telemetry))
	gate := newAccessGate(deps.Access, r, deps.Sessions)
	api.access.Check = gate.check
	api.conversations.Root = r
	r.Use(gate.middleware)
	guard := &workerGuard{routes: r, sessions: deps.Sessions, mode: deps.OrchestratorMode, loadMode: deps.LoadOrchestratorMode}
	if deps.Sessions != nil {
		guard.orchestratedWorker = orchestratedWorkerCheck(deps.Sessions)
	}
	r.Use(guard.middleware)
	v2Guard := &v2OrchestratorGuard{routes: r, mode: deps.LoadOrchestratorMode}
	if v2Guard.mode == nil && deps.OrchestratorMode != nil {
		v2Guard.mode = func(ctx context.Context) (domain.OrchestratorMode, error) { return deps.OrchestratorMode(ctx), nil }
	}
	if deps.Sessions != nil {
		v2Guard.orchestrator = orchestratorSessionCheck(deps.Sessions)
	}
	r.Use(v2Guard.middleware)
	// Account-management and computer-use routes retain their exact
	// renderer-only boundary, even for authenticated LAN callers, and so do
	// mobile controls. Check before CORS can answer a preflight.
	r.Use(rendererOriginMiddleware(cfg.AllowedOrigins))
	r.Use(mobileControlOriginMiddleware(cfg.AllowedOrigins))
	r.Use(corsMiddleware(cfg.AllowedOrigins))
	r.Use(requestSurfaceMiddleware(cfg.AllowedOrigins))
	r.Use(previewOriginMiddleware(api.sessions))

	// JSON envelopes for unmatched routes / methods — chi's defaults are
	// text/plain, which would break consumers that parse every response as
	// the locked APIError shape.
	r.NotFound(notFoundJSON)
	r.MethodNotAllowed(methodNotAllowedJSON)

	mountHealth(r, cfg, control.IPv6Loopback)
	mountTerminalMux(r, termMgr, log, cfg.AllowedOrigins)
	mountControl(r, control)
	mountAwake(r, &controllers.AwakeController{Svc: deps.Awake})
	api.Register(r)

	return r
}

func previewOriginMiddleware(sessions *controllers.SessionsController) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if sessions != nil && sessions.PreviewOrigin(w, r) {
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// mountHealth registers the liveness and readiness probes the Electron
// supervisor polls before letting the renderer connect.
func mountHealth(r chi.Router, cfg config.Config, ipv6Loopback bool) {
	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		envelope.WriteJSON(w, http.StatusOK, daemonProbePayload("ok", cfg, ipv6Loopback))
	})
	r.Get("/readyz", func(w http.ResponseWriter, _ *http.Request) {
		envelope.WriteJSON(w, http.StatusOK, daemonProbePayload("ready", cfg, ipv6Loopback))
	})
}

// mountControl registers the loopback daemon-control endpoints. /shutdown is
// unauthenticated and state-changing, so it is gated by localControlRequest to
// keep a browser the user happens to have open (CSRF / DNS-rebinding) or a
// remote client from being able to kill the daemon.
func mountControl(r chi.Router, deps ControlDeps) {
	if deps.RequestShutdown == nil {
		return
	}
	r.Post("/shutdown", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]any{
				"status":  "forbidden",
				"service": daemonmeta.ServiceName,
			})
			return
		}
		var in struct {
			StopAgents bool   `json:"stopAgents"`
			AppRunID   string `json:"appRunId"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 1024))
		if err := decoder.Decode(&in); err != nil && !errors.Is(err, io.EOF) {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid shutdown request", nil)
			return
		}
		if in.StopAgents {
			if deps.RequestAgentShutdown == nil {
				envelope.WriteAPIError(w, req, http.StatusNotImplemented, "not_implemented", "AGENT_SHUTDOWN_UNAVAILABLE", "Agent shutdown is unavailable", nil)
				return
			}
			if !deps.RequestAgentShutdown(in.AppRunID) {
				envelope.WriteAPIError(w, req, http.StatusConflict, "conflict", "DAEMON_OWNER_CHANGED", "This desktop no longer owns the daemon", nil)
				return
			}
		}
		envelope.WriteJSON(w, http.StatusAccepted, map[string]any{
			"status":  "shutting_down",
			"service": daemonmeta.ServiceName,
			"pid":     os.Getpid(),
		})
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		// Start shutdown only after the accepted response has had a chance to
		// leave this handler. Otherwise http.Server.Shutdown can observe the
		// /shutdown request itself as still active and wait until its graceful
		// deadline under the race detector.
		time.AfterFunc(10*time.Millisecond, deps.RequestShutdown)
	})
}

// localControlRequest reports whether a control request is a trusted local
// caller. The Go CLI client addresses the daemon by its loopback host and
// never sets an Origin header; a cross-site browser fetch always carries an
// Origin, and a DNS-rebinding attempt resolves a non-loopback Host. Rejecting
// either closes the CSRF/rebinding vector while leaving the CLI unaffected.
func localControlRequest(r *http.Request) bool {
	if r.Header.Get("Origin") != "" {
		return false
	}
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	switch host {
	case "127.0.0.1", "::1", "localhost":
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// daemonProbePayload is shared by /healthz and /readyz. Dependency
// initialization happens before the server is constructed, so a listening
// daemon is ready to answer requests.
//
// ipv6Loopback says the daemon also serves [::1] at its port, so a *.localhost
// name the desktop uses for event streams reaches this daemon.
func daemonProbePayload(status string, cfg config.Config, ipv6Loopback bool) map[string]any {
	payload := map[string]any{
		"status":       status,
		"service":      daemonmeta.ServiceName,
		"pid":          os.Getpid(),
		"ipv6Loopback": ipv6Loopback,
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		payload["executablePath"] = exe
	}
	if cwd, err := os.Getwd(); err == nil && cwd != "" {
		payload["workingDirectory"] = cwd
	}
	if cfg.StartupWorkingDirectory != "" {
		payload["startupWorkingDirectory"] = cfg.StartupWorkingDirectory
	}
	// AO_APPIMAGE is set by the Electron app at spawn time when it runs from an
	// AppImage. The value is the stable outer .AppImage file path, which the
	// app's daemon identity check compares instead of the transient
	// /tmp/.mount_* executable path (regenerated on every AppImage launch).
	if appImage := os.Getenv("AO_APPIMAGE"); appImage != "" {
		payload["appImagePath"] = appImage
	}
	return payload
}

// Wake policy can alter host power and remains desktop/loopback-only.
func mountAwake(r chi.Router, c *controllers.AwakeController) {
	r.Get("/api/v1/awake", c.Status)
	r.Get("/api/v1/awake/observations", c.Observe)
	r.Post("/api/v1/awake/sessions", c.Start)
	r.Post("/api/v1/awake/sessions/{awakeId}/end", c.End)
	r.Post("/api/v1/awake/sessions/{awakeId}/extend", c.Extend)
	r.Put("/api/v1/awake/settings", c.Settings)
	r.Put("/api/v1/awake/rules", c.Rules)
	r.Post("/api/v1/awake/low-power/authorize", c.AuthorizeLowPower)
	r.Post("/api/v1/awake/low-power/revoke", c.RevokeLowPower)
	r.Post("/api/v1/awake/stop", c.Stop)
	r.Post("/api/v1/awake/resume", c.Resume)
	r.Post("/api/v1/awake/recover", c.Recover)
	r.Delete("/api/v1/awake/history", c.ClearHistory)
	r.Post("/api/v1/awake/downloads", c.Downloads)
}
