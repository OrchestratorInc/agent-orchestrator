package controllers

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

// maxMCPBody bounds one MCP JSON-RPC message.
const maxMCPBody = 1 << 20

// MCPController serves the local MCP endpoint and the management of the apps
// approved to use it (ADR 0007).
type MCPController struct {
	Auth   *mcpauth.Service
	Server *mcprpc.Server
}

// RegisterEndpoint mounts POST /mcp. It stays outside the REST timeout:
// wait_for_event and orchestrator_ask wait up to 50 seconds, and each request
// a tool replays keeps its own route's budget.
func (c *MCPController) RegisterEndpoint(r chi.Router) {
	r.Post("/mcp", c.serve)
}

// Register mounts the approved-app routes Settings and `ao mcp` use.
func (c *MCPController) Register(r chi.Router) {
	r.Get("/mcp/apps", c.listApps)
	r.Delete("/mcp/apps/{id}", c.revokeApp)
	r.Post("/mcp/pairing-code", c.pairingCode)
}

func (c *MCPController) serve(w http.ResponseWriter, r *http.Request) {
	if c.Auth == nil || c.Server == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/mcp")
		return
	}
	// MCP clients are native programs. A browser always sends Origin, and a
	// DNS-rebinding page reaches the daemon under a foreign Host.
	if r.Header.Get("Origin") != "" || !mcpauth.LoopbackHost(r) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "MCP_LOCAL_ONLY", "The MCP endpoint accepts only local, non-browser clients", nil)
		return
	}
	caller, err := c.Auth.Authenticate(r)
	if errors.Is(err, mcpauth.ErrNoToken) || errors.Is(err, mcpauth.ErrInvalidToken) {
		mcpauth.WriteUnauthorized(w, r, err)
		return
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusServiceUnavailable, "unavailable", "MCP_AUTH_UNAVAILABLE", "Could not check the access token", nil)
		return
	}
	if v := r.Header.Get("MCP-Protocol-Version"); v != "" && !slices.Contains(mcprpc.ProtocolVersions, v) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "MCP_PROTOCOL_VERSION", "Unsupported MCP-Protocol-Version", nil)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxMCPBody))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusRequestEntityTooLarge, "bad_request", "MCP_BODY_TOO_LARGE", "MCP messages must be 1 MiB or smaller", nil)
		return
	}
	resp := c.Server.Handle(mcpauth.WithCaller(r.Context(), caller), body)
	if resp == nil {
		// A notification or a client response: accepted, nothing to say.
		w.WriteHeader(http.StatusAccepted)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(resp)
}

func (c *MCPController) listApps(w http.ResponseWriter, r *http.Request) {
	if c.Auth == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/mcp/apps")
		return
	}
	apps, err := c.Auth.ListApps(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := MCPAppsResponse{Apps: make([]MCPApp, 0, len(apps))}
	for _, app := range apps {
		out.Apps = append(out.Apps, MCPApp{ID: app.ID, Name: app.Name, Access: string(app.Scope), ConnectedAt: app.CreatedAt, LastUsedAt: app.LastUsedAt})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *MCPController) revokeApp(w http.ResponseWriter, r *http.Request) {
	if c.Auth == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/mcp/apps/{id}")
		return
	}
	err := c.Auth.RevokeApp(r.Context(), chi.URLParam(r, "id"))
	if errors.Is(err, mcpauth.ErrAppNotFound) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "MCP_APP_NOT_FOUND", "No connected app has this id", nil)
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *MCPController) pairingCode(w http.ResponseWriter, r *http.Request) {
	if c.Auth == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/mcp/pairing-code")
		return
	}
	code, expires, err := c.Auth.IssuePairingCode()
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	envelope.WriteJSON(w, http.StatusOK, MCPPairingCodeResponse{Code: code, ExpiresAt: expires})
}
