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
	"runtime"
	"strings"
	"sync"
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
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/computeruse"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
	"github.com/aoagents/agent-orchestrator/backend/internal/terminal"
	"github.com/aoagents/agent-orchestrator/backend/pkg/messagefiles"
)

// ControlDeps carries the daemon-control hooks the router exposes, such as the
// callback that requests a graceful shutdown.
type ControlDeps struct {
	RequestShutdown      func()
	RequestAgentShutdown func(appRunID string, approvedWork []string) bool
	checkQuit            func(context.Context) quitCheck
	RequestForceStop     func()
	RequestExplicitStop  func()
	ActiveWorkers        func(context.Context) ([]string, error)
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
	r.Use(caller.RefuseHost)
	r.Use(requestLogger(log, deps.Telemetry))
	r.Use(recoverTelemetry(log, deps.Telemetry))
	gate := newAccessGate(deps.Access, r, deps.Sessions)
	api.access.Check = gate.check
	api.conversations.Root = r
	api.conversations.Sessions = api.sessions
	r.Use(gate.middleware)
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			if isFileCommand(req) {
				route := chi.NewRouteContext()
				if r.Match(route, req.Method, routePath(req)) {
					switch route.RoutePattern() {
					case "/api/v1/sessions", "/api/v1/cloud-spawns", "/api/v1/sessions/{sessionId}/send", "/api/v1/sessions/{sessionId}/conversation/steer-or-send":
						decoded, finish := openFileCommand(w, req)
						defer finish()
						if decoded == nil {
							return
						}
						req = decoded
					}
				}
			}
			next.ServeHTTP(w, req)
		})
	})
	guard := &workerGuard{routes: r, mode: deps.OrchestratorMode, loadMode: deps.LoadOrchestratorMode}
	if deps.Sessions != nil {
		guard.orchestratedWorker = orchestratedWorkerCheck(deps.Sessions)
		guard.maySwitch = maySwitchCheck(deps.Sessions)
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
	mountTelemetry(r, cfg, deps.Telemetry, deps.SessionStateCounts)
	mountSessionStates(r, deps.SessionStateCounts, deps.SessionStatesQuit, deps.LoadOrchestratorMode)
	mountUsageFlush(r, deps.UsageFlush)
	mountTelemetryIdentity(r, deps.TelemetryIdentity)
	mountMobile(r, deps.Mobile)
	mountBrowserLive(r, deps.BrowserLive)
	mountAwake(r, &controllers.AwakeController{Svc: deps.Awake})
	mountMobileDevices(r, &controllers.MobileDevicesController{Registry: deps.DeviceRoster, Presence: deps.DeviceLive, Access: deps.DeviceAccess})
	api.Register(r)

	return r
}

func mountUsageFlush(r chi.Router, flush func(context.Context)) {
	if flush == nil {
		return
	}
	r.Post("/internal/telemetry/usage-flush", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]any{
				"status": "forbidden", "service": daemonmeta.ServiceName,
			})
			return
		}
		flush(req.Context())
		w.WriteHeader(http.StatusNoContent)
	})
}

// mountSessionStates serves the desktop main process (loopback, no Origin):
// the live-session status counts for the ao.app.active heartbeat, and the
// quit call that sends ao.sessions.state_snapshot and the open
// ao.sessions.state_rollup. Counts and mode only: no session IDs or names.
func mountSessionStates(r chi.Router, counts func(context.Context) map[string]any, quit func(context.Context, string, bool), loadMode func(context.Context) (domain.OrchestratorMode, error)) {
	forbidden := func(w http.ResponseWriter) {
		envelope.WriteJSON(w, http.StatusForbidden, map[string]any{"status": "forbidden", "service": daemonmeta.ServiceName})
	}
	r.Get("/internal/telemetry/session-states", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			forbidden(w)
			return
		}
		out := map[string]any{}
		if counts != nil {
			if c := counts(req.Context()); c != nil {
				out = c
			}
		}
		if loadMode != nil {
			if mode, err := loadMode(req.Context()); err == nil {
				out["orchestrator_mode"] = mode
			}
		}
		envelope.WriteJSON(w, http.StatusOK, out)
	})
	r.Post("/internal/telemetry/session-states/quit", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			forbidden(w)
			return
		}
		var in struct {
			Method string `json:"method"`
			// Result is the desktop's quit result: "hidden_to_tray" is a close
			// to the menu bar; anything else (or none) is a quit.
			Result string `json:"result"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, req.Body, 1024)).Decode(&in); err != nil && !errors.Is(err, io.EOF) {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid quit telemetry request", nil)
			return
		}
		if quit != nil {
			quit(req.Context(), in.Method, in.Result == "hidden_to_tray")
		}
		w.WriteHeader(http.StatusNoContent)
	})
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
	if deps.checkQuit != nil {
		r.Get("/shutdown", func(w http.ResponseWriter, req *http.Request) {
			if !localControlRequest(req) || req.Header.Get("X-AO-Quit-Check") != "1" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			envelope.WriteJSON(w, http.StatusOK, deps.checkQuit(req.Context()))
		})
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
			StopAgents         bool     `json:"stopAgents"`
			AppRunID           string   `json:"appRunId"`
			ApprovedWork       []string `json:"approvedWork"`
			CheckActiveWorkers bool     `json:"checkActiveWorkers"`
			Force              bool     `json:"force"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 1<<20))
		if err := decoder.Decode(&in); err != nil && !errors.Is(err, io.EOF) {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid shutdown request", nil)
			return
		}
		if in.CheckActiveWorkers && !in.Force && deps.ActiveWorkers != nil {
			active, err := deps.ActiveWorkers(req.Context())
			if err != nil {
				envelope.WriteAPIError(w, req, http.StatusInternalServerError, "internal_error", "ACTIVE_WORKERS_CHECK_FAILED", "Could not inspect active worker sessions", nil)
				return
			}
			if len(active) > 0 {
				msg := "cannot stop daemon while worker sessions are active: " + strings.Join(active, ", ") + " (re-run with --force to terminate them)"
				envelope.WriteAPIError(w, req, http.StatusConflict, "conflict", "ACTIVE_WORKERS_RUNNING", msg, map[string]any{
					"activeSessions": active,
				})
				return
			}
		}
		if in.StopAgents {
			if deps.RequestAgentShutdown == nil {
				envelope.WriteAPIError(w, req, http.StatusNotImplemented, "not_implemented", "AGENT_SHUTDOWN_UNAVAILABLE", "Agent shutdown is unavailable", nil)
				return
			}
			if !deps.RequestAgentShutdown(in.AppRunID, in.ApprovedWork) {
				envelope.WriteAPIError(w, req, http.StatusConflict, "conflict", "DAEMON_OWNER_CHANGED", "This desktop no longer owns the daemon", nil)
				return
			}
		}
		if in.CheckActiveWorkers {
			if in.Force {
				if deps.RequestForceStop != nil {
					deps.RequestForceStop()
				}
			} else if deps.RequestExplicitStop != nil {
				deps.RequestExplicitStop()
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

// mountMobile registers the Connect Mobile control routes: status, enable,
// disable, and regenerate. These toggle the LAN bridge that lets a phone reach
// the daemon. They must be reachable from the desktop renderer — a browser
// context that always sends an Origin header — so they are NOT gated by
// localControlRequest (which rejects any Origin-bearing request and is meant for
// the CLI). The "phone must never toggle its own access" invariant is enforced
// on the LAN listener instead, by lanControlBlock, which 404s /api/v1/mobile on
// the 0.0.0.0 socket the phone reaches — a transport-based check that cannot be
// spoofed with a forged Host header. On the loopback listener these routes are
// protected by mobileControlOriginMiddleware: exact renderer origins or native
// requests without browser metadata, independent of general preview CORS.
func mountMobile(r chi.Router, c *controllers.MobileController) {
	if c == nil {
		return
	}
	r.Get("/api/v1/mobile/status", c.Status)
	r.Post("/api/v1/mobile/enable", c.Enable)
	r.Post("/api/v1/mobile/enable-lan-only", c.EnableLANOnly)
	r.Post("/api/v1/mobile/enable-tunnel-only", c.EnableTunnelOnly)
	r.Post("/api/v1/mobile/remote-access", c.StartRemoteAccess)
	r.Post("/api/v1/mobile/disable", c.Disable)
	r.Post("/api/v1/mobile/regenerate", c.Regenerate)
	r.Post("/api/v1/mobile/secure-pairing", c.SecurePairing)
	r.Post("/api/v1/mobile/keep-awake", c.KeepAwake)
	r.Post("/api/v1/remote-host/account-token", c.IssueAccountToken)
	r.Post("/api/v1/remote-host/devices", c.PairDevice)
	r.Post("/api/v1/mobile/pairing-code", c.NewPairingCode)
	r.Post("/api/v1/mobile/require-device-credentials", c.RequireDeviceCredentials)
	r.Post("/api/v1/mobile/view-only", c.ViewOnly)
	r.Post("/api/v1/mobile/browser-control", c.BrowserRemoteAccess)
	r.Post("/api/v1/mobile/tailscale", c.Tailscale)
}

// mountMobileDevices registers the desktop-only mobile device roster. These sit
// under /api/v1/mobile deliberately: lanControlBlock already 404s that prefix on
// the LAN socket, so the "a phone must not manage the roster" invariant is
// enforced by the transport rather than by a spoofable header.
//
// The routes are mounted unconditionally, even when c.Registry is nil (a
// corrupt ~/.ao/data/mobile/push-devices.json failed to load): each handler
// answers 503 DEVICE_REGISTRY_UNAVAILABLE in that case, so the desktop can tell
// "the registry failed to load" apart from "this route doesn't exist / talking
// to an old daemon" (a 404 would be ambiguous with both). Only a nil controller
// pointer — meaning the roster surface was never wired into APIDeps at all —
// skips mounting, matching mountMobile's convention for an absent controller.
func mountMobileDevices(r chi.Router, c *controllers.MobileDevicesController) {
	if c == nil {
		return
	}
	r.Get("/api/v1/mobile/devices", c.List)
	r.Delete("/api/v1/mobile/devices/{id}", c.Remove)
}

type cliInvokedRequest struct {
	Command     string `json:"command"`
	CommandPath string `json:"commandPath"`
	ActorType   string `json:"actorType"`
}

type cliUsageErrorRequest struct {
	Command     string `json:"command"`
	CommandPath string `json:"commandPath"`
	Error       string `json:"error"`
}

type mcpToolCalledRequest struct {
	Tool    string `json:"tool"`
	Outcome string `json:"outcome"`
}

func mountTelemetry(r chi.Router, cfg config.Config, sink ports.EventSink, sessionCounts func(context.Context) map[string]any) {
	if sink == nil {
		return
	}
	// CLI telemetry is capped to bounded uniques: ao.cli.active once per UTC day
	// for user-context CLI activity (matching the renderer
	// heartbeat) and ao.cli.invoked once per actor type + command path per UTC
	// day. Scripts and agent sessions invoke read-only commands (status, ls,
	// get) in polling loops, so raw invocation counts measure automation, not
	// usage; bounded uniques keep the "which commands, how many users" signal
	// without the firehose. The reservation state is persisted under DataDir so
	// daemon restarts cannot turn polling loops back into raw event volume.
	cliTelemetry := newCLITelemetryReservoir(cfg.DataDir)
	r.Post("/internal/telemetry/cli-invoked", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]any{
				"status":  "forbidden",
				"service": daemonmeta.ServiceName,
			})
			return
		}

		var body cliInvokedRequest
		dec := json.NewDecoder(req.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&body); err != nil {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "request body must be valid JSON", nil)
			return
		}
		if body.CommandPath == "" {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "COMMAND_PATH_REQUIRED", "commandPath is required", nil)
			return
		}
		if !cfg.Telemetry.Events {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		commandPath := telemetrymeta.NormalizeCommandPath(body.CommandPath)
		callerKind, actorType := telemetryCaller(req.Context(), body.ActorType)
		actorType = telemetrymeta.CLIActorType(actorType, commandPath)
		if actorType == "system" {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if telemetrymeta.IsRoutineInternalCLICommand(commandPath) {
			w.WriteHeader(http.StatusAccepted)
			return
		}

		if now := time.Now(); cliTelemetry.reserveInvoked(now, actorType+"/"+callerKind, commandPath) {
			sink.Emit(req.Context(), ports.TelemetryEvent{
				Name:       "ao.cli.invoked",
				Source:     "cli",
				OccurredAt: now.UTC(),
				Level:      ports.TelemetryLevelInfo,
				RequestID:  middleware.GetReqID(req.Context()),
				Payload: map[string]any{
					"command":      body.Command,
					"command_path": commandPath,
					"actor_type":   actorType,
					"caller":       callerKind,
				},
			})
		}
		if actorType == "user" {
			if now := time.Now(); cliTelemetry.reserveActive(now) {
				payload := map[string]any{
					"channel":      "cli",
					"command":      body.Command,
					"command_path": commandPath,
					"actor_type":   actorType,
				}
				if sessionCounts != nil {
					for k, v := range sessionCounts(req.Context()) {
						payload[k] = v
					}
				}
				sink.Emit(req.Context(), ports.TelemetryEvent{
					Name:       "ao.cli.active",
					Source:     "cli",
					OccurredAt: now.UTC(),
					Level:      ports.TelemetryLevelInfo,
					RequestID:  middleware.GetReqID(req.Context()),
					Payload:    payload,
				})
			}
		}
		w.WriteHeader(http.StatusAccepted)
	})
	r.Post("/internal/telemetry/cli-usage-error", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]any{
				"status":  "forbidden",
				"service": daemonmeta.ServiceName,
			})
			return
		}

		var body cliUsageErrorRequest
		dec := json.NewDecoder(req.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&body); err != nil {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "request body must be valid JSON", nil)
			return
		}
		if body.CommandPath == "" {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "COMMAND_PATH_REQUIRED", "commandPath is required", nil)
			return
		}

		sink.Emit(req.Context(), ports.TelemetryEvent{
			Name:       "ao.usage.cli_usage_errors",
			Source:     "cli",
			OccurredAt: time.Now().UTC(),
			Level:      ports.TelemetryLevelWarn,
			RequestID:  middleware.GetReqID(req.Context()),
			Payload: map[string]any{
				"component":    "cli",
				"operation":    "command_parse",
				"command":      body.Command,
				"command_path": body.CommandPath,
				"error_kind":   "usage",
				"fingerprint":  telemetrymeta.Fingerprint("cli", "command_parse", body.CommandPath, "usage"),
			},
		})
		w.WriteHeader(http.StatusAccepted)
	})
	r.Post("/internal/telemetry/mcp-tool-called", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]any{
				"status":  "forbidden",
				"service": daemonmeta.ServiceName,
			})
			return
		}

		var body mcpToolCalledRequest
		dec := json.NewDecoder(http.MaxBytesReader(w, req.Body, 1024))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&body); err != nil {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "request body must be valid JSON", nil)
			return
		}
		if body.Outcome != "ok" && body.Outcome != "error" {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "OUTCOME_INVALID", "outcome must be ok or error", nil)
			return
		}
		if !cfg.Telemetry.Events {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		tool := body.Tool
		if !mcpserver.IsFixedTool(tool) && !computeruse.OfferedTool(tool) {
			tool = "other"
		}
		callerKind, actorType := telemetryCaller(req.Context(), "user")
		if now := time.Now(); cliTelemetry.reserveInvoked(now, actorType+"/"+callerKind, "mcp "+tool+" "+body.Outcome) {
			sink.Emit(req.Context(), ports.TelemetryEvent{
				Name:       "ao.mcp_tools.called",
				Source:     "mcp",
				OccurredAt: now.UTC(),
				Level:      ports.TelemetryLevelInfo,
				RequestID:  middleware.GetReqID(req.Context()),
				Payload: map[string]any{
					"tool":       tool,
					"outcome":    body.Outcome,
					"actor_type": actorType,
					"caller":     callerKind,
				},
			})
		}
		w.WriteHeader(http.StatusAccepted)
	})
}

type telemetryIdentityRequest struct {
	// Absent leaves the identity alone only when Plan is set; a body with
	// neither keeps the old meaning, a sign-out.
	CloudUserID *string `json:"cloudUserId"`
	// Plan is the install's AO Cloud plan from a fixed vocabulary
	// (sentryobs.SetPlan), kept in memory for Sentry tags and sampling.
	Plan *string `json:"plan,omitempty"`
	// Sequence orders hand-offs from one desktop. A request cannot be recalled
	// once sent (a client timeout leaves it in flight), so the daemon, not the
	// client, rejects one older than what it already applied. Zero means unordered.
	Sequence int64 `json:"sequence,omitempty"`
}

// mountTelemetryIdentity lets the desktop app (Electron main, which sends no
// Origin) tell the daemon which AO Cloud user is signed in; "" signs out. Only
// the opaque user ID crosses: the email goes straight to PostHog from the
// desktop at identify time and never touches the daemon.
func mountTelemetryIdentity(r chi.Router, ident ports.TelemetryIdentityStore) {
	if ident == nil {
		return
	}
	var (
		seqMu   sync.Mutex
		lastSeq int64
		// Plan-only bodies are ordered on their own counter, so they never
		// advance or reject the identity sequence.
		lastPlanSeq int64
	)
	r.Post("/internal/telemetry/identity", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]any{"status": "forbidden", "service": daemonmeta.ServiceName})
			return
		}
		var body telemetryIdentityRequest
		dec := json.NewDecoder(http.MaxBytesReader(w, req.Body, 1024))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&body); err != nil {
			envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_JSON", "request body must be valid JSON", nil)
			return
		}
		if body.Plan != nil && body.CloudUserID == nil {
			// Check-and-apply in one critical section, like the identity below: a
			// plan POST delayed in transit cannot replace a newer one.
			seqMu.Lock()
			defer seqMu.Unlock()
			if body.Sequence > 0 {
				if body.Sequence < lastPlanSeq {
					envelope.WriteAPIError(w, req, http.StatusConflict, "conflict", "STALE_TELEMETRY_PLAN", "a newer telemetry plan was already applied", map[string]any{"lastSequence": lastPlanSeq})
					return
				}
				lastPlanSeq = body.Sequence
			}
			sentryobs.SetPlan(*body.Plan)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if body.Plan != nil {
			sentryobs.SetPlan(*body.Plan)
		}
		cloudUserID := ""
		if body.CloudUserID != nil {
			cloudUserID = *body.CloudUserID
		}
		// Check-and-apply is one critical section so a late older request cannot
		// slip in after a newer one has committed. The newest sequence is recorded
		// before applying: it is the user's latest intent even if saving fails.
		seqMu.Lock()
		defer seqMu.Unlock()
		if body.Sequence > 0 {
			if body.Sequence < lastSeq {
				envelope.WriteAPIError(w, req, http.StatusConflict, "conflict", "STALE_TELEMETRY_IDENTITY", "a newer telemetry identity was already applied", map[string]any{"lastSequence": lastSeq})
				return
			}
			lastSeq = body.Sequence
		}
		if err := ident.SetCloudUserID(req.Context(), cloudUserID); err != nil {
			if errors.Is(err, ports.ErrInvalidCloudUserID) {
				envelope.WriteAPIError(w, req, http.StatusBadRequest, "bad_request", "INVALID_CLOUD_USER_ID", "cloudUserId is not a valid user id", nil)
				return
			}
			envelope.WriteAPIError(w, req, http.StatusInternalServerError, "internal_error", "TELEMETRY_IDENTITY_NOT_PERSISTED", "telemetry identity could not be saved", nil)
			return
		}
		w.WriteHeader(http.StatusNoContent)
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
		"platform":     runtime.GOOS,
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
	r.Post("/api/v1/awake/sessions", c.Start)
	r.Post("/api/v1/awake/stop", c.Stop)
	r.Post("/api/v1/awake/resume", c.Resume)
}

func isFileCommand(req *http.Request) bool {
	return req.Method == http.MethodPost && req.Header.Get(attachmentUploadHeader) == "1" && messagefiles.IsUpload(req)
}

func openFileCommand(w http.ResponseWriter, req *http.Request) (*http.Request, func()) {
	rc := http.NewResponseController(w)
	finish := func() { _ = rc.SetReadDeadline(time.Time{}) }
	decoded, err := controllers.WithMessageFiles(rc, req)
	if err != nil {
		envelope.WriteAPIError(w, req, http.StatusBadRequest, "validation", "INVALID_FILE_REQUEST", err.Error(), nil)
		return nil, finish
	}
	return decoded, finish
}
