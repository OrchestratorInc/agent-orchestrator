package controllers_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	botsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/bot"
)

type fakeBotFolders struct {
	facts   botsvc.FolderFacts
	err     error
	inspect string
	init    botsvc.InitFolderInput
	remote  botsvc.RemoteInput
	called  string
	check   botsvc.RepoCheck
	plan    botsvc.RepoPlan
	result  botsvc.RepoSetupResult
	setup   botsvc.RepoSetupInput
}

func (f *fakeBotFolders) InspectFolder(_ context.Context, path string) (botsvc.FolderFacts, error) {
	f.called, f.inspect = "inspect", path
	return f.facts, f.err
}

func (f *fakeBotFolders) InitFolder(_ context.Context, in botsvc.InitFolderInput) (botsvc.FolderFacts, error) {
	f.called, f.init = "init", in
	return f.facts, f.err
}

func (f *fakeBotFolders) SetRemote(_ context.Context, in botsvc.RemoteInput) (botsvc.FolderFacts, error) {
	f.called, f.remote = "remote", in
	return f.facts, f.err
}

func (f *fakeBotFolders) CheckRepo(_ context.Context, path string) (botsvc.RepoCheck, error) {
	f.called, f.inspect = "check", path
	return f.check, f.err
}

func (f *fakeBotFolders) PlanRepoSetup(_ context.Context, in botsvc.RepoSetupInput) (botsvc.RepoPlan, error) {
	f.called, f.setup = "plan", in
	return f.plan, f.err
}

func (f *fakeBotFolders) ApplyRepoSetup(_ context.Context, in botsvc.RepoSetupInput) (botsvc.RepoSetupResult, error) {
	f.called, f.setup = "apply", in
	return f.result, f.err
}

func (f *fakeBotFolders) ApplyRepoSetupWithProgress(_ context.Context, in botsvc.RepoSetupInput, onProgress func(botsvc.RepoSetupProgress)) (botsvc.RepoSetupResult, error) {
	f.called, f.setup = "apply-stream", in
	for _, step := range f.plan.Steps {
		onProgress(botsvc.RepoSetupProgress{Step: step, State: "running"})
		onProgress(botsvc.RepoSetupProgress{Step: step, State: "done"})
	}
	return f.result, f.err
}

func newBotFolderTestServer(t *testing.T, svc controllers.BotFolderService) *httptest.Server {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{BotFolders: svc}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	return srv
}

func TestBotFoldersAPI_Inspect(t *testing.T) {
	svc := &fakeBotFolders{facts: botsvc.FolderFacts{
		Path: "/src/new", Kind: botsvc.FolderFiles, NeedsConfirm: true, SuggestedGitignore: ".env\n",
	}}
	srv := newBotFolderTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/folders/inspect", `{"path":"/src/new"}`)
	if status != http.StatusOK {
		t.Fatalf("inspect = %d; body=%s", status, body)
	}
	var got controllers.BotFolderEnvelope
	mustJSON(t, body, &got)
	if svc.inspect != "/src/new" || got.Folder.Kind != "files" || !got.Folder.NeedsConfirm || got.Folder.SuggestedGitignore != ".env\n" {
		t.Fatalf("inspect got %+v (path %q)", got, svc.inspect)
	}
}

func TestBotFoldersAPI_InitPassesConfirmAndGitignore(t *testing.T) {
	svc := &fakeBotFolders{facts: botsvc.FolderFacts{Path: "/src/new", Kind: botsvc.FolderRepo}}
	srv := newBotFolderTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/folders/init", `{"path":"/src/new","confirm":true,"gitignore":".env\n"}`)
	if status != http.StatusOK {
		t.Fatalf("init = %d; body=%s", status, body)
	}
	if !svc.init.Confirm || svc.init.Gitignore == nil || *svc.init.Gitignore != ".env\n" {
		t.Fatalf("init input = %+v", svc.init)
	}
	// No gitignore in the request means none reaches the service.
	_, _, _ = doRequest(t, srv, http.MethodPost, "/api/v1/bots/folders/init", `{"path":"/src/new"}`)
	if svc.init.Gitignore != nil || svc.init.Confirm {
		t.Fatalf("init input = %+v", svc.init)
	}
}

func TestBotFoldersAPI_RemoteGitHub(t *testing.T) {
	svc := &fakeBotFolders{facts: botsvc.FolderFacts{Path: "/src/new", Kind: botsvc.FolderRepo, OriginURL: "https://github.com/me/new.git"}}
	srv := newBotFolderTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/folders/remote", `{"path":"/src/new","github":{"owner":"me","name":"new","private":false}}`)
	if status != http.StatusOK {
		t.Fatalf("remote = %d; body=%s", status, body)
	}
	gh := svc.remote.GitHub
	if gh == nil || gh.Owner != "me" || gh.Name != "new" || gh.Private == nil || *gh.Private {
		t.Fatalf("remote input = %+v", svc.remote)
	}
}

func TestBotFoldersAPI_Errors(t *testing.T) {
	cases := []struct {
		err    error
		status int
		code   string
	}{
		{botsvc.ErrFolderNeedsConfirm, http.StatusConflict, "BOT_FOLDER_NEEDS_CONFIRM"},
		{fmt.Errorf("%w: child", botsvc.ErrFolderNestedRepos), http.StatusConflict, "BOT_FOLDER_NESTED_REPOS"},
		{botsvc.ErrFolderHasGitignore, http.StatusConflict, "BOT_FOLDER_HAS_GITIGNORE"},
		{botsvc.ErrRemoteExists, http.StatusConflict, "BOT_FOLDER_REMOTE_EXISTS"},
		{botsvc.ErrFolderUnsafe, http.StatusBadRequest, "BOT_FOLDER_UNSAFE"},
		{botsvc.ErrFolderNotReadable, http.StatusBadRequest, "BOT_FOLDER_NOT_READABLE"},
		{botsvc.ErrFolderPath, http.StatusBadRequest, "BOT_FOLDER_INVALID"},
		{botsvc.ErrRemoteInvalid, http.StatusBadRequest, "BOT_FOLDER_REMOTE_INVALID"},
		{fmt.Errorf("%w: gh missing", botsvc.ErrRemoteCreateFailed), http.StatusBadRequest, "BOT_FOLDER_REMOTE_CREATE_FAILED"},
	}
	for _, tc := range cases {
		svc := &fakeBotFolders{facts: botsvc.FolderFacts{Path: "/src/new", Kind: botsvc.FolderFiles}, err: tc.err}
		srv := newBotFolderTestServer(t, svc)
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/folders/init", `{"path":"/src/new"}`)
		if status != tc.status || !strings.Contains(string(body), tc.code) {
			t.Errorf("%v: status %d body %s", tc.err, status, body)
		}
	}
}

func TestBotFoldersAPI_NotWired(t *testing.T) {
	srv := newBotFolderTestServer(t, nil)
	_, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/folders/inspect", `{"path":"/x"}`)
	if status != http.StatusNotImplemented {
		t.Fatalf("status = %d", status)
	}
}

func TestBotReposAPI_CheckPlanApply(t *testing.T) {
	svc := &fakeBotFolders{
		check: botsvc.RepoCheck{Path: "/src/proto", Name: "proto", Gaps: []botsvc.RepoGap{{ID: botsvc.GapNotGit, Options: []botsvc.RepoOption{{ID: botsvc.OptionCreateGitHub, Recommended: true}, {ID: botsvc.OptionPickOther}}}}, Owners: []string{"me"}},
		plan:  botsvc.RepoPlan{Repository: "me/proto", Private: true, NewCommit: true, IncludedFiles: 2},
		result: botsvc.RepoSetupResult{Steps: []botsvc.RepoSetupStep{{ID: "pushed", Detail: "main"}}, Repository: "me/proto",
			Check: botsvc.RepoCheck{Path: "/src/proto", Name: "proto", Ready: true}},
	}
	srv := newBotFolderTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/repos/check", `{"path":"/src/proto"}`)
	var check controllers.BotRepoCheckEnvelope
	mustJSON(t, body, &check)
	if status != http.StatusOK || svc.inspect != "/src/proto" || check.Check.Gaps[0].ID != botsvc.GapNotGit || check.Check.Owners[0] != "me" {
		t.Fatalf("check = %d %s", status, body)
	}

	body, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/bots/repos/plan", `{"path":"/src/proto","option":"create_github","owner":"me","private":true}`)
	var plan controllers.BotRepoPlanEnvelope
	mustJSON(t, body, &plan)
	if status != http.StatusOK || svc.setup.Option != botsvc.OptionCreateGitHub || svc.setup.Owner != "me" || plan.Plan.Repository != "me/proto" {
		t.Fatalf("plan = %d %s (%+v)", status, body, svc.setup)
	}

	body, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/bots/repos/apply", `{"path":"/src/proto","option":"create_github","owner":"me"}`)
	var applied controllers.BotRepoSetupEnvelope
	mustJSON(t, body, &applied)
	if status != http.StatusOK || svc.called != "apply" || !applied.Result.Check.Ready {
		t.Fatalf("apply = %d %s", status, body)
	}

	svc.err = botsvc.ErrRepoOptionInvalid
	body, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/bots/repos/apply", `{"path":"/src/proto","option":"pick_other"}`)
	if status != http.StatusBadRequest || !strings.Contains(string(body), "BOT_REPO_OPTION_INVALID") {
		t.Fatalf("bad option = %d %s", status, body)
	}
}

func TestBotsAPI_AddingANotReadyFolderIsAConflictWithItsGaps(t *testing.T) {
	svc := newFakeBotService()
	svc.err = &botsvc.RepoNotReadyError{Path: "/src/proto", Gaps: []botsvc.RepoGapID{botsvc.GapNotGit}}
	srv := newBotTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots", `{"name":"B","repos":[{"path":"/src/proto"}]}`)
	if status != http.StatusConflict || !strings.Contains(string(body), "BOT_REPO_NOT_READY") || !strings.Contains(string(body), "not_git") {
		t.Fatalf("create = %d %s", status, body)
	}
}

func TestBotReposAPI_ApplyStreamSendsStepsThenResult(t *testing.T) {
	svc := &fakeBotFolders{
		plan:   botsvc.RepoPlan{Steps: []string{"git_init", "pushed"}},
		result: botsvc.RepoSetupResult{Repository: "me/proto", Check: botsvc.RepoCheck{Path: "/src/proto", Name: "proto", Ready: true}},
	}
	srv := newBotFolderTestServer(t, svc)
	resp, err := http.Post(srv.URL+"/api/v1/bots/repos/apply/stream", "application/json", strings.NewReader(`{"path":"/src/proto","option":"create_github","owner":"me"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("status %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	body, _ := io.ReadAll(resp.Body)
	var events []controllers.BotRepoSetupStreamEvent
	for _, frame := range strings.Split(strings.TrimSpace(string(body)), "\n\n") {
		var event controllers.BotRepoSetupStreamEvent
		mustJSON(t, []byte(strings.TrimPrefix(frame, "data: ")), &event)
		events = append(events, event)
	}
	if len(events) != 5 || events[0].Progress == nil || events[0].Progress.Step != "git_init" || events[0].Progress.State != "running" ||
		events[3].Progress == nil || events[3].Progress.State != "done" || events[4].Result == nil || events[4].Result.Repository != "me/proto" {
		t.Fatalf("events = %s", body)
	}

	svc.err = botsvc.ErrRemoteCreateFailed
	resp, err = http.Post(srv.URL+"/api/v1/bots/repos/apply/stream", "application/json", strings.NewReader(`{"path":"/src/proto","option":"create_github","owner":"me"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ = io.ReadAll(resp.Body)
	if !strings.Contains(string(body), "BOT_FOLDER_REMOTE_CREATE_FAILED") {
		t.Fatalf("error stream = %s", body)
	}
}

func TestBotReposAPI_SecretsAreAConflictWithTheFiles(t *testing.T) {
	svc := &fakeBotFolders{err: &botsvc.RepoSecretsError{Files: []string{"api/.env", "certs/server.pem"}}}
	srv := newBotFolderTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/repos/apply", `{"path":"/src/proto","option":"create_github","owner":"me"}`)
	if status != http.StatusConflict || !strings.Contains(string(body), "BOT_REPO_HAS_SECRETS") || !strings.Contains(string(body), "certs/server.pem") {
		t.Fatalf("apply = %d %s", status, body)
	}
	svc.err = nil
	_, _, _ = doRequest(t, srv, http.MethodPost, "/api/v1/bots/repos/apply", `{"path":"/src/proto","option":"create_github","owner":"me","pushSecrets":true}`)
	if !svc.setup.PushSecrets {
		t.Fatalf("pushSecrets did not reach the service: %+v", svc.setup)
	}
}
