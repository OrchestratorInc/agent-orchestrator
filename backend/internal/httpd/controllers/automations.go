package controllers

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
	automationsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/automation"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/webhook"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/hookcall"
)

// AutomationService defines the automation operations exposed over HTTP.
type AutomationService interface {
	Create(context.Context, automationsvc.CreateInput) (domain.Automation, error)
	Get(context.Context, domain.AutomationID) (domain.Automation, error)
	List(context.Context, domain.AutomationFilter) (domain.AutomationPage, error)
	Update(context.Context, domain.AutomationID, automationsvc.UpdateInput) (domain.Automation, error)
	Delete(context.Context, domain.AutomationID) error
	Runs(context.Context, domain.AutomationRunFilter) (domain.AutomationRunPage, error)
	RunNow(context.Context, domain.AutomationID) (domain.AutomationRun, error)
	Call(context.Context, string, automationsvc.CallInput) (automationsvc.CallResult, error)
}

// AutomationsController serves the automation API routes.
type AutomationsController struct {
	Svc     AutomationService
	Webhook WebhookService
}

// Register mounts the automation API routes on r.
func (c *AutomationsController) Register(r chi.Router) {
	r.Get("/automations", c.list)
	r.Post("/automations", c.create)
	r.Get("/automations/{automationId}", c.get)
	r.Patch("/automations/{automationId}", c.update)
	r.Delete("/automations/{automationId}", c.delete)
	r.Get("/automations/{automationId}/runs", c.runs)
	r.Post("/automations/{automationId}/run", c.runNow)
}

// RegisterHook mounts the route outside services call to start an automation.
func (c *AutomationsController) RegisterHook(r chi.Router) {
	r.Post("/hooks/{hookKey}", c.call)
}

func (c *AutomationsController) call(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "HOOKS_UNAVAILABLE", "Hooks are not available", nil)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, hookcall.MaxBodyBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			envelope.WriteAPIError(w, r, http.StatusRequestEntityTooLarge, "bad_request", "HOOK_BODY_TOO_LARGE", "Request body is larger than 1 MiB", nil)
			return
		}
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_BODY", "Could not read the request body", nil)
		return
	}
	res, err := c.Svc.Call(r.Context(), chi.URLParam(r, "hookKey"), automationsvc.CallInput{Body: body, Headers: r.Header, Query: r.URL.Query()})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	status := http.StatusOK
	if res.Status == domain.AutomationCallAccepted {
		status = http.StatusAccepted
	}
	envelope.WriteJSON(w, status, HookCallResponse{Status: string(res.Status), RunID: string(res.RunID)})
}

func (c *AutomationsController) owner(w http.ResponseWriter, r *http.Request, route string) (PutSessionOwnerRequest, bool) {
	var owner PutSessionOwnerRequest
	header := r.Header.Get("X-Orchestrator-Automation-Owner")
	if header == "" {
		return owner, true
	}
	if !(&WebhookController{Svc: c.Webhook}).allowed(w, r, r.Method, route) {
		return owner, false
	}
	data, err := base64.RawURLEncoding.DecodeString(header)
	if err != nil || json.Unmarshal(data, &owner) != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_OWNER", "Invalid automation owner", nil)
		return owner, false
	}
	if !validateSessionOwner(w, r, &owner) {
		return owner, false
	}
	return owner, true
}

func writeWebhookFailure(w http.ResponseWriter, r *http.Request, rec domain.Automation) {
	envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "AUTOMATION_WEBHOOK_NOT_SAVED", "Schedule "+string(rec.ID)+" was saved, but its webhook was not. Retry the webhook by updating this schedule with the same name. Do not create another schedule.", map[string]any{"automation": automationResponse(rec)})
}

func (c *AutomationsController) create(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/automations")
		return
	}
	var req CreateAutomationRequest
	if err := decodeJSONStrict(r, &req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	owner, ok := c.owner(w, r, "/api/v1/automations")
	if !ok {
		return
	}
	rec, err := c.Svc.Create(r.Context(), automationsvc.CreateInput{
		OwnerID: owner.ID, OwnerName: owner.Name,
		ProjectID: domain.ProjectID(req.ProjectID), DisplayName: req.DisplayName, Prompt: req.Prompt, TemplateID: req.TemplateID, UseCase: req.UseCase,
		Kind: domain.SessionKind(req.Kind), Harness: domain.AgentHarness(req.Harness), RRule: req.RRule,
		Cron: req.Cron, Timezone: req.Timezone, Enabled: req.Enabled,
		Model: req.Model, Mode: req.Mode, Effort: req.Effort,
		Trigger: req.Trigger, HookSecret: req.HookSecret, HookSignatureHeader: req.HookSignatureHeader,
		HookFilters: req.HookFilters, HookDedupeKey: req.HookDedupeKey, ContinueSession: req.ContinueSession,
	})
	if err == nil && owner.WebhookURL != "" {
		if err := c.Webhook.SaveBot(owner.ID, webhook.Config{URL: owner.WebhookURL, Key: owner.WebhookKey}); err != nil {
			writeWebhookFailure(w, r, rec)
			return
		}
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, AutomationEnvelope{Automation: automationResponse(rec)})
}

func (c *AutomationsController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/automations/{automationId}")
		return
	}
	id := domain.AutomationID(chi.URLParam(r, "automationId"))
	rec, err := c.Svc.Get(r.Context(), id)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, AutomationEnvelope{Automation: readAutomationResponse(r, rec)})
}

func (c *AutomationsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/automations")
		return
	}
	limit, offset, err := automationPage(r)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_QUERY", err.Error(), nil)
		return
	}
	filter := domain.AutomationFilter{Limit: limit, Offset: offset}
	if value := r.URL.Query().Get("projectId"); value != "" {
		id := domain.ProjectID(value)
		filter.ProjectID = &id
	}
	if value := r.URL.Query().Get("enabled"); value != "" {
		enabled, parseErr := strconv.ParseBool(value)
		if parseErr != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_QUERY", "enabled must be true or false", nil)
			return
		}
		filter.Enabled = &enabled
	}
	page, err := c.Svc.List(r.Context(), filter)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	items := make([]AutomationResponse, 0, len(page.Items))
	for _, rec := range page.Items {
		items = append(items, readAutomationResponse(r, rec))
	}
	next := ""
	if offset+int64(len(items)) < page.Total {
		next = encodeAutomationCursor(offset + int64(len(items)))
	}
	envelope.WriteJSON(w, http.StatusOK, ListAutomationsResponse{Automations: items, NextCursor: next})
}

func (c *AutomationsController) update(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/automations/{automationId}")
		return
	}
	var req UpdateAutomationRequest
	if err := decodeJSONStrict(r, &req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	owner, ok := c.owner(w, r, "/api/v1/automations/{automationId}")
	if !ok {
		return
	}
	input := automationsvc.UpdateInput{OwnerID: owner.ID, OwnerName: owner.Name, UseCase: req.UseCase, Model: req.Model, Mode: req.Mode, Effort: req.Effort, DisplayName: req.DisplayName, Prompt: req.Prompt, RRule: req.RRule, Cron: req.Cron, Timezone: req.Timezone, Enabled: req.Enabled,
		HookSecret: req.HookSecret, HookSignatureHeader: req.HookSignatureHeader, HookFilters: req.HookFilters, HookDedupeKey: req.HookDedupeKey, ContinueSession: req.ContinueSession}
	if req.Kind != nil {
		value := domain.SessionKind(*req.Kind)
		input.Kind = &value
	}
	if req.Harness != nil {
		value := domain.AgentHarness(*req.Harness)
		input.Harness = &value
	}
	rec, err := c.Svc.Update(r.Context(), domain.AutomationID(chi.URLParam(r, "automationId")), input)
	if err == nil && owner.WebhookURL != "" {
		if err := c.Webhook.SaveBot(owner.ID, webhook.Config{URL: owner.WebhookURL, Key: owner.WebhookKey}); err != nil {
			writeWebhookFailure(w, r, rec)
			return
		}
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, AutomationEnvelope{Automation: automationResponse(rec)})
}

func (c *AutomationsController) delete(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/automations/{automationId}")
		return
	}
	if err := c.Svc.Delete(r.Context(), domain.AutomationID(chi.URLParam(r, "automationId"))); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *AutomationsController) runs(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/automations/{automationId}/runs")
		return
	}
	limit, offset, err := automationPage(r)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_QUERY", err.Error(), nil)
		return
	}
	page, err := c.Svc.Runs(r.Context(), domain.AutomationRunFilter{AutomationID: domain.AutomationID(chi.URLParam(r, "automationId")), Limit: limit, Offset: offset})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	items := make([]AutomationRunResponse, 0, len(page.Items))
	for _, run := range page.Items {
		items = append(items, automationRunResponse(run))
	}
	next := ""
	if offset+int64(len(items)) < page.Total {
		next = encodeAutomationCursor(offset + int64(len(items)))
	}
	envelope.WriteJSON(w, http.StatusOK, ListAutomationRunsResponse{Runs: items, NextCursor: next})
}

func (c *AutomationsController) runNow(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/automations/{automationId}/run")
		return
	}
	run, err := c.Svc.RunNow(r.Context(), domain.AutomationID(chi.URLParam(r, "automationId")))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, AutomationRunEnvelope{Run: automationRunResponse(run)})
}

func readAutomationResponse(r *http.Request, rec domain.Automation) AutomationResponse {
	if requestscope.CredentialFrom(r.Context()).ViewOnly {
		rec.HookKey = ""
	}
	return automationResponse(rec)
}

func automationResponse(rec domain.Automation) AutomationResponse {
	var latest *AutomationRunSummaryResponse
	if rec.LatestRun != nil {
		response := automationRunSummaryResponse(*rec.LatestRun)
		latest = &response
	}
	var active *AutomationRunSummaryResponse
	if rec.ActiveRun != nil {
		response := automationRunSummaryResponse(*rec.ActiveRun)
		active = &response
	}
	return AutomationResponse{ID: string(rec.ID), ProjectID: string(rec.ProjectID), DisplayName: rec.DisplayName, Prompt: rec.Prompt, TemplateID: rec.TemplateID, UseCase: rec.UseCase, Kind: string(rec.Kind), Harness: string(rec.Harness), Model: rec.Model, Mode: rec.Mode, Effort: rec.Effort, RRule: rec.RRuleText, Timezone: rec.Timezone, Enabled: rec.Enabled, NextRunAt: rec.NextRunAt, LastRunAt: rec.LastRunAt, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, LatestRun: latest, ActiveRun: active,
		Trigger: rec.Trigger, HookKey: rec.HookKey, HookSecretSet: rec.HookSecret != "", HookSignatureHeader: rec.HookSignatureHeader, HookFilters: rec.HookFilters, HookDedupeKey: rec.HookDedupeKey, ContinueSession: rec.ContinueSession}
}
func automationRunSummaryResponse(run domain.AutomationRun) AutomationRunSummaryResponse {
	response := AutomationRunSummaryResponse{ID: string(run.ID), Status: string(run.Status), ScheduledFor: run.ScheduledFor, ErrorMessage: run.ErrorMessage, StartedAt: run.StartedAt, FinishedAt: run.FinishedAt, Manual: run.Manual}
	if run.SessionID != nil {
		response.SessionID = string(*run.SessionID)
	}
	return response
}
func automationRunResponse(run domain.AutomationRun) AutomationRunResponse {
	response := AutomationRunResponse{ID: string(run.ID), AutomationID: string(run.AutomationID), ScheduledFor: run.ScheduledFor, Status: string(run.Status), AttemptCount: run.AttemptCount, ClaimedAt: run.ClaimedAt, LeaseExpiresAt: run.LeaseExpiresAt, StartedAt: run.StartedAt, FinishedAt: run.FinishedAt, ErrorMessage: run.ErrorMessage, CreatedAt: run.CreatedAt, UpdatedAt: run.UpdatedAt, Manual: run.Manual}
	if run.SessionID != nil {
		response.SessionID = string(*run.SessionID)
	}
	return response
}
func automationPage(r *http.Request) (int64, int64, error) {
	limit := int64(50)
	if raw := r.URL.Query().Get("limit"); raw != "" {
		parsed, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || parsed < 1 || parsed > 100 {
			return 0, 0, errors.Errorf("limit must be between 1 and 100")
		}
		limit = parsed
	}
	offset := int64(0)
	if cursor := r.URL.Query().Get("cursor"); cursor != "" {
		decoded, err := base64.RawURLEncoding.DecodeString(cursor)
		if err != nil {
			return 0, 0, errors.Errorf("cursor is invalid")
		}
		parsed, err := strconv.ParseInt(string(decoded), 10, 64)
		if err != nil || parsed < 0 {
			return 0, 0, errors.Errorf("cursor is invalid")
		}
		offset = parsed
	}
	return limit, offset, nil
}
func encodeAutomationCursor(offset int64) string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(offset, 10)))
}
