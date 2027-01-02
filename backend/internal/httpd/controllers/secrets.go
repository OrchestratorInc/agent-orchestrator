package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/secrets"
)

const secretBodyLimit = 256 << 10

// SecretsService is the controller-facing secrets contract.
type SecretsService interface {
	Accounts(ctx context.Context) ([]secrets.Account, error)
	SaveAccount(ctx context.Context, id, name, account string) (secrets.Account, error)
	RemoveAccount(ctx context.Context, id string) error
	SaveFile(ctx context.Context, value string, reference *domain.SecretReference) (string, error)
	ReadForUser(ctx context.Context, reference domain.SecretReference) (string, error)
}

// SecretsController owns the 1Password accounts and the private secret files.
type SecretsController struct {
	Svc SecretsService
}

// Register mounts the secret routes.
func (c *SecretsController) Register(r chi.Router) {
	r.Get("/secrets/accounts", c.accounts)
	r.Post("/secrets/accounts", c.saveAccount)
	r.Put("/secrets/accounts/{accountId}", c.saveAccount)
	r.Delete("/secrets/accounts/{accountId}", c.removeAccount)
	r.Post("/secrets/files", c.saveFile)
	r.Post("/secrets/read", c.read)
}

func (c *SecretsController) ready(w http.ResponseWriter, r *http.Request, path string) bool {
	w.Header().Set("Cache-Control", "no-store")
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, path)
		return false
	}
	return true
}

func (c *SecretsController) accounts(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "/api/v1/secrets/accounts") {
		return
	}
	accounts, err := c.Svc.Accounts(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SecretAccountsResponse{Accounts: accounts})
}

func (c *SecretsController) saveAccount(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "/api/v1/secrets/accounts") {
		return
	}
	var req SaveSecretAccountRequest
	if !decodeSecretBody(w, r, &req) {
		return
	}
	account, err := c.Svc.SaveAccount(r.Context(), chi.URLParam(r, "accountId"), req.Name, req.Account)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, account)
}

func (c *SecretsController) removeAccount(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "/api/v1/secrets/accounts/{accountId}") {
		return
	}
	if err := c.Svc.RemoveAccount(r.Context(), chi.URLParam(r, "accountId")); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *SecretsController) saveFile(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "/api/v1/secrets/files") {
		return
	}
	var req SaveSecretFileRequest
	if !decodeSecretBody(w, r, &req) {
		return
	}
	path, err := c.Svc.SaveFile(r.Context(), req.Value, req.Reference)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SaveSecretFileResponse{Path: path})
}

func (c *SecretsController) read(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "/api/v1/secrets/read") {
		return
	}
	var reference domain.SecretReference
	if !decodeSecretBody(w, r, &reference) {
		return
	}
	value, err := c.Svc.ReadForUser(r.Context(), reference)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ReadSecretResponse{Value: value})
}

func decodeSecretBody(w http.ResponseWriter, r *http.Request, into any) bool {
	return decodeConversationBodyLimit(w, r, into, secretBodyLimit)
}
