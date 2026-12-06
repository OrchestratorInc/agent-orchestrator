package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/webhook"
)

// WebhookService is satisfied by *webhook.Dispatcher.
type WebhookService interface {
	Config() (webhook.Config, bool, error)
	Save(webhook.Config) error
	Remove() error
	Test(context.Context) (int, error)
}

// WebhookController owns the /webhook routes. It never returns the URL's path
// or the key, and refuses agents: the webhook receives every event.
type WebhookController struct {
	Svc WebhookService
}

// Register mounts the webhook routes.
func (c *WebhookController) Register(r chi.Router) {
	r.Get("/webhook", c.get)
	r.Put("/webhook", c.put)
	r.Delete("/webhook", c.remove)
	r.Post("/webhook/test", c.test)
}

func (c *WebhookController) get(w http.ResponseWriter, r *http.Request) {
	if !c.allowed(w, r, "GET", "/api/v1/webhook") {
		return
	}
	c.writeView(w, r)
}

func (c *WebhookController) put(w http.ResponseWriter, r *http.Request) {
	if !c.allowed(w, r, "PUT", "/api/v1/webhook") {
		return
	}
	var req PutWebhookRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if u, err := url.Parse(strings.TrimSpace(req.URL)); (requestscope.IsLAN(r.Context()) || access.CallerFrom(r.Context()).Grant != nil) && (err != nil || u.Scheme != "https") {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WEBHOOK",
			"Over remote access or with a token, the webhook URL must start with https://", nil)
		return
	}
	if err := c.Svc.Save(webhook.Config{URL: req.URL, Key: req.Key}); err != nil {
		if errors.Is(err, webhook.ErrInvalidURL) || errors.Is(err, webhook.ErrInvalidKey) {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WEBHOOK", err.Error(), nil)
			return
		}
		envelope.WriteError(w, r, err)
		return
	}
	c.writeView(w, r)
}

func (c *WebhookController) remove(w http.ResponseWriter, r *http.Request) {
	if !c.allowed(w, r, "DELETE", "/api/v1/webhook") {
		return
	}
	if err := c.Svc.Remove(); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *WebhookController) test(w http.ResponseWriter, r *http.Request) {
	if !c.allowed(w, r, "POST", "/api/v1/webhook/test") {
		return
	}
	status, err := c.Svc.Test(r.Context())
	if errors.Is(err, webhook.ErrNotSet) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "WEBHOOK_NOT_SET", err.Error(), nil)
		return
	}
	resp := WebhookTestResponse{Status: status, OK: err == nil && status/100 == 2}
	if err != nil {
		resp.Error = err.Error()
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}

func (c *WebhookController) allowed(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if fromAgent(r) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "WEBHOOK_REQUIRES_USER",
			"Only the user or a paired remote can read or change the notification webhook", nil)
		return false
	}
	if c.Svc == nil {
		apispec.NotImplemented(w, r, method, path)
		return false
	}
	return true
}

func (c *WebhookController) writeView(w http.ResponseWriter, r *http.Request) {
	cfg, set, err := c.Svc.Config()
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, WebhookResponse{Set: set, Host: cfg.Host(), HasKey: cfg.Key != ""})
}
