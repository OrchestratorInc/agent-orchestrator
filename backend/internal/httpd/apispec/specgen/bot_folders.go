package specgen

import (
	"net/http"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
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
	}
}
