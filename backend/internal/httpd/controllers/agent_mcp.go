package controllers

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/agentmcp"
)

// AgentMCPService manages the tool servers an agent configures for itself.
type AgentMCPService interface {
	List(context.Context, domain.AgentHarness) ([]agentmcp.Server, error)
	Add(ctx context.Context, h domain.AgentHarness, name, target string) error
	Remove(ctx context.Context, h domain.AgentHarness, name string) error
	SignOut(ctx context.Context, h domain.AgentHarness, name string) error
	SetEnabled(ctx context.Context, h domain.AgentHarness, name string, enabled bool) error
	StartSignIn(ctx context.Context, h domain.AgentHarness, name string) (agentmcp.SignIn, error)
	FinishSignIn(ctx context.Context, id, address string) (agentmcp.SignIn, error)
	SignInState(id string) (agentmcp.SignIn, error)
	CancelSignIn(id string)
}

// AgentMCPController owns /agents/{agent}/mcp-servers.
type AgentMCPController struct {
	Svc AgentMCPService
}

// AgentMCPServersResponse lists an agent's own tool servers.
type AgentMCPServersResponse struct {
	Servers []agentmcp.Server `json:"servers"`
}

// AddAgentMCPServerRequest declares a server: a URL, or the command that starts it.
type AddAgentMCPServerRequest struct {
	Name   string `json:"name"`
	Target string `json:"target"`
}

// AgentMCPServerRequest names one of an agent's tool servers.
type AgentMCPServerRequest struct {
	Name string `json:"name"`
}

// SetAgentMCPServerEnabledRequest turns a server on or off.
type SetAgentMCPServerEnabledRequest struct {
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
}

// FinishAgentMCPSignInRequest carries the page the browser opened after approval.
type FinishAgentMCPSignInRequest struct {
	Address string `json:"address"`
}

// AgentMCPSignInIDParam is the {signInId} path parameter.
type AgentMCPSignInIDParam struct {
	Agent    string `path:"agent" description:"Agent adapter identifier."`
	SignInID string `path:"signInId" description:"Open sign-in identifier."`
}

// Register mounts the routes.
func (c *AgentMCPController) Register(r chi.Router) {
	r = r.With(c.ready)
	r.Get("/agents/{agent}/mcp-servers", c.list)
	r.Post("/agents/{agent}/mcp-servers", c.add)
	r.Post("/agents/{agent}/mcp-servers/remove", c.named(AgentMCPService.Remove))
	r.Post("/agents/{agent}/mcp-servers/sign-out", c.named(AgentMCPService.SignOut))
	r.Post("/agents/{agent}/mcp-servers/enabled", c.setEnabled)
	r.Post("/agents/{agent}/mcp-servers/sign-in", c.startSignIn)
	r.Post("/agents/{agent}/mcp-servers/sign-ins/{signInId}/finish", c.finishSignIn)
	r.Get("/agents/{agent}/mcp-servers/sign-ins/{signInId}", c.signInState)
	r.Delete("/agents/{agent}/mcp-servers/sign-ins/{signInId}", c.cancelSignIn)
}

func (c *AgentMCPController) ready(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c.Svc == nil {
			apispec.NotImplemented(w, r, r.Method, chi.RouteContext(r.Context()).RoutePattern())
			return
		}
		next.ServeHTTP(w, r)
	})
}

func agentHarness(r *http.Request) domain.AgentHarness {
	return domain.AgentHarness(chi.URLParam(r, "agent"))
}

func (c *AgentMCPController) list(w http.ResponseWriter, r *http.Request) {
	servers, err := c.Svc.List(r.Context(), agentHarness(r))
	if err != nil {
		writeAgentMCPError(w, r, err)
		return
	}
	if servers == nil {
		servers = []agentmcp.Server{}
	}
	envelope.WriteJSON(w, http.StatusOK, AgentMCPServersResponse{Servers: servers})
}

func (c *AgentMCPController) add(w http.ResponseWriter, r *http.Request) {
	var req AddAgentMCPServerRequest
	if !decodeOne(w, r, &req, "tool server") {
		return
	}
	if err := c.Svc.Add(r.Context(), agentHarness(r), strings.TrimSpace(req.Name), req.Target); err != nil {
		writeAgentMCPError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *AgentMCPController) named(do func(AgentMCPService, context.Context, domain.AgentHarness, string) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req AgentMCPServerRequest
		if !decodeOne(w, r, &req, "tool server") {
			return
		}
		if err := do(c.Svc, r.Context(), agentHarness(r), req.Name); err != nil {
			writeAgentMCPError(w, r, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

func (c *AgentMCPController) setEnabled(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name    string `json:"name"`
		Enabled *bool  `json:"enabled"`
	}
	if !decodeOne(w, r, &req, "tool server") {
		return
	}
	if req.Enabled == nil {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Say whether to turn the tool server on.", nil))
		return
	}
	if err := c.Svc.SetEnabled(r.Context(), agentHarness(r), req.Name, *req.Enabled); err != nil {
		writeAgentMCPError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *AgentMCPController) startSignIn(w http.ResponseWriter, r *http.Request) {
	var req AgentMCPServerRequest
	if !decodeOne(w, r, &req, "tool server") {
		return
	}
	signIn, err := c.Svc.StartSignIn(r.Context(), agentHarness(r), req.Name)
	if err != nil {
		writeAgentMCPError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, signIn)
}

func (c *AgentMCPController) finishSignIn(w http.ResponseWriter, r *http.Request) {
	var req FinishAgentMCPSignInRequest
	if !decodeOne(w, r, &req, "sign-in address") {
		return
	}
	signIn, err := c.Svc.FinishSignIn(r.Context(), chi.URLParam(r, "signInId"), req.Address)
	if err != nil {
		writeAgentMCPError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, signIn)
}

func (c *AgentMCPController) signInState(w http.ResponseWriter, r *http.Request) {
	signIn, err := c.Svc.SignInState(chi.URLParam(r, "signInId"))
	if err != nil {
		writeAgentMCPError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, signIn)
}

func (c *AgentMCPController) cancelSignIn(w http.ResponseWriter, r *http.Request) {
	c.Svc.CancelSignIn(chi.URLParam(r, "signInId"))
	w.WriteHeader(http.StatusNoContent)
}

func writeAgentMCPError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, agentmcp.ErrUnsupported):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "AGENT_MCP_UNSUPPORTED", err.Error(), nil)
	case errors.Is(err, agentmcp.ErrSignInUnknown):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "AGENT_MCP_SIGN_IN_UNKNOWN", err.Error(), nil)
	case errors.Is(err, agentmcp.ErrExists):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "AGENT_MCP_EXISTS", err.Error(), nil)
	case errors.Is(err, agentmcp.ErrInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "AGENT_MCP_INVALID", err.Error(), nil)
	case errors.Is(err, agentmcp.ErrCommand):
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "validation", "AGENT_MCP_REFUSED", strings.TrimPrefix(err.Error(), agentmcp.ErrCommand.Error()+": "), nil)
	default:
		envelope.WriteError(w, r, err)
	}
}
