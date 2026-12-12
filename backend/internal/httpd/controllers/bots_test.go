package controllers_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	botsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/bot"
)

type fakeBotService struct {
	bots    map[domain.BotID]domain.Bot
	repos   map[domain.BotID][]domain.BotRepo
	created botsvc.CreateInput
	updated botsvc.UpdateInput
	// objective and objectiveByAgent are the last SetObjective call.
	objective        string
	objectiveByAgent bool
	replaced         []botsvc.RepoInput
	deleted          []domain.BotID
	err              error
}

func newFakeBotService() *fakeBotService {
	at := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	bot := domain.Bot{
		ID: "bot-1", Name: "Ship", Color: "violet",
		Settings: domain.BotSettings{Version: 1, AskBeforeSessions: 4}, Runtime: domain.BotRuntimeLocal,
		HomeSessionID: "home-1", CreatedAt: at, UpdatedAt: at,
	}
	return &fakeBotService{
		bots: map[domain.BotID]domain.Bot{bot.ID: bot},
		repos: map[domain.BotID][]domain.BotRepo{bot.ID: {{
			ID: "repo-1", BotID: bot.ID, Name: "web", Path: "/src/web", OriginURL: "git@github.com:acme/web.git",
			DefaultBranch: "main", AddedAt: at,
		}}},
	}
}

func (f *fakeBotService) List(context.Context) ([]domain.Bot, error) {
	if f.err != nil {
		return nil, f.err
	}
	out := make([]domain.Bot, 0, len(f.bots))
	for _, bot := range f.bots {
		out = append(out, bot)
	}
	return out, nil
}

func (f *fakeBotService) Get(_ context.Context, id domain.BotID) (domain.Bot, error) {
	if f.err != nil {
		return domain.Bot{}, f.err
	}
	bot, ok := f.bots[id]
	if !ok {
		return domain.Bot{}, domain.ErrBotNotFound
	}
	return bot, nil
}

func (f *fakeBotService) Repos(_ context.Context, id domain.BotID) ([]domain.BotRepo, error) {
	return f.repos[id], nil
}

func (f *fakeBotService) Create(_ context.Context, in botsvc.CreateInput) (domain.Bot, error) {
	f.created = in
	if f.err != nil {
		return domain.Bot{}, f.err
	}
	return f.bots["bot-1"], nil
}

func (f *fakeBotService) Update(_ context.Context, id domain.BotID, in botsvc.UpdateInput) (domain.Bot, error) {
	f.updated = in
	if f.err != nil {
		return domain.Bot{}, f.err
	}
	bot := f.bots[id]
	if in.Name != nil {
		bot.Name = *in.Name
	}
	return bot, nil
}

func (f *fakeBotService) SetObjective(_ context.Context, id domain.BotID, objective string, byAgent bool) (domain.Bot, error) {
	f.objective, f.objectiveByAgent = objective, byAgent
	if f.err != nil {
		return domain.Bot{}, f.err
	}
	bot := f.bots[id]
	bot.Settings.Objective = objective
	return bot, nil
}

func (f *fakeBotService) ReplaceRepos(_ context.Context, id domain.BotID, in []botsvc.RepoInput) ([]domain.BotRepo, error) {
	f.replaced = in
	if f.err != nil {
		return nil, f.err
	}
	return []domain.BotRepo{{ID: "repo-2", BotID: id, Name: "api", Path: "/src/api"}}, nil
}

func (f *fakeBotService) Delete(_ context.Context, id domain.BotID) error {
	f.deleted = append(f.deleted, id)
	return f.err
}

func newBotTestServer(t *testing.T, svc controllers.BotService) *httptest.Server {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Bots: svc}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	return srv
}

func TestBotsAPI_ListReturnsBotsWithRepos(t *testing.T) {
	srv := newBotTestServer(t, newFakeBotService())
	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/bots", "")
	if status != http.StatusOK {
		t.Fatalf("GET /bots = %d; body=%s", status, body)
	}
	var got controllers.ListBotsResponse
	mustJSON(t, body, &got)
	if len(got.Bots) != 1 {
		t.Fatalf("bots = %+v, want one", got.Bots)
	}
	bot := got.Bots[0]
	if bot.ID != "bot-1" || bot.HomeSessionID != "home-1" || bot.Settings.AskBeforeSessions != 4 || bot.Runtime != "local" {
		t.Fatalf("bot = %+v", bot)
	}
	if len(bot.Repos) != 1 || bot.Repos[0].Name != "web" || bot.Repos[0].DefaultBranch != "main" {
		t.Fatalf("repos = %+v", bot.Repos)
	}
}

func TestBotsAPI_CreatePassesDefinitionAndRepos(t *testing.T) {
	svc := newFakeBotService()
	srv := newBotTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots",
		`{"name":"Ship","color":"violet",
		  "settings":{"orchestrator":{"agent":"claude-code"},"worker":{"agent":"codex"}},
		  "repos":[{"path":"/src/web"},{"name":"backend","path":"/src/api","setup":{"postCreate":["make deps"]}}]}`)
	if status != http.StatusCreated {
		t.Fatalf("POST /bots = %d; body=%s", status, body)
	}
	in := svc.created
	if in.Name != "Ship" || in.Color != "violet" {
		t.Fatalf("create input = %+v", in)
	}
	if in.Settings.Orchestrator.Harness != domain.HarnessClaudeCode || in.Settings.Worker.Harness != domain.HarnessCodex {
		t.Fatalf("settings = %+v", in.Settings)
	}
	if len(in.Repos) != 2 || in.Repos[0].Path != "/src/web" || in.Repos[1].Name != "backend" || len(in.Repos[1].Setup.PostCreate) != 1 {
		t.Fatalf("repos = %+v", in.Repos)
	}
	var got controllers.BotEnvelope
	mustJSON(t, body, &got)
	if got.Bot.ID != "bot-1" || len(got.Bot.Repos) != 1 {
		t.Fatalf("created = %+v", got.Bot)
	}
}

func TestBotsAPI_RolePassesThroughSettings(t *testing.T) {
	svc := newFakeBotService()
	bot := svc.bots["bot-1"]
	bot.Settings.Role = domain.BotRoleOrchestrator
	svc.bots["bot-1"] = bot
	srv := newBotTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots",
		`{"name":"Ship","settings":{"role":"orchestrator"}}`)
	if status != http.StatusCreated {
		t.Fatalf("POST /bots = %d; body=%s", status, body)
	}
	if svc.created.Settings.Role != domain.BotRoleOrchestrator {
		t.Fatalf("create settings = %+v", svc.created.Settings)
	}
	body, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/bots/bot-1", "")
	if status != http.StatusOK || !strings.Contains(string(body), `"role":"orchestrator"`) {
		t.Fatalf("GET bot = %d; body=%s", status, body)
	}
	// A custom role's text was removed with the role.
	body, status, _ = doRequest(t, srv, http.MethodPatch, "/api/v1/bots/bot-1", `{"settings":{"role":"custom","roleDetail":"Review every PR"}}`)
	if status != http.StatusBadRequest {
		t.Fatalf("PATCH with roleDetail = %d; body=%s", status, body)
	}
}

func TestBotsAPI_CreateRejectsUnknownFieldsAndBadJSON(t *testing.T) {
	srv := newBotTestServer(t, newFakeBotService())
	for _, raw := range []string{`{"name":"Ship","color":"violet","projectId":"p"}`, `{`} {
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots", raw)
		if status != http.StatusBadRequest {
			t.Fatalf("POST /bots %s = %d; body=%s", raw, status, body)
		}
	}
}

func TestBotsAPI_MapsBotErrors(t *testing.T) {
	cases := []struct {
		err    error
		status int
		code   string
	}{
		{domain.ErrBotNotFound, http.StatusNotFound, "BOT_NOT_FOUND"},
		{domain.ErrBotNameExists, http.StatusConflict, "BOT_NAME_EXISTS"},
		{fmt.Errorf("%w: %q", domain.ErrBotRepoNameExists, "web"), http.StatusConflict, "BOT_REPO_NAME_EXISTS"},
		{fmt.Errorf("%w: \"\"", domain.ErrInvalidBotColor), http.StatusBadRequest, "BOT_INVALID"},
		{fmt.Errorf("%w: /x: not a folder", domain.ErrInvalidBotRepo), http.StatusBadRequest, "BOT_INVALID"},
		{fmt.Errorf("%w: %w", botsvc.ErrHomeSession, apierr.Invalid("BOT_AGENT_REQUIRED", "choose an agent for this bot", nil)), http.StatusBadRequest, "BOT_AGENT_REQUIRED"},
		{fmt.Errorf("%w: boom", botsvc.ErrHomeSession), http.StatusInternalServerError, "BOT_HOME_SESSION_FAILED"},
		{fmt.Errorf("%w: %w", botsvc.ErrHomeSession, domain.ErrBotSessionNotOwned), http.StatusConflict, "BOT_SESSION_NOT_OWNED"},
		{domain.ErrBotRepoNotOwned, http.StatusConflict, "BOT_REPO_NOT_OWNED"},
	}
	for _, tc := range cases {
		svc := newFakeBotService()
		svc.err = tc.err
		srv := newBotTestServer(t, svc)
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots", `{"name":"Ship","color":"violet"}`)
		var env struct {
			Code string `json:"code"`
		}
		_ = json.Unmarshal(body, &env)
		if status != tc.status || env.Code != tc.code {
			t.Fatalf("error %v => %d %s, want %d %s", tc.err, status, body, tc.status, tc.code)
		}
	}
}

func TestBotsAPI_IncompleteCreateNamesTheBot(t *testing.T) {
	svc := newFakeBotService()
	svc.err = &botsvc.IncompleteBotError{
		BotID:   "bot-9",
		Cause:   apierr.Invalid("BOT_AGENT_REQUIRED", "choose an agent for this bot", nil),
		Cleanup: fmt.Errorf("kill home session: boom"),
	}
	srv := newBotTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots", `{"name":"Ship"}`)
	var env struct {
		Code    string         `json:"code"`
		Details map[string]any `json:"details"`
	}
	mustJSON(t, body, &env)
	if status != http.StatusInternalServerError || env.Code != "BOT_CREATE_INCOMPLETE" || env.Details["botId"] != "bot-9" || !strings.Contains(string(body), "bot bot-9 could not be removed") {
		t.Fatalf("incomplete create => %d %s, want 500 BOT_CREATE_INCOMPLETE naming bot-9", status, body)
	}
}

func TestBotsAPI_GetUpdateReplaceDelete(t *testing.T) {
	svc := newFakeBotService()
	srv := newBotTestServer(t, svc)

	if body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/bots/missing", ""); status != http.StatusNotFound {
		t.Fatalf("GET missing bot = %d; body=%s", status, body)
	}

	body, status, _ := doRequest(t, srv, http.MethodPatch, "/api/v1/bots/bot-1", `{"name":"Shipper","settings":{"askBeforeSessions":2}}`)
	if status != http.StatusOK {
		t.Fatalf("PATCH = %d; body=%s", status, body)
	}
	if svc.updated.Name == nil || *svc.updated.Name != "Shipper" || svc.updated.Color != nil || svc.updated.Settings == nil || svc.updated.Settings.AskBeforeSessions != 2 {
		t.Fatalf("update input = %+v", svc.updated)
	}

	body, status, _ = doRequest(t, srv, http.MethodPut, "/api/v1/bots/bot-1/repos", `{"repos":[{"name":"api","path":"/src/api"}]}`)
	if status != http.StatusOK {
		t.Fatalf("PUT repos = %d; body=%s", status, body)
	}
	var env controllers.BotEnvelope
	mustJSON(t, body, &env)
	if len(svc.replaced) != 1 || svc.replaced[0].Path != "/src/api" || len(env.Bot.Repos) != 1 || env.Bot.Repos[0].Name != "api" {
		t.Fatalf("replace: input %+v, response %+v", svc.replaced, env.Bot.Repos)
	}

	if body, status, _ = doRequest(t, srv, http.MethodDelete, "/api/v1/bots/bot-1", ""); status != http.StatusNoContent {
		t.Fatalf("DELETE = %d; body=%s", status, body)
	}
	if len(svc.deleted) != 1 || svc.deleted[0] != "bot-1" {
		t.Fatalf("deleted = %v", svc.deleted)
	}
}

func TestBotsAPI_HasNoInvokeRoute(t *testing.T) {
	srv := newBotTestServer(t, newFakeBotService())
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/bots/bot-1/messages", `{"message":"hi"}`)
	if status != http.StatusNotFound && status != http.StatusMethodNotAllowed {
		t.Fatalf("POST messages = %d; body=%s; invoking a bot is not exposed yet", status, body)
	}
}

// Bots have no objective or rules: the API refuses them as unknown fields on
// create and on update, before the service sees the request.
func TestBotsAPI_RejectsObjectiveAndRules(t *testing.T) {
	for _, tc := range []struct {
		name, method, path, body string
	}{
		{"create objective", http.MethodPost, "/api/v1/bots", `{"name":"Ship","objective":"Keep main green"}`},
		{"create rules", http.MethodPost, "/api/v1/bots", `{"name":"Ship","settings":{"rules":"be terse"}}`},
		{"update objective", http.MethodPatch, "/api/v1/bots/bot-1", `{"objective":"Keep main green"}`},
		{"update rules", http.MethodPatch, "/api/v1/bots/bot-1", `{"settings":{"rules":"be terse"}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := newFakeBotService()
			srv := newBotTestServer(t, svc)
			body, status, _ := doRequest(t, srv, tc.method, tc.path, tc.body)
			if status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_JSON") {
				t.Fatalf("%s %s = %d; body=%s, want 400 INVALID_JSON", tc.method, tc.path, status, body)
			}
			if svc.created.Name != "" || svc.updated.Name != nil || svc.updated.Settings != nil {
				t.Fatalf("service reached: created=%+v updated=%+v", svc.created, svc.updated)
			}
		})
	}
}

func TestBotsAPI_SetObjectiveTellsTheServiceWhoAsked(t *testing.T) {
	svc := newFakeBotService()
	srv := newBotTestServer(t, svc)
	put := func(session string) (int, []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/bots/bot-1/objective", strings.NewReader(`{"objective":"Keep CI green"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if session != "" {
			req.Header.Set("X-AO-Caller-Session", session)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, body
	}

	status, body := put("")
	if status != http.StatusOK || svc.objective != "Keep CI green" || svc.objectiveByAgent {
		t.Fatalf("user PUT = %d (%s); objective %q byAgent %v", status, body, svc.objective, svc.objectiveByAgent)
	}
	var got controllers.BotEnvelope
	mustJSON(t, body, &got)
	if got.Bot.Objective != "Keep CI green" {
		t.Fatalf("response objective = %q", got.Bot.Objective)
	}

	if status, body := put("home-1"); status != http.StatusOK || !svc.objectiveByAgent {
		t.Fatalf("session PUT = %d (%s); byAgent %v", status, body, svc.objectiveByAgent)
	}

	for _, body := range []string{`{}`, `{"objective":null}`} {
		svc.objective = "unchanged"
		got, status, _ := doRequest(t, srv, http.MethodPut, "/api/v1/bots/bot-1/objective", body)
		if status != http.StatusBadRequest || !strings.Contains(string(got), "BOT_OBJECTIVE_REQUIRED") || svc.objective != "unchanged" {
			t.Fatalf("PUT %s = %d (%s); service saw %q", body, status, got, svc.objective)
		}
	}

	svc.err = domain.ErrBotObjectiveLocked
	if status, body := put("home-1"); status != http.StatusForbidden || !strings.Contains(string(body), "BOT_OBJECTIVE_LOCKED") {
		t.Fatalf("locked PUT = %d (%s), want 403 BOT_OBJECTIVE_LOCKED", status, body)
	}
}

func TestBotsAPI_ResponseCarriesTheDefaultObjective(t *testing.T) {
	srv := newBotTestServer(t, newFakeBotService())
	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/bots/bot-1", "")
	if status != http.StatusOK {
		t.Fatalf("GET bot = %d; body=%s", status, body)
	}
	var got controllers.BotEnvelope
	mustJSON(t, body, &got)
	if got.Bot.Objective != domain.DefaultBotObjective || got.Bot.Settings.Objective != "" {
		t.Fatalf("objective = %q, settings.objective = %q", got.Bot.Objective, got.Bot.Settings.Objective)
	}
}
