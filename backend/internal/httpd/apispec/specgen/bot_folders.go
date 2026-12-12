package specgen

import (
	"net/http"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	botsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/bot"
)

// botFolderOperations declares /bots/folders: what a picked folder is, making
// an empty or non-git folder a repo a bot can add, and an optional remote.
func botFolderOperations() []operation {
	errs := func(statuses ...int) []respUnit {
		out := make([]respUnit, 0, len(statuses))
		for _, status := range statuses {
			out = append(out, respUnit{status, envelope.APIError{}})
		}
		return out
	}
	ok := respUnit{http.StatusOK, controllers.BotFolderEnvelope{}}
	setupErrs := errs(http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusConflict, http.StatusInternalServerError, http.StatusNotImplemented)
	return []operation{
		{
			method: http.MethodPost, path: "/api/v1/bots/folders/inspect", id: "inspectBotFolder", tag: "bots",
			summary: "Say what a picked folder is and what adding it to a bot takes; changes nothing",
			reqBody: controllers.BotFolderPathRequest{},
			resps: append([]respUnit{ok},
				errs(http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusInternalServerError, http.StatusNotImplemented)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/bots/folders/init", id: "initBotFolder", tag: "bots",
			summary: "Make an empty or non-git folder a repo with main and an initial commit; a folder with files needs confirm",
			reqBody: controllers.InitBotFolderRequest{},
			resps: append([]respUnit{ok},
				errs(http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusConflict, http.StatusInternalServerError, http.StatusNotImplemented)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/bots/folders/remote", id: "setBotFolderRemote", tag: "bots",
			summary: "Give a repo an origin remote, by URL or a new GitHub repository; optional",
			reqBody: controllers.SetBotFolderRemoteRequest{},
			resps: append([]respUnit{ok},
				errs(http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusConflict, http.StatusInternalServerError, http.StatusNotImplemented)...),
		},
		{
			method: http.MethodPost, path: "/api/v1/bots/repos/check", id: "checkBotRepo", tag: "bots",
			summary: "Say whether a picked folder can be added to a bot, and if not what it lacks and how to fix it",
			reqBody: controllers.BotFolderPathRequest{},
			resps:   append([]respUnit{{http.StatusOK, controllers.BotRepoCheckEnvelope{}}}, setupErrs...),
		},
		{
			method: http.MethodPost, path: "/api/v1/bots/repos/plan", id: "planBotRepoSetup", tag: "bots",
			summary: "Preview a setup option for a folder: the repository and the first commit; changes nothing",
			reqBody: botsvc.RepoSetupInput{},
			resps:   append([]respUnit{{http.StatusOK, controllers.BotRepoPlanEnvelope{}}}, setupErrs...),
		},
		{
			method: http.MethodPost, path: "/api/v1/bots/repos/apply", id: "applyBotRepoSetup", tag: "bots",
			summary: "Run a setup option for a folder (Git, first commit, GitHub repository, push), then check it again",
			reqBody: botsvc.RepoSetupInput{},
			resps:   append([]respUnit{{http.StatusOK, controllers.BotRepoSetupEnvelope{}}}, setupErrs...),
		},
		{
			method: http.MethodPost, path: "/api/v1/bots/repos/apply/stream", id: "applyBotRepoSetupStream", tag: "bots",
			summary: "Run a setup option for a folder, streaming each step as a server-sent event; the last event carries the result or the error",
			reqBody: botsvc.RepoSetupInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.BotRepoSetupStreamEvent{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
	}
}
