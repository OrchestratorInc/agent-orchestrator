package controllers_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/reposetup"
)

type fakeRepoSetup struct{ checkErr error }

func (f fakeRepoSetup) CheckRepo(_ context.Context, path string) (reposetup.RepoCheck, error) {
	return reposetup.RepoCheck{Path: path, Name: "web", Ready: true}, f.checkErr
}
func (fakeRepoSetup) PlanRepoSetup(context.Context, reposetup.RepoSetupInput) (reposetup.RepoPlan, error) {
	return reposetup.RepoPlan{Repository: "octo/web"}, nil
}
func (fakeRepoSetup) ApplyRepoSetup(context.Context, reposetup.RepoSetupInput) (reposetup.RepoSetupResult, error) {
	return reposetup.RepoSetupResult{}, &reposetup.RepoSecretsError{Files: []string{".env"}}
}
func (fakeRepoSetup) ApplyRepoSetupWithProgress(context.Context, reposetup.RepoSetupInput, func(reposetup.RepoSetupProgress)) (reposetup.RepoSetupResult, error) {
	return reposetup.RepoSetupResult{}, nil
}

// Repo setup is served for projects at /repo-setup, with its own error codes.
func TestRepoSetupRoutes(t *testing.T) {
	serve := func(svc fakeRepoSetup) *httptest.Server {
		log := slog.New(slog.NewTextHandler(io.Discard, nil))
		srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{RepoSetup: svc}, httpd.ControlDeps{}))
		t.Cleanup(srv.Close)
		return srv
	}
	srv := serve(fakeRepoSetup{})
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/repo-setup/check", `{"path":"/code/web"}`)
	if status != http.StatusOK || !strings.Contains(string(body), `"ready":true`) {
		t.Fatalf("check = %d %s", status, body)
	}
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/repo-setup/plan", `{"path":"/code/web","option":"create_github"}`)
	if status != http.StatusOK || !strings.Contains(string(body), "octo/web") {
		t.Fatalf("plan = %d %s", status, body)
	}
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/repo-setup/apply", `{"path":"/code/web","option":"create_github"}`)
	assertErrorCode(t, body, status, http.StatusConflict, "REPO_SETUP_HAS_SECRETS")

	srv = serve(fakeRepoSetup{checkErr: reposetup.ErrFolderNestedRepos})
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/repo-setup/check", `{"path":"/code"}`)
	assertErrorCode(t, body, status, http.StatusConflict, "REPO_FOLDER_NESTED_REPOS")
}
