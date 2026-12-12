package controllers

import (
	"context"
	"fmt"
	"net/http"
	"net/url"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	botsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/bot"
)

// maxBotBodyBytes bounds a bot request body: a definition with its repos'
// setup.
const maxBotBodyBytes = 512 << 10

// BotService is the controller-facing bot contract.
type BotService interface {
	List(ctx context.Context) ([]domain.Bot, error)
	Get(ctx context.Context, id domain.BotID) (domain.Bot, error)
	Repos(ctx context.Context, id domain.BotID) ([]domain.BotRepo, error)
	Create(ctx context.Context, in botsvc.CreateInput) (domain.Bot, error)
	Update(ctx context.Context, id domain.BotID, in botsvc.UpdateInput) (domain.Bot, error)
	SetObjective(ctx context.Context, id domain.BotID, objective string, byAgent bool) (domain.Bot, error)
	ReplaceRepos(ctx context.Context, id domain.BotID, in []botsvc.RepoInput) ([]domain.BotRepo, error)
	Delete(ctx context.Context, id domain.BotID) error
}

// BotsController owns the /bots routes: local bots and their repos. Bots have
// no project.
type BotsController struct {
	Svc BotService
}

// Register mounts the bot routes.
func (c *BotsController) Register(r chi.Router) {
	r.Get("/bots", c.list)
	r.Post("/bots", c.create)
	r.Get("/bots/{botId}", c.get)
	r.Patch("/bots/{botId}", c.update)
	r.Delete("/bots/{botId}", c.delete)
	r.Put("/bots/{botId}/repos", c.replaceRepos)
	r.Put("/bots/{botId}/objective", c.setObjective)
	// TODO(bots): a route that calls the bot service's Invoke belongs here
	// with the external and @-tag invocation work. Until then the bot's own
	// chat is its only caller.
}

func (c *BotsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/bots")
		return
	}
	bots, err := c.Svc.List(r.Context())
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	out := ListBotsResponse{Bots: make([]BotResponse, 0, len(bots))}
	for _, bot := range bots {
		repos, err := c.Svc.Repos(r.Context(), bot.ID)
		if err != nil {
			writeBotError(w, r, err)
			return
		}
		out.Bots = append(out.Bots, botResponse(bot, repos))
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *BotsController) create(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/bots")
		return
	}
	var req CreateBotRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	in := botsvc.CreateInput{Name: req.Name, Color: req.Color, Repos: botRepoInputs(req.Repos)}
	if req.Settings != nil {
		in.Settings = *req.Settings
	}
	bot, err := c.Svc.Create(r.Context(), in)
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	c.writeBot(w, r, http.StatusCreated, bot)
}

func (c *BotsController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/bots/{botId}")
		return
	}
	id, ok := botIDParam(w, r)
	if !ok {
		return
	}
	bot, err := c.Svc.Get(r.Context(), id)
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	c.writeBot(w, r, http.StatusOK, bot)
}

func (c *BotsController) update(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/bots/{botId}")
		return
	}
	id, ok := botIDParam(w, r)
	if !ok {
		return
	}
	var req UpdateBotRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	bot, err := c.Svc.Update(r.Context(), id, botsvc.UpdateInput{Name: req.Name, Color: req.Color, Settings: req.Settings, ByAgent: byAgent(r)})
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	c.writeBot(w, r, http.StatusOK, bot)
}

func (c *BotsController) setObjective(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/bots/{botId}/objective")
		return
	}
	id, ok := botIDParam(w, r)
	if !ok {
		return
	}
	var req SetBotObjectiveRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	if req.Objective == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "BOT_OBJECTIVE_REQUIRED", `objective is required; send "" to go back to the default objective`, nil)
		return
	}
	bot, err := c.Svc.SetObjective(r.Context(), id, *req.Objective, byAgent(r))
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	c.writeBot(w, r, http.StatusOK, bot)
}

// byAgent reports a request an agent made, from its session or with an agent
// token, rather than the user. The bot service refuses agents some objective
// changes. Agent tokens cannot reach any bot route today (none is in the
// access catalog, so the gate refuses them first); counting them here keeps
// the rule in place if bot routes are ever cataloged for tokens.
func byAgent(r *http.Request) bool {
	switch access.CallerFrom(r.Context()).Kind {
	case access.CallerSession, access.CallerToken:
		return true
	}
	return false
}

func (c *BotsController) replaceRepos(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/bots/{botId}/repos")
		return
	}
	id, ok := botIDParam(w, r)
	if !ok {
		return
	}
	var req ReplaceBotReposRequest
	if !decodeBotBody(w, r, &req) {
		return
	}
	repos, err := c.Svc.ReplaceRepos(r.Context(), id, botRepoInputs(req.Repos))
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	bot, err := c.Svc.Get(r.Context(), id)
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, BotEnvelope{Bot: botResponse(bot, repos)})
}

// delete returns at once: the bot drops out of the API and, in the
// background, every session of the bot is killed, its folder removed, then the
// bot. Like archiving a session, a session folder with uncommitted changes is
// kept (the daemon logs it). Bots are never archived.
func (c *BotsController) delete(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/bots/{botId}")
		return
	}
	id, ok := botIDParam(w, r)
	if !ok {
		return
	}
	if err := c.Svc.Delete(r.Context(), id); err != nil {
		writeBotError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *BotsController) writeBot(w http.ResponseWriter, r *http.Request, status int, bot domain.Bot) {
	repos, err := c.Svc.Repos(r.Context(), bot.ID)
	if err != nil {
		writeBotError(w, r, err)
		return
	}
	envelope.WriteJSON(w, status, BotEnvelope{Bot: botResponse(bot, repos)})
}

func botIDParam(w http.ResponseWriter, r *http.Request) (domain.BotID, bool) {
	raw, err := url.PathUnescape(chi.URLParam(r, "botId"))
	if err != nil || raw == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "BOT_ID_INVALID", "Invalid bot id", nil)
		return "", false
	}
	return domain.BotID(raw), true
}

func decodeBotBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBotBodyBytes)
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

func botRepoInputs(in []BotRepoRequest) []botsvc.RepoInput {
	out := make([]botsvc.RepoInput, 0, len(in))
	for _, repo := range in {
		out = append(out, botsvc.RepoInput{Name: repo.Name, Path: repo.Path, Setup: repo.Setup})
	}
	return out
}

func botResponse(bot domain.Bot, repos []domain.BotRepo) BotResponse {
	out := BotResponse{
		ID: string(bot.ID), Name: bot.Name, Color: bot.Color,
		Settings: bot.Settings, Objective: bot.Settings.EffectiveObjective(), Runtime: string(bot.Runtime), HomeSessionID: string(bot.HomeSessionID),
		Repos: make([]BotRepoResponse, 0, len(repos)), CreatedAt: bot.CreatedAt, UpdatedAt: bot.UpdatedAt,
	}
	for _, repo := range repos {
		out.Repos = append(out.Repos, BotRepoResponse{
			ID: string(repo.ID), Name: repo.Name, Path: repo.Path, OriginURL: repo.OriginURL,
			DefaultBranch: repo.DefaultBranch, Setup: repo.Setup, AddedAt: repo.AddedAt,
		})
	}
	return out
}

// writeBotError maps bot service errors to API errors. Errors the session
// service already shaped (a home session that failed to start, say) keep
// their own code.
func writeBotError(w http.ResponseWriter, r *http.Request, err error) {
	envelope.WriteError(w, r, botAPIError(err))
}

func botAPIError(err error) error {
	var typed *apierr.Error
	var notReady *botsvc.RepoNotReadyError
	var incomplete *botsvc.IncompleteBotError
	switch {
	case errors.As(err, &incomplete):
		// The bot still exists, whatever went wrong first: name it so the
		// caller can delete it to finish the cleanup.
		e := apierr.InternalCause("BOT_CREATE_INCOMPLETE", fmt.Sprintf(
			"The bot's home session could not start and bot %s could not be removed. Delete it to finish.", incomplete.BotID), err)
		e.Details = map[string]any{"botId": string(incomplete.BotID)}
		return e
	case errors.Is(err, domain.ErrBotNotFound):
		return apierr.NotFound("BOT_NOT_FOUND", "Bot not found")
	case errors.Is(err, domain.ErrBotDeleting):
		return apierr.Conflict("BOT_DELETING", "The bot is being deleted", nil)
	case errors.Is(err, domain.ErrBotNameExists):
		return apierr.Conflict("BOT_NAME_EXISTS", "A bot with this name already exists", nil)
	case errors.Is(err, domain.ErrBotRepoNameExists):
		return apierr.Conflict("BOT_REPO_NAME_EXISTS", err.Error(), nil)
	case errors.Is(err, domain.ErrBotRepoPathExists):
		return apierr.Conflict("BOT_REPO_PATH_EXISTS", err.Error(), nil)
	case errors.As(err, &notReady):
		return apierr.Conflict("BOT_REPO_NOT_READY", err.Error(), map[string]any{"path": notReady.Path, "gaps": notReady.Gaps})
	case errors.Is(err, domain.ErrInvalidBotName),
		errors.Is(err, domain.ErrInvalidBotColor),
		errors.Is(err, domain.ErrInvalidBotSettings),
		errors.Is(err, domain.ErrInvalidBotRepo):
		return apierr.Invalid("BOT_INVALID", err.Error(), nil)
	case errors.Is(err, domain.ErrBotObjectiveLocked):
		return apierr.Forbidden("BOT_OBJECTIVE_LOCKED", err.Error())
	case errors.Is(err, domain.ErrBotSessionNotOwned):
		return apierr.Conflict("BOT_SESSION_NOT_OWNED", err.Error(), nil)
	case errors.Is(err, domain.ErrBotRepoNotOwned):
		return apierr.Conflict("BOT_REPO_NOT_OWNED", err.Error(), nil)
	case errors.As(err, &typed):
		return typed
	case errors.Is(err, botsvc.ErrHomeSession):
		return apierr.InternalCause("BOT_HOME_SESSION_FAILED", err.Error(), err)
	}
	return err
}
