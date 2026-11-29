package controllers

import (
	"context"
	"net/http"
	"os"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
)

// AgentCatalog is the controller-facing contract for local agent inventory.
type AgentCatalog interface {
	CachedReadiness(ctx context.Context) (agentsvc.Readiness, error)
	EnsureReadiness(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) (agentsvc.Readiness, error)
	List(ctx context.Context) (agentsvc.Inventory, error)
	Refresh(ctx context.Context) (agentsvc.Inventory, error)
	Probe(ctx context.Context, agentID string) (agentsvc.ProbeResult, error)
	Models(ctx context.Context, agentID, projectID string, refresh bool) (ports.AgentModelCatalog, error)
	ModelCatalog(ctx context.Context, agentID, projectID string, refresh bool) (ports.AgentModelCatalog, error)
	RefreshModels(ctx context.Context, agentID, projectID string, catalogOnly, revalidate bool) (ports.AgentModelCatalog, error)
	RevalidateModels(ctx context.Context, agentID, projectID string) (ports.AgentModelCatalog, error)
}

// AgentsController owns the /agents routes.
type AgentsController struct {
	Catalog AgentCatalog
	// Projects resolves the project a skills read scans. Nil scans only the
	// user's own folders.
	Projects projectsvc.Manager
}

// Register mounts the agent inventory routes on the supplied router.
func (c *AgentsController) Register(r chi.Router) {
	r.Get("/agents", c.list)
	r.Post("/agents/refresh", c.refresh)
	r.Get("/agents/readiness", c.readiness)
	r.Post("/agents/readiness/ensure", c.ensureReadiness)
	r.Post("/agents/{agent}/probe", c.probe)
	r.Get("/agents/{agent}/models", c.models)
	r.Post("/agents/{agent}/models/refresh", c.refreshModels)
	r.Get("/agents/{agent}/skills", c.skills)
}

// skills lists the skills an agent would offer in a project before any session
// of it runs, read from the folders the agent loads them from. The new chat
// page's "/" menu uses it; a running session asks its agent instead.
func (c *AgentsController) skills(w http.ResponseWriter, r *http.Request) {
	agentID := strings.TrimSpace(chi.URLParam(r, "agent"))
	if agentID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AGENT_REQUIRED", "agent is required", nil)
		return
	}
	// A project this host cannot resolve (Scratchpad, a standalone agent, one just
	// removed) still has the user's own skills, so it scans those rather than failing.
	workspace := ""
	if projectID := strings.TrimSpace(r.URL.Query().Get("projectId")); projectID != "" && c.Projects != nil {
		if result, err := c.Projects.Get(r.Context(), domain.ProjectID(projectID)); err == nil && result.Project != nil && !result.Project.FolderMissing {
			workspace = result.Project.Path
		}
	}
	home, _ := os.UserHomeDir()
	envelope.WriteJSON(w, http.StatusOK, conversationSkillsResponse(chatsvc.ScanSkills(agentID, workspace, home)))
}

func (c *AgentsController) readiness(w http.ResponseWriter, r *http.Request) {
	if c.Catalog == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/agents/readiness")
		return
	}
	result, err := c.Catalog.CachedReadiness(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

func (c *AgentsController) ensureReadiness(w http.ResponseWriter, r *http.Request) {
	if c.Catalog == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/agents/readiness/ensure")
		return
	}
	var request EnsureAgentReadinessRequest
	if err := decodeJSONStrict(r, &request); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	result, err := c.Catalog.EnsureReadiness(r.Context(), request.AgentIDs, request.Purpose)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

func (c *AgentsController) models(w http.ResponseWriter, r *http.Request) {
	c.writeModels(w, r, false, false)
}

func (c *AgentsController) refreshModels(w http.ResponseWriter, r *http.Request) {
	c.writeModels(w, r, true, r.URL.Query().Get("revalidate") == "true")
}

func (c *AgentsController) writeModels(w http.ResponseWriter, r *http.Request, refresh, revalidate bool) {
	if c.Catalog == nil {
		route := "/api/v1/agents/{agent}/models"
		if refresh {
			route += "/refresh"
		}
		apispec.NotImplemented(w, r, r.Method, route)
		return
	}
	agentID := strings.TrimSpace(chi.URLParam(r, "agent"))
	if agentID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AGENT_REQUIRED", "agent is required", nil)
		return
	}
	projectID := strings.TrimSpace(r.URL.Query().Get("projectId"))
	var catalog ports.AgentModelCatalog
	var err error
	catalogOnly := r.URL.Query().Get("catalogOnly") == "true"
	if refresh {
		catalog, err = c.Catalog.RefreshModels(r.Context(), agentID, projectID, catalogOnly, revalidate)
	} else if catalogOnly {
		catalog, err = c.Catalog.ModelCatalog(r.Context(), agentID, projectID, refresh)
	} else {
		catalog, err = c.Catalog.Models(r.Context(), agentID, projectID, refresh)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// runnableOnly lets a picker with nothing to show paint before the read
	// that adds session-history recency returns.
	runnableOnly := !refresh && catalogOnly && r.URL.Query().Get("runnableOnly") == "true"
	if (agentID == "opencode" || agentID == "opencode-v2") && (!catalogOnly || runnableOnly) {
		catalog = openCodePickerCatalog(catalog)
	}
	envelope.WriteJSON(w, http.StatusOK, catalog)
}

// openCodePickerCatalog trims an OpenCode catalog to what task, project and
// reviewer pickers use. A local catalog names its ACP session choices as
// runnable; the rest is the native provider cache (thousands of models), which
// ACP rejects and only Settings browses through catalogOnly=true. A credential
// scope lists no runnable models and keeps every model. Only Settings reads
// context windows, inputs and discovery metadata. The shared cache is not mutated.
func openCodePickerCatalog(catalog ports.AgentModelCatalog) ports.AgentModelCatalog {
	runnable := make(map[string]bool, len(catalog.RunnableModels))
	for _, id := range catalog.RunnableModels {
		runnable[id] = true
	}
	models := make([]ports.AgentModelInfo, 0, len(catalog.Models))
	for _, model := range catalog.Models {
		if len(runnable) > 0 && !runnable[model.ID] && !model.IsDefault {
			continue
		}
		model.ContextWindow = 0
		model.Inputs = nil
		models = append(models, model)
	}
	catalog.Models = models
	catalog.Metadata = nil
	catalog.Providers = nil
	catalog.BinaryVersion = ""
	catalog.InputFingerprint = ""
	return catalog
}

func (c *AgentsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Catalog == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/agents")
		return
	}
	inventory, err := c.Catalog.List(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, inventory)
}

func (c *AgentsController) refresh(w http.ResponseWriter, r *http.Request) {
	if c.Catalog == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/agents/refresh")
		return
	}
	inventory, err := c.Catalog.Refresh(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, inventory)
}

func (c *AgentsController) probe(w http.ResponseWriter, r *http.Request) {
	if c.Catalog == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/agents/{agent}/probe")
		return
	}
	agentID := strings.TrimSpace(chi.URLParam(r, "agent"))
	if agentID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AGENT_REQUIRED", "agent is required", nil)
		return
	}
	result, err := c.Catalog.Probe(r.Context(), agentID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}
