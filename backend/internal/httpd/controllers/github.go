package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/githubpat"
)

// GitHubPATService is the controller-facing contract for local GitHub PAT management.
type GitHubPATService interface {
	StorePAT(ctx context.Context, token string) error
	StoreOAuthToken(ctx context.Context, token, refreshToken string, expiresAt, refreshTokenExpiresAt time.Time) error
	HasPAT(ctx context.Context) bool
	// Login is the GitHub username AO is signed in as (a stored token or the
	// gh CLI), or "" when unknown.
	Login(ctx context.Context) string
	DeletePAT(ctx context.Context) error
	ListRepos(ctx context.Context) ([]githubpat.Repo, error)
}

// GitHubStatusResponse reports whether a token is stored and whom AO is signed
// in to GitHub as.
type GitHubStatusResponse struct {
	Connected bool   `json:"connected"`
	Login     string `json:"login,omitempty" description:"GitHub username AO is signed in as, from a stored token or the gh CLI; absent when it could not be resolved."`
}

// GitHubRepositoryQuery names the repository GET /github/repository looks up.
type GitHubRepositoryQuery struct {
	URL string `query:"url" required:"true" description:"Repository URL or Git SSH remote, such as a Cloud project's repository."`
}

// GitHubRepositoryResponse is GitHub's current identity for a github.com
// repository, as project details report it for a local project's origin.
// Both fields are absent when the URL is on another host or GitHub does not
// know the repository.
type GitHubRepositoryResponse struct {
	Repo           string `json:"repo,omitempty" description:"GitHub's current owner/name, which differs from the URL's after a rename or transfer."`
	OwnerAvatarURL string `json:"ownerAvatarUrl,omitempty" description:"The owner's id-based avatar on avatars.githubusercontent.com."`
}

// GitHubController owns the local GitHub PAT + repos routes.
type GitHubController struct {
	Svc GitHubPATService
	// Repos resolves a github.com repository to its current identity with
	// AO's GitHub auth. Left nil, GET /github/repository reports nothing.
	Repos ports.GitHubRepositoryResolver
}

// Register mounts the GitHub routes on the supplied router.
func (c *GitHubController) Register(r chi.Router) {
	r.Put("/github/pat", c.putPAT)
	r.Delete("/github/pat", c.deletePAT)
	r.Get("/github/status", c.status)
	r.Get("/github/repos", c.listRepos)
	r.Get("/github/repository", c.repository)
}

// PutGitHubPATRequest is the request body for storing a GitHub PAT. For an
// expiring GitHub App OAuth token, the optional refresh fields let the daemon
// renew the token without a manual reconnect; a plain PAT sends only 'pat'.
type PutGitHubPATRequest struct {
	PAT string `json:"pat"`
	// Optional OAuth refresh material. RefreshToken empty => stored as a plain,
	// non-refreshable credential. ExpiresIn / RefreshTokenExpiresIn are seconds
	// from now, as returned by GitHub's token exchange.
	RefreshToken          string `json:"refreshToken,omitempty"`
	ExpiresIn             int    `json:"expiresIn,omitempty"`
	RefreshTokenExpiresIn int    `json:"refreshTokenExpiresIn,omitempty"`
}

func (c *GitHubController) putPAT(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPut, "/api/v1/github/pat")
		return
	}
	var body PutGitHubPATRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.PAT == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_REQUEST", "A non-empty 'pat' field is required.", nil)
		return
	}
	var err error
	if body.RefreshToken != "" {
		now := time.Now().UTC()
		var expiresAt, refreshExpiresAt time.Time
		if body.ExpiresIn > 0 {
			expiresAt = now.Add(time.Duration(body.ExpiresIn) * time.Second)
		}
		if body.RefreshTokenExpiresIn > 0 {
			refreshExpiresAt = now.Add(time.Duration(body.RefreshTokenExpiresIn) * time.Second)
		}
		err = c.Svc.StoreOAuthToken(r.Context(), body.PAT, body.RefreshToken, expiresAt, refreshExpiresAt)
	} else {
		err = c.Svc.StorePAT(r.Context(), body.PAT)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (c *GitHubController) deletePAT(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/github/pat")
		return
	}
	if err := c.Svc.DeletePAT(r.Context()); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (c *GitHubController) status(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/github/status")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, GitHubStatusResponse{Connected: c.Svc.HasPAT(r.Context()), Login: c.Svc.Login(r.Context())})
}

func (c *GitHubController) listRepos(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/github/repos")
		return
	}
	repos, err := c.Svc.ListRepos(r.Context())
	if err != nil {
		if errors.Is(err, githubpat.ErrInvalidCredentials) {
			envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "GITHUB_AUTH_INVALID", "GitHub authorization expired. Reconnect GitHub to continue.", nil)
			return
		}
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, map[string]any{"repos": repos})
}

// repository resolves a repository URL that is not a local project's origin
// (a Cloud project's repository) the way project details resolve one, so its
// owner avatar matches a local project's.
func (c *GitHubController) repository(w http.ResponseWriter, r *http.Request) {
	raw := strings.TrimSpace(r.URL.Query().Get("url"))
	if raw == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_REQUEST", "A non-empty 'url' query parameter is required.", nil)
		return
	}
	// Only github.com is looked up: sending a self-hosted remote's host or
	// owner to GitHub would leak internal names.
	id, err := domain.ParseRepositoryIdentity(raw)
	if c.Repos == nil || err != nil || id.Host != "github.com" {
		envelope.WriteJSON(w, http.StatusOK, GitHubRepositoryResponse{})
		return
	}
	repo, err := c.Repos.ResolveGitHubRepository(r.Context(), id.Namespace, id.Name)
	if errors.Is(err, ports.ErrSCMNotFound) {
		envelope.WriteJSON(w, http.StatusOK, GitHubRepositoryResponse{})
		return
	}
	if err != nil {
		// Offline, rate limited or a GitHub outage: an error, not an empty
		// answer, so the renderer keeps the avatar it already has.
		envelope.WriteAPIError(w, r, http.StatusServiceUnavailable, "unavailable", "GITHUB_REPOSITORY_UNAVAILABLE", "GitHub could not be reached to look up the repository.", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, GitHubRepositoryResponse{Repo: repo.FullName, OwnerAvatarURL: repo.OwnerAvatarURL})
}
