package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/webhook"
)

// WebhookService is satisfied by *webhook.Dispatcher.
type WebhookService interface {
	Config() (webhook.Config, bool, error)
	Save(webhook.Config) error
	Remove() error
	Test(context.Context) (int, error)
	SaveBot(id string, c webhook.Config) error
}

// SessionOwners reads a session and sets the outside bot that owns it.
type SessionOwners interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
	SetOwner(ctx context.Context, id domain.SessionID, ownerID, ownerName string) error
}

// WebhookController owns the /webhook routes. It never returns the URL's path
// or the key, and refuses agents: the webhook receives every event.
type WebhookController struct {
	Svc    WebhookService
	Owners SessionOwners
	claims sync.Mutex
}

// Register mounts the webhook routes.
func (c *WebhookController) Register(r chi.Router) {
	r.Get("/webhook", c.get)
	r.Put("/webhook", c.put)
	r.Delete("/webhook", c.remove)
	r.Post("/webhook/test", c.test)
	r.Put("/sessions/{sessionId}/owner", c.putOwner)
	r.Delete("/sessions/{sessionId}/owner", c.removeOwner)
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
	if !httpsWhenRemote(w, r, req.URL) {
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

func httpsWhenRemote(w http.ResponseWriter, r *http.Request, raw string) bool {
	if u, err := url.Parse(strings.TrimSpace(raw)); (requestscope.IsLAN(r.Context()) || access.CallerFrom(r.Context()).Grant != nil) && (err != nil || u.Scheme != "https") {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WEBHOOK",
			"Over remote access or with a token, the webhook URL must start with https://", nil)
		return false
	}
	return true
}

func validateSessionOwner(w http.ResponseWriter, r *http.Request, req *PutSessionOwnerRequest) bool {
	id, name := strings.TrimSpace(req.ID), []rune(strings.Join(strings.Fields(domain.SanitizeControlChars(req.Name)), " "))
	if id == "" || len(id) > 128 || len(name) == 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_OWNER", "An owner needs an id of at most 128 characters and a name", nil)
		return false
	}
	if req.WebhookURL != "" {
		if !httpsWhenRemote(w, r, req.WebhookURL) {
			return false
		}
		if _, err := webhook.Validate(webhook.Config{URL: req.WebhookURL, Key: req.WebhookKey}); err != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WEBHOOK", err.Error(), nil)
			return false
		}
	}
	req.ID, req.Name = id, string(name[:min(len(name), 60)])
	return true
}

func (c *WebhookController) putOwner(w http.ResponseWriter, r *http.Request) {
	if !c.allowed(w, r, "PUT", "/api/v1/sessions/{sessionId}/owner") {
		return
	}
	var req PutSessionOwnerRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if !validateSessionOwner(w, r, &req) {
		return
	}
	id, ownerName := req.ID, req.Name
	if c.Owners == nil {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/sessions/{sessionId}/owner")
		return
	}
	sid, ctx := sessionID(r), context.WithoutCancel(r.Context())
	c.claims.Lock()
	defer c.claims.Unlock()
	prev, err := c.Owners.Get(ctx, sid)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if err := c.Owners.SetOwner(ctx, sid, id, ownerName); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if req.WebhookURL != "" {
		if err := c.Svc.SaveBot(id, webhook.Config{URL: req.WebhookURL, Key: req.WebhookKey}); err != nil {
			if undoErr := c.Owners.SetOwner(ctx, sid, prev.OwnerID, prev.OwnerName); undoErr != nil {
				err = errors.Join(err, undoErr)
			}
			envelope.WriteError(w, r, err)
			return
		}
	}
	envelope.WriteJSON(w, http.StatusOK, SessionOwnerResponse{OK: true, SessionID: sid, OwnerName: ownerName})
}

func (c *WebhookController) removeOwner(w http.ResponseWriter, r *http.Request) {
	if !c.allowed(w, r, "DELETE", "/api/v1/sessions/{sessionId}/owner") {
		return
	}
	if c.Owners == nil {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/sessions/{sessionId}/owner")
		return
	}
	c.claims.Lock()
	defer c.claims.Unlock()
	if err := c.Owners.SetOwner(r.Context(), sessionID(r), "", ""); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionOwnerResponse{OK: true, SessionID: sessionID(r)})
}

var errWebhookRequiresUser = apierr.Forbidden("WEBHOOK_REQUIRES_USER",
	"Only the user or a paired remote can read or change the notification webhook")

// CallerRefusal says why this caller may not make the request, or nil, without running it.
func (c *WebhookController) CallerRefusal(r *http.Request) error {
	switch chi.RouteContext(r.Context()).RoutePattern() {
	case "/api/v1/webhook", "/api/v1/webhook/test", "/api/v1/sessions/{sessionId}/owner":
		if fromAgent(r) {
			return errWebhookRequiresUser
		}
	}
	return nil
}

func (c *WebhookController) allowed(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if fromAgent(r) {
		envelope.WriteError(w, r, errWebhookRequiresUser)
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
