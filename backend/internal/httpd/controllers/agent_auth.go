package controllers

import (
	"context"
	"encoding/json"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentauth"
)

// AgentAuthService exposes only fixed, daemon-owned authentication plans.
type AgentAuthService interface {
	Plans(context.Context) []agentauth.Plan
	Start(ctx context.Context, agentID string) (agentauth.StartResult, error)
	Logout(ctx context.Context, agentID string) (agentauth.StartResult, error)
	Connect(ctx context.Context, agentID string) (agentauth.StartResult, error)
}

// AgentUILoginService exposes background authentication without raw output or
// commands. Kept separate so older services can continue offering terminal login.
type AgentUILoginService interface {
	StartLogin(context.Context, string, string, string) (agentauth.LoginSnapshot, error)
	Login(context.Context, string, string) (agentauth.LoginSnapshot, error)
	CancelLogin(context.Context, string, string) (agentauth.LoginSnapshot, error)
	ActOnLogin(context.Context, string, string, string, string) (agentauth.LoginSnapshot, error)
	SubmitLoginCode(context.Context, string, string, string) (agentauth.LoginSnapshot, error)
}

// ProviderKeyService manages AO-stored provider keys. Values are accepted
// only in request bodies and never returned.
type ProviderKeyService interface {
	ProviderKeys(context.Context) ([]agentauth.ProviderKey, error)
	SaveProviderKey(ctx context.Context, name, secret string, device bool) (agentauth.ProviderKey, error)
	RemoveProviderKey(ctx context.Context, name, expectedRevision string) (agentauth.ProviderKey, error)
	CheckProviderKey(ctx context.Context, name, secret string) (agentauth.ProviderKeyCheck, error)
}

// AgentEndpointService manages a harness's user-supplied custom API endpoint.
// The API key is write-only: responses carry display-safe status only.
type AgentEndpointService interface {
	SetEndpoint(ctx context.Context, agentID string, in harnessendpoint.Input) (harnessendpoint.Status, error)
	ClearEndpoint(ctx context.Context, agentID string) (harnessendpoint.Status, error)
}

// AgentSignInRecorder applies a sign-in completed in the harness's own
// terminal login to AO's state, so the CLI never writes that state itself.
type AgentSignInRecorder interface {
	RecordSignIn(ctx context.Context, agentID string) (string, error)
}

// ProviderCatalogService reads a harness's own provider catalog.
type ProviderCatalogService interface {
	CatalogProviders(ctx context.Context, agentID string) ([]agentauth.CatalogProvider, error)
	CatalogModels(ctx context.Context, agentID, providerID string) ([]string, error)
}

// AgentAuthController owns the safe native authentication routes.
type AgentAuthController struct {
	Svc AgentAuthService
}

// Register mounts the agent authentication routes. The /agents prefix is
// shared with other controllers, so routes are registered individually rather
// than through a chi sub-router.
func (c *AgentAuthController) Register(r chi.Router) {
	r.Get("/agents/auth-plans", c.list)
	c.registerProviderKeys(r)
	r.Put("/agents/{agent}/endpoint", c.setEndpoint)
	r.Delete("/agents/{agent}/endpoint", c.clearEndpoint)
	r.Post("/agents/{agent}/auth", c.start)
	r.Post("/agents/{agent}/logout", c.logout)
	r.Post("/agents/{agent}/connect", c.connect)
	c.registerUILogin(r)
}

// registerProviderKeys mounts the AO-saved provider key routes.
func (c *AgentAuthController) registerProviderKeys(r chi.Router) {
	r.Get("/agents/provider-keys", c.listProviderKeys)
	r.Put("/agents/provider-keys/{name}", c.saveProviderKey)
	r.Delete("/agents/provider-keys/{name}", c.removeProviderKey)
	r.Post("/agents/provider-keys/{name}/check", c.checkProviderKey)
}

// registerUILogin mounts the in-app sign-in routes: operations, the
// harness's provider catalog, and its guided menu.
func (c *AgentAuthController) registerUILogin(r chi.Router) {
	r.Post("/agents/{agent}/auth/operations", c.startUILogin)
	r.Get("/agents/{agent}/auth/providers", c.catalogProviders)
	r.Get("/agents/{agent}/auth/providers/{provider}/models", c.catalogModels)
	r.Get("/agents/{agent}/auth/operations/{operationId}", c.uiLogin)
	r.Delete("/agents/{agent}/auth/operations/{operationId}", c.uiLogin)
	r.Post("/agents/{agent}/auth/operations/{operationId}/actions", c.uiLoginAction)
	r.Post("/agents/{agent}/auth/operations/{operationId}/code", c.submitUILoginCode)
	r.Post("/agents/{agent}/auth/signed-in", c.recordSignIn)
}

func (c *AgentAuthController) recordSignIn(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	svc, ok := c.Svc.(AgentSignInRecorder)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/auth/signed-in")
		return
	}
	released, err := svc.RecordSignIn(r.Context(), chi.URLParam(r, "agent"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RecordAgentSignInResponse{ReleasedKey: released})
}

func (c *AgentAuthController) uiLoginAction(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	svc, ok := c.Svc.(AgentUILoginService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/auth/operations/{operationId}/actions")
		return
	}
	var req AgentLoginActionRequest
	// The action plus an option label of up to 256 characters, each up to 4
	// bytes in UTF-8, and the JSON around them.
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Invalid login action.", nil))
		return
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Expected one login action.", nil))
		return
	}
	if !validLoginAction(req.Action) {
		envelope.WriteError(w, r, apierr.Invalid("AGENT_AUTH_ACTION_INVALID", "Choose a supported login menu action.", nil))
		return
	}
	result, err := svc.ActOnLogin(r.Context(), chi.URLParam(r, "agent"), chi.URLParam(r, "operationId"), req.Action, req.Option)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

// validLoginAction allows fixed menu navigation and the digits 1-9 for
// numbered native pickers; the service still rejects digits outside the
// recognized option list.
func validLoginAction(action string) bool {
	switch action {
	case "previous", "next", "select":
		return true
	}
	return len(action) == 1 && action >= "1" && action <= "9"
}

func (c *AgentAuthController) submitUILoginCode(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	svc, ok := c.Svc.(AgentUILoginService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/auth/operations/{operationId}/code")
		return
	}
	var req SubmitAgentUILoginCodeRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 20*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Invalid sign-in code request.", nil))
		return
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Expected one sign-in code request.", nil))
		return
	}
	result, err := svc.SubmitLoginCode(r.Context(), chi.URLParam(r, "agent"), chi.URLParam(r, "operationId"), req.Code)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, result)
}

// signInContext marks a sign-in started from another computer, whose browser is
// the one that must open the login page.
func signInContext(r *http.Request) context.Context {
	if requestscope.IsLAN(r.Context()) {
		return agentauth.WithRemoteBrowser(r.Context())
	}
	return r.Context()
}

func (c *AgentAuthController) startUILogin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	svc, ok := c.Svc.(AgentUILoginService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/auth/operations")
		return
	}
	var req StartAgentUILoginRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 20*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Invalid login request.", nil))
		return
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Expected one login request.", nil))
		return
	}
	r = r.WithContext(signInContext(r))
	var result agentauth.LoginSnapshot
	var err error
	if req.Model != "" || req.Device != nil || req.Provider != "" {
		if withOptions, ok := c.Svc.(interface {
			StartLoginWithOptions(context.Context, string, string, string, agentauth.LoginOptions) (agentauth.LoginSnapshot, error)
		}); ok {
			result, err = withOptions.StartLoginWithOptions(r.Context(), chi.URLParam(r, "agent"), req.Method, req.Secret, agentauth.LoginOptions{Model: req.Model, Device: req.Device, Provider: req.Provider})
		} else if withModel, ok := c.Svc.(interface {
			StartLoginWithModel(context.Context, string, string, string, string) (agentauth.LoginSnapshot, error)
		}); ok && (req.Device == nil || !*req.Device) && req.Provider == "" {
			result, err = withModel.StartLoginWithModel(r.Context(), chi.URLParam(r, "agent"), req.Method, req.Secret, req.Model)
		} else {
			err = apierr.Invalid("AGENT_AUTH_MODEL_INVALID", "This login method does not accept these options.", nil)
		}
	} else {
		result, err = svc.StartLogin(r.Context(), chi.URLParam(r, "agent"), req.Method, req.Secret)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, result)
}

func (c *AgentAuthController) uiLogin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	svc, ok := c.Svc.(AgentUILoginService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/auth/operations/{operationId}")
		return
	}
	action := svc.Login
	if r.Method == http.MethodDelete {
		action = svc.CancelLogin
	}
	result, err := action(r.Context(), chi.URLParam(r, "agent"), chi.URLParam(r, "operationId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

func (c *AgentAuthController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/agents/auth-plans")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ListAgentAuthPlansResponse{Plans: c.Svc.Plans(r.Context())})
}

func (c *AgentAuthController) start(w http.ResponseWriter, r *http.Request) {
	c.startFlow(w, r, "/api/v1/agents/{agent}/auth", AgentAuthService.Start)
}

func (c *AgentAuthController) logout(w http.ResponseWriter, r *http.Request) {
	c.startFlow(w, r, "/api/v1/agents/{agent}/logout", AgentAuthService.Logout)
}

func (c *AgentAuthController) connect(w http.ResponseWriter, r *http.Request) {
	c.startFlow(w, r, "/api/v1/agents/{agent}/connect", AgentAuthService.Connect)
}

func (c *AgentAuthController) startFlow(w http.ResponseWriter, r *http.Request, path string, start func(AgentAuthService, context.Context, string) (agentauth.StartResult, error)) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, path)
		return
	}
	result, err := start(c.Svc, r.Context(), chi.URLParam(r, "agent"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, StartAgentAuthResponse{
		AgentID:       result.AgentID,
		Action:        result.Action,
		Guidance:      result.Guidance,
		TerminalInput: result.TerminalInput,
		Terminal:      shellTerminalResponse(result.Terminal),
	})
}

func (c *AgentAuthController) providerKeys(w http.ResponseWriter, r *http.Request, path string) (ProviderKeyService, bool) {
	w.Header().Set("Cache-Control", "no-store")
	svc, ok := c.Svc.(ProviderKeyService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, path)
	}
	return svc, ok
}

func (c *AgentAuthController) listProviderKeys(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.providerKeys(w, r, "/api/v1/agents/provider-keys")
	if !ok {
		return
	}
	keys, err := svc.ProviderKeys(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ListProviderKeysResponse{Keys: keys})
}

func (c *AgentAuthController) saveProviderKey(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.providerKeys(w, r, "/api/v1/agents/provider-keys/{name}")
	if !ok {
		return
	}
	var req SaveProviderKeyRequest
	if !decodeOne(w, r, &req, "provider key request") {
		return
	}
	key, err := svc.SaveProviderKey(r.Context(), chi.URLParam(r, "name"), req.Secret, req.Device)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, key)
}

func (c *AgentAuthController) removeProviderKey(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.providerKeys(w, r, "/api/v1/agents/provider-keys/{name}")
	if !ok {
		return
	}
	key, err := svc.RemoveProviderKey(r.Context(), chi.URLParam(r, "name"), r.URL.Query().Get("revision"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, key)
}

func (c *AgentAuthController) checkProviderKey(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.providerKeys(w, r, "/api/v1/agents/provider-keys/{name}/check")
	if !ok {
		return
	}
	var req CheckProviderKeyRequest
	if !decodeOne(w, r, &req, "key check request") {
		return
	}
	result, err := svc.CheckProviderKey(r.Context(), chi.URLParam(r, "name"), req.Secret)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

// decodeOne reads exactly one small JSON object with no unknown fields.
func (c *AgentAuthController) endpointService(w http.ResponseWriter, r *http.Request) (AgentEndpointService, bool) {
	w.Header().Set("Cache-Control", "no-store")
	svc, ok := c.Svc.(AgentEndpointService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/endpoint")
	}
	return svc, ok
}

func (c *AgentAuthController) setEndpoint(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.endpointService(w, r)
	if !ok {
		return
	}
	var req harnessendpoint.Input
	if !decodeOne(w, r, &req, "custom endpoint request") {
		return
	}
	status, err := svc.SetEndpoint(r.Context(), chi.URLParam(r, "agent"), req)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, AgentEndpointResponse{Endpoint: status})
}

func (c *AgentAuthController) clearEndpoint(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.endpointService(w, r)
	if !ok {
		return
	}
	status, err := svc.ClearEndpoint(r.Context(), chi.URLParam(r, "agent"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, AgentEndpointResponse{Endpoint: status})
}

func decodeOne(w http.ResponseWriter, r *http.Request, into any, what string) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 20*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(into); err != nil {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Invalid "+what+".", nil))
		return false
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_JSON", "Expected one "+what+".", nil))
		return false
	}
	return true
}

func (c *AgentAuthController) catalogProviders(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(ProviderCatalogService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/auth/providers")
		return
	}
	providers, err := svc.CatalogProviders(r.Context(), chi.URLParam(r, "agent"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ListCatalogProvidersResponse{Providers: providers})
}

func (c *AgentAuthController) catalogModels(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(ProviderCatalogService)
	if !ok {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/agents/{agent}/auth/providers/{provider}/models")
		return
	}
	models, err := svc.CatalogModels(r.Context(), chi.URLParam(r, "agent"), chi.URLParam(r, "provider"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ListCatalogModelsResponse{Models: models})
}
