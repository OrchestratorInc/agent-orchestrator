package specgen

import (
	"net/http"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/reposetup"
)

// repoSetupOperations declares /repo-setup: what a picked folder needs before
// a project can add it as a repo, a preview of a fix, and the fix.
func repoSetupOperations() []operation {
	errs := func(statuses ...int) []respUnit {
		out := make([]respUnit, 0, len(statuses))
		for _, status := range statuses {
			out = append(out, respUnit{status, envelope.APIError{}})
		}
		return out
	}
	setupErrs := errs(http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusConflict, http.StatusInternalServerError, http.StatusNotImplemented)
	return []operation{
		{
			method: http.MethodPost, path: "/api/v1/repo-setup/check", id: "checkRepoSetup", tag: "projects",
			summary: "Say whether a picked folder can be added to a project as a repo, and if not what it lacks and how to fix it",
			reqBody: controllers.RepoSetupPathRequest{},
			resps:   append([]respUnit{{http.StatusOK, controllers.RepoCheckEnvelope{}}}, setupErrs...),
		},
		{
			method: http.MethodPost, path: "/api/v1/repo-setup/plan", id: "planRepoSetup", tag: "projects",
			summary: "Preview a setup option for a folder: the repository and the first commit; changes nothing",
			reqBody: reposetup.RepoSetupInput{},
			resps:   append([]respUnit{{http.StatusOK, controllers.RepoPlanEnvelope{}}}, setupErrs...),
		},
		{
			method: http.MethodPost, path: "/api/v1/repo-setup/apply", id: "applyRepoSetup", tag: "projects",
			summary: "Run a setup option for a folder (Git, first commit, GitHub repository, push), then check it again",
			reqBody: reposetup.RepoSetupInput{},
			resps:   append([]respUnit{{http.StatusOK, controllers.RepoSetupEnvelope{}}}, setupErrs...),
		},
		{
			method: http.MethodPost, path: "/api/v1/repo-setup/apply/stream", id: "applyRepoSetupStream", tag: "projects",
			summary: "Run a setup option for a folder, streaming each step as a server-sent event; the last event carries the result or the error",
			reqBody: reposetup.RepoSetupInput{},
			resps: []respUnit{
				{http.StatusOK, controllers.RepoSetupStreamEvent{}},
				{http.StatusBadRequest, envelope.APIError{}},
				{http.StatusInternalServerError, envelope.APIError{}},
			},
			contentTypes: map[int]string{http.StatusOK: "text/event-stream"},
		},
	}
}
