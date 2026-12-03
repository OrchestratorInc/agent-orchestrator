package controllers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"sync"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	botsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/bot"
)

// BotFolderService turns a picked folder into a repo a bot can add. The bot
// pickers call it before adding the folder with POST /bots or
// PUT /bots/{botId}/repos.
type BotFolderService interface {
	InspectFolder(ctx context.Context, path string) (botsvc.FolderFacts, error)
	InitFolder(ctx context.Context, in botsvc.InitFolderInput) (botsvc.FolderFacts, error)
	SetRemote(ctx context.Context, in botsvc.RemoteInput) (botsvc.FolderFacts, error)
	CheckRepo(ctx context.Context, path string) (botsvc.RepoCheck, error)
	PlanRepoSetup(ctx context.Context, in botsvc.RepoSetupInput) (botsvc.RepoPlan, error)
	ApplyRepoSetup(ctx context.Context, in botsvc.RepoSetupInput) (botsvc.RepoSetupResult, error)
	ApplyRepoSetupWithProgress(ctx context.Context, in botsvc.RepoSetupInput, onProgress func(botsvc.RepoSetupProgress)) (botsvc.RepoSetupResult, error)
}

// BotFoldersController owns /bots/folders: what a picked folder is, making an
// empty or non-git folder a repo, and an optional remote.
type BotFoldersController struct {
	Svc BotFolderService
}

// Register mounts the bot folder routes.
func (c *BotFoldersController) Register(r chi.Router) {
	r.Post("/bots/folders/inspect", c.inspect)
	r.Post("/bots/folders/init", c.init)
	r.Post("/bots/folders/remote", c.remote)
	r.Post("/bots/repos/check", c.checkRepo)
	r.Post("/bots/repos/plan", c.planRepo)
	r.Post("/bots/repos/apply", c.applyRepo)
	r.Post("/bots/repos/apply/stream", c.applyRepoStream)
}

// BotRepoSetupStreamEvent is the data of one server-sent event on
// POST /bots/repos/apply/stream. Exactly one field is set: progress events
// arrive as each step starts and finishes, and the last event carries the
// result or the error envelope the JSON route would have returned.
type BotRepoSetupStreamEvent struct {
	Progress *botsvc.RepoSetupProgress `json:"progress,omitempty"`
	Result   *botsvc.RepoSetupResult   `json:"result,omitempty"`
	Error    *envelope.APIError        `json:"error,omitempty"`
}

// applyRepoStream runs the same setup as applyRepo and reports each step as a
// server-sent event while it runs, so the setup card can show its progress.
func (c *BotFoldersController) applyRepoStream(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots/repos/apply/stream")
		return
	}
	var req botsvc.RepoSetupInput
	if !decodeBotBody(w, r, &req) {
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
	send := func(event BotRepoSetupStreamEvent, final bool) {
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
	result, err := c.Svc.ApplyRepoSetupWithProgress(r.Context(), req, func(progress botsvc.RepoSetupProgress) {
		send(BotRepoSetupStreamEvent{Progress: &progress}, false)
	})
	if err != nil {
		apiErr := envelope.StreamError(r, apierr.KeepID(botFolderAPIError(err, botsvc.FolderFacts{}), err))
		send(BotRepoSetupStreamEvent{Error: &apiErr}, true)
		return
	}
	send(BotRepoSetupStreamEvent{Result: &result}, true)
}

// BotRepoCheckEnvelope wraps what a picked folder needs before a bot can use it.
type BotRepoCheckEnvelope struct {
	Check botsvc.RepoCheck `json:"check"`
}

// BotRepoPlanEnvelope wraps a setup option's preview.
type BotRepoPlanEnvelope struct {
	Plan botsvc.RepoPlan `json:"plan"`
}

// BotRepoSetupEnvelope wraps what a setup option did.
type BotRepoSetupEnvelope struct {
	Result botsvc.RepoSetupResult `json:"result"`
}

// checkRepo says whether a picked folder can be added to a bot as it is, and
// if not, what it lacks and the ways to fix it.
func (c *BotFoldersController) checkRepo(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots/repos/check")
		return
	}
	var req BotFolderPathRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	check, err := c.Svc.CheckRepo(r.Context(), req.Path)
	if err != nil {
		envelope.WriteError(w, r, apierr.KeepID(botFolderAPIError(err, botsvc.FolderFacts{}), err))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, BotRepoCheckEnvelope{Check: check})
}

// planRepo previews a setup option; it changes nothing.
func (c *BotFoldersController) planRepo(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots/repos/plan")
		return
	}
	var req botsvc.RepoSetupInput
	if !decodeBotBody(w, r, &req) {
		return
	}
	plan, err := c.Svc.PlanRepoSetup(r.Context(), req)
	if err != nil {
		envelope.WriteError(w, r, apierr.KeepID(botFolderAPIError(err, botsvc.FolderFacts{}), err))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, BotRepoPlanEnvelope{Plan: plan})
}

// applyRepo runs a setup option, then checks the folder again.
func (c *BotFoldersController) applyRepo(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots/repos/apply")
		return
	}
	var req botsvc.RepoSetupInput
	if !decodeBotBody(w, r, &req) {
		return
	}
	result, err := c.Svc.ApplyRepoSetup(r.Context(), req)
	if err != nil {
		envelope.WriteError(w, r, apierr.KeepID(botFolderAPIError(err, botsvc.FolderFacts{}), err))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, BotRepoSetupEnvelope{Result: result})
}

// BotFolderPathRequest names a folder on this machine.
type BotFolderPathRequest struct {
	Path string `json:"path"`
}

// InitBotFolderRequest makes a folder a repo with `main` and an initial
// commit. Confirm is required when the folder has files; Gitignore is written
// only when sent (the suggestion as the user accepted or edited it).
type InitBotFolderRequest struct {
	Path      string  `json:"path"`
	Confirm   bool    `json:"confirm,omitempty"`
	Gitignore *string `json:"gitignore,omitempty"`
}

// BotFolderGitHubRemote creates a GitHub repository for the folder.
type BotFolderGitHubRemote struct {
	Owner string `json:"owner"`
	Name  string `json:"name"`
	// Private defaults to true.
	Private *bool `json:"private,omitempty"`
}

// SetBotFolderRemoteRequest adds an origin remote: an existing URL, or a new
// GitHub repository that the current branch is pushed to. Exactly one is set.
type SetBotFolderRemoteRequest struct {
	Path   string                 `json:"path"`
	URL    string                 `json:"url,omitempty"`
	GitHub *BotFolderGitHubRemote `json:"github,omitempty"`
}

// BotFolderResponse describes a folder for the bot pickers.
type BotFolderResponse struct {
	Path string `json:"path"`
	// Kind is repo, empty, files, unborn, inside_repo or unsupported.
	Kind               string   `json:"kind" enum:"repo,empty,files,unborn,inside_repo,unsupported"`
	RepoRoot           string   `json:"repoRoot,omitempty"`
	NeedsConfirm       bool     `json:"needsConfirm"`
	HasGitignore       bool     `json:"hasGitignore"`
	SuggestedGitignore string   `json:"suggestedGitignore,omitempty"`
	NestedRepos        []string `json:"nestedRepos,omitempty"`
	OriginURL          string   `json:"originUrl,omitempty"`
}

// BotFolderEnvelope wraps one folder.
type BotFolderEnvelope struct {
	Folder BotFolderResponse `json:"folder"`
}

func (c *BotFoldersController) inspect(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots/folders/inspect")
		return
	}
	var req BotFolderPathRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	facts, err := c.Svc.InspectFolder(r.Context(), req.Path)
	writeBotFolder(w, r, facts, err)
}

func (c *BotFoldersController) init(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots/folders/init")
		return
	}
	var req InitBotFolderRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	facts, err := c.Svc.InitFolder(r.Context(), botsvc.InitFolderInput{Path: req.Path, Confirm: req.Confirm, Gitignore: req.Gitignore})
	writeBotFolder(w, r, facts, err)
}

func (c *BotFoldersController) remote(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots/folders/remote")
		return
	}
	var req SetBotFolderRemoteRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	in := botsvc.RemoteInput{Path: req.Path, URL: req.URL}
	if req.GitHub != nil {
		in.GitHub = &botsvc.GitHubRemote{Owner: req.GitHub.Owner, Name: req.GitHub.Name, Private: req.GitHub.Private}
	}
	facts, err := c.Svc.SetRemote(r.Context(), in)
	writeBotFolder(w, r, facts, err)
}

func writeBotFolder(w http.ResponseWriter, r *http.Request, facts botsvc.FolderFacts, err error) {
	if err != nil {
		envelope.WriteError(w, r, apierr.KeepID(botFolderAPIError(err, facts), err))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, BotFolderEnvelope{Folder: botFolderResponse(facts)})
}

func botFolderResponse(facts botsvc.FolderFacts) BotFolderResponse {
	return BotFolderResponse{
		Path: facts.Path, Kind: string(facts.Kind), RepoRoot: facts.RepoRoot,
		NeedsConfirm: facts.NeedsConfirm, HasGitignore: facts.HasGitignore,
		SuggestedGitignore: facts.SuggestedGitignore, NestedRepos: facts.NestedRepos,
		OriginURL: facts.OriginURL,
	}
}

// botFolderAPIError maps folder errors to API errors. A refusal that depends
// on what the folder is carries the folder, so the picker can show why.
func botFolderAPIError(err error, facts botsvc.FolderFacts) error {
	var details map[string]any
	if facts.Path != "" {
		details = map[string]any{"folder": botFolderResponse(facts)}
	}
	var secrets *botsvc.RepoSecretsError
	if errors.As(err, &secrets) {
		return apierr.Conflict("BOT_REPO_HAS_SECRETS", err.Error(), map[string]any{"files": secrets.Files})
	}
	switch {
	case errors.Is(err, botsvc.ErrFolderTooLarge):
		return apierr.Invalid("BOT_FOLDER_TOO_LARGE", err.Error(), nil)
	case errors.Is(err, botsvc.ErrFolderNeedsConfirm):
		return apierr.Conflict("BOT_FOLDER_NEEDS_CONFIRM", err.Error(), details)
	case errors.Is(err, botsvc.ErrFolderHasGitignore):
		return apierr.Conflict("BOT_FOLDER_HAS_GITIGNORE", err.Error(), details)
	case errors.Is(err, botsvc.ErrFolderNestedRepos):
		return apierr.Conflict("BOT_FOLDER_NESTED_REPOS", err.Error(), details)
	case errors.Is(err, botsvc.ErrFolderNotInitable):
		return apierr.Conflict("BOT_FOLDER_NOT_INITABLE", err.Error(), details)
	case errors.Is(err, botsvc.ErrRemoteExists):
		return apierr.Conflict("BOT_FOLDER_REMOTE_EXISTS", err.Error(), details)
	case errors.Is(err, botsvc.ErrRemoteNeedsCommit):
		return apierr.Conflict("BOT_FOLDER_NOT_A_REPO", err.Error(), details)
	case errors.Is(err, botsvc.ErrFolderUnsafe):
		return apierr.Invalid("BOT_FOLDER_UNSAFE", err.Error(), nil)
	case errors.Is(err, botsvc.ErrFolderNotReadable):
		return apierr.Invalid("BOT_FOLDER_NOT_READABLE", botsvc.ErrFolderNotReadable.Error(), nil)
	case errors.Is(err, botsvc.ErrRepoOptionInvalid):
		return apierr.Invalid("BOT_REPO_OPTION_INVALID", err.Error(), nil)
	case errors.Is(err, botsvc.ErrRemoteInvalid):
		return apierr.Invalid("BOT_FOLDER_REMOTE_INVALID", err.Error(), nil)
	case errors.Is(err, botsvc.ErrRemoteCreateFailed):
		return apierr.Invalid("BOT_FOLDER_REMOTE_CREATE_FAILED", err.Error(), nil)
	case errors.Is(err, botsvc.ErrRemotePushFailed):
		return apierr.Invalid("BOT_FOLDER_REMOTE_PUSH_FAILED", err.Error(), details)
	case errors.Is(err, fs.ErrNotExist):
		return apierr.Invalid("BOT_FOLDER_NOT_FOUND", "folder not found", nil)
	case errors.Is(err, botsvc.ErrFolderPath):
		return apierr.Invalid("BOT_FOLDER_INVALID", err.Error(), nil)
	}
	return err
}
