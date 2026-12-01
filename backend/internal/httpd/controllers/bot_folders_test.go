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

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	botsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/bot"
)

type fakeBotFolders struct {
	facts   botsvc.FolderFacts
	err     error
	inspect string
	init    botsvc.InitFolderInput
	remote  botsvc.RemoteInput
	called  string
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
