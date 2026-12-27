package controllers

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"sync"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/reposetup"
)

// RepoSetupService turns a picked folder into a repo a project can add: what
// it still needs, a preview of a fix, and the fix. The repo pickers call it
// before POST /projects/{id}/repos.
type RepoSetupService interface {
	CheckRepo(ctx context.Context, path string) (reposetup.RepoCheck, error)
	PlanRepoSetup(ctx context.Context, in reposetup.RepoSetupInput) (reposetup.RepoPlan, error)
	ApplyRepoSetup(ctx context.Context, in reposetup.RepoSetupInput) (reposetup.RepoSetupResult, error)
	ApplyRepoSetupWithProgress(ctx context.Context, in reposetup.RepoSetupInput, onProgress func(reposetup.RepoSetupProgress)) (reposetup.RepoSetupResult, error)
}

// RepoSetupController owns /repo-setup.
type RepoSetupController struct {
	Svc RepoSetupService
}

// Register mounts the repo setup routes.
func (c *RepoSetupController) Register(r chi.Router) {
	r.Post("/repo-setup/check", c.check)
	r.Post("/repo-setup/plan", c.plan)
	r.Post("/repo-setup/apply", c.apply)
	r.Post("/repo-setup/apply/stream", c.applyStream)
}

// RepoSetupPathRequest names a folder on this machine.
type RepoSetupPathRequest struct {
	Path string `json:"path"`
}

// RepoCheckEnvelope wraps what a picked folder needs before it can be added.
type RepoCheckEnvelope struct {
	Check reposetup.RepoCheck `json:"check"`
}

// RepoPlanEnvelope wraps a setup option's preview.
type RepoPlanEnvelope struct {
	Plan reposetup.RepoPlan `json:"plan"`
}

// RepoSetupEnvelope wraps what a setup option did.
type RepoSetupEnvelope struct {
	Result reposetup.RepoSetupResult `json:"result"`
}

// RepoSetupStreamEvent is the data of one server-sent event on
// POST /repo-setup/apply/stream. Exactly one field is set: progress events
// arrive as each step starts and finishes, and the last event carries the
// result or the error envelope the JSON route would have returned.
type RepoSetupStreamEvent struct {
	Progress *reposetup.RepoSetupProgress `json:"progress,omitempty"`
	Result   *reposetup.RepoSetupResult   `json:"result,omitempty"`
	Error    *envelope.APIError           `json:"error,omitempty"`
}

// check says whether a picked folder can be added as it is, and if not, what
// it lacks and the ways to fix it.
func (c *RepoSetupController) check(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/repo-setup/check")
		return
	}
	var req RepoSetupPathRequest
	if !decodeRepoSetupBody(w, r, &req) {
		return
	}
	check, err := c.Svc.CheckRepo(r.Context(), req.Path)
	if err != nil {
		envelope.WriteError(w, r, repoSetupAPIError(err))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RepoCheckEnvelope{Check: check})
}

// plan previews a setup option; it changes nothing.
func (c *RepoSetupController) plan(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/repo-setup/plan")
		return
	}
	var req reposetup.RepoSetupInput
	if !decodeRepoSetupBody(w, r, &req) {
		return
	}
	plan, err := c.Svc.PlanRepoSetup(r.Context(), req)
	if err != nil {
		envelope.WriteError(w, r, repoSetupAPIError(err))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RepoPlanEnvelope{Plan: plan})
}

// apply runs a setup option, then checks the folder again.
func (c *RepoSetupController) apply(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/repo-setup/apply")
		return
	}
	var req reposetup.RepoSetupInput
	if !decodeRepoSetupBody(w, r, &req) {
		return
	}
	result, err := c.Svc.ApplyRepoSetup(r.Context(), req)
	if err != nil {
		envelope.WriteError(w, r, repoSetupAPIError(err))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RepoSetupEnvelope{Result: result})
}

// applyStream runs the same setup as apply and reports each step as a
// server-sent event while it runs, so the setup card can show its progress.
func (c *RepoSetupController) applyStream(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/repo-setup/apply/stream")
		return
	}
	var req reposetup.RepoSetupInput
	if !decodeRepoSetupBody(w, r, &req) {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "SSE_UNSUPPORTED", "Streaming is not supported by this server", nil)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	var mu sync.Mutex
	done := false
	send := func(event RepoSetupStreamEvent, final bool) {
		mu.Lock()
		defer mu.Unlock()
		if done {
			return
		}
		done = final
		data, err := json.Marshal(event)
		if err != nil {
			return
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", data); err != nil {
			return
		}
		flusher.Flush()
	}
	result, err := c.Svc.ApplyRepoSetupWithProgress(r.Context(), req, func(progress reposetup.RepoSetupProgress) {
		send(RepoSetupStreamEvent{Progress: &progress}, false)
	})
	if err != nil {
		apiErr := envelope.StreamError(r, repoSetupAPIError(err))
		send(RepoSetupStreamEvent{Error: &apiErr}, true)
		return
	}
	send(RepoSetupStreamEvent{Result: &result}, true)
}

// repoSetupAPIError maps folder and setup errors to API errors. Every refusal
// about the folder itself is a REPO_FOLDER_* or REPO_SETUP_* code, so the
// pickers can tell it from a transient failure.
func repoSetupAPIError(err error) error {
	return folderSetupAPIError(err, nil, func(code string) string { return code })
}

// folderSetupAPIError maps folder and setup errors to API errors. details go
// with refusals that depend on what the folder is; code renames each code for
// a route that names them differently.
func folderSetupAPIError(err error, details map[string]any, code func(string) string) error {
	var secrets *reposetup.RepoSecretsError
	if errors.As(err, &secrets) {
		return apierr.Conflict(code("REPO_SETUP_HAS_SECRETS"), err.Error(), map[string]any{"files": secrets.Files})
	}
	var nested *reposetup.NestedReposError
	if errors.As(err, &nested) {
		withRepos := map[string]any{"repos": nested.Repos}
		for key, value := range details {
			withRepos[key] = value
		}
		return apierr.Conflict(code("REPO_FOLDER_NESTED_REPOS"), err.Error(), withRepos)
	}
	switch {
	case errors.Is(err, reposetup.ErrStagingChanged):
		return apierr.Conflict(code("REPO_SETUP_STAGING_KEPT"), err.Error(), details)
	case errors.Is(err, reposetup.ErrFolderTooLarge):
		return apierr.Invalid(code("REPO_FOLDER_TOO_LARGE"), err.Error(), nil)
	case errors.Is(err, reposetup.ErrFolderNeedsConfirm):
		return apierr.Conflict(code("REPO_FOLDER_NEEDS_CONFIRM"), err.Error(), details)
	case errors.Is(err, reposetup.ErrFolderHasGitignore):
		return apierr.Conflict(code("REPO_FOLDER_HAS_GITIGNORE"), err.Error(), details)
	case errors.Is(err, reposetup.ErrFolderNestedRepos):
		return apierr.Conflict(code("REPO_FOLDER_NESTED_REPOS"), err.Error(), details)
	case errors.Is(err, reposetup.ErrFolderNotInitable):
		return apierr.Conflict(code("REPO_FOLDER_NOT_INITABLE"), err.Error(), details)
	case errors.Is(err, reposetup.ErrRemoteExists):
		return apierr.Conflict(code("REPO_FOLDER_REMOTE_EXISTS"), err.Error(), details)
	case errors.Is(err, reposetup.ErrRemoteNeedsCommit):
		return apierr.Conflict(code("REPO_FOLDER_NOT_A_REPO"), err.Error(), details)
	case errors.Is(err, reposetup.ErrFolderUnsafe):
		return apierr.Invalid(code("REPO_FOLDER_UNSAFE"), err.Error(), nil)
	case errors.Is(err, reposetup.ErrFolderNotReadable):
		return apierr.Invalid(code("REPO_FOLDER_NOT_READABLE"), reposetup.ErrFolderNotReadable.Error(), nil)
	case errors.Is(err, reposetup.ErrRepoOptionInvalid):
		return apierr.Invalid(code("REPO_SETUP_OPTION_INVALID"), err.Error(), nil)
	case errors.Is(err, reposetup.ErrRemoteInvalid):
		return apierr.Invalid(code("REPO_FOLDER_REMOTE_INVALID"), err.Error(), nil)
	case errors.Is(err, reposetup.ErrRemoteCreateFailed):
		return apierr.Invalid(code("REPO_FOLDER_REMOTE_CREATE_FAILED"), err.Error(), nil)
	case errors.Is(err, reposetup.ErrRemotePushFailed):
		return apierr.Invalid(code("REPO_FOLDER_REMOTE_PUSH_FAILED"), err.Error(), details)
	case errors.Is(err, fs.ErrNotExist):
		return apierr.Invalid(code("REPO_FOLDER_NOT_FOUND"), "folder not found", nil)
	case errors.Is(err, reposetup.ErrFolderPath):
		return apierr.Invalid(code("REPO_FOLDER_INVALID"), err.Error(), nil)
	}
	return err
}

// maxRepoSetupBodyBytes bounds a repo setup request body.
const maxRepoSetupBodyBytes = 512 << 10

func decodeRepoSetupBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxRepoSetupBodyBytes)
	if err := decodeJSONStrict(r, dst); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			envelope.WriteAPIError(w, r, http.StatusRequestEntityTooLarge, "bad_request", "BODY_TOO_LARGE", "Request body is too large", nil)
			return false
		}
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return false
	}
	return true
}
