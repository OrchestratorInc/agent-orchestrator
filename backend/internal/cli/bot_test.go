package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const botListJSON = `{"bots":[{"id":"bot-1","name":"Ship","color":"violet","objective":"Keep main green",
  "settings":{"version":1,"orchestrator":{"agent":"claude-code"},"worker":{"agent":"codex"},"role":"custom","roleDetail":"Fix flaky tests"},
  "runtime":"local","homeSessionId":"home-1",
  "repos":[{"id":"r1","name":"web","path":"/src/web","defaultBranch":"main"},{"id":"r2","name":"api","path":"/src/api"}],
  "createdAt":"2026-12-01T10:00:00Z","updatedAt":"2026-12-01T10:00:00Z"}]}`

// botDaemon is a fake daemon that records primary requests and answers the
// bot routes. Extra handles anything else a test needs.
func botDaemon(t *testing.T, requests *[]string, extra func(w http.ResponseWriter, r *http.Request) bool) {
	t.Helper()
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(requests, r)
		w.Header().Set("Content-Type", "application/json")
		if extra != nil && extra(w, r) {
			return
		}
		switch {
		case r.URL.Path == "/internal/telemetry/cli-invoked":
			w.WriteHeader(http.StatusAccepted)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/bots":
			_, _ = io.WriteString(w, botListJSON)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/bots/bot-1":
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.String())
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
}

func TestBotCreatePostsDefinitionWithAbsoluteRepoPaths(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	var requests []string
	var body botCreateDTO
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/bots" {
			return false
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode: %v", err)
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"bot":{"id":"bot-1","name":"Ship","color":"violet","homeSessionId":"home-1","repos":[{"id":"r1","name":"web","path":"/src/web"}]}}`)
		return true
	})

	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"bot", "create", "Ship", "--color", "violet", "--objective", "Keep main green",
		"--repo", "/src/web", "--repo", "rel/api", "--agent", "claude", "--worker-agent", "codex")
	if err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	relAPI, _ := filepath.Abs("rel/api")
	if body.Name != "Ship" || body.Color != "violet" || body.Objective != "Keep main green" {
		t.Fatalf("body = %+v", body)
	}
	if len(body.Repos) != 2 || body.Repos[0].Path != "/src/web" || body.Repos[1].Path != relAPI {
		t.Fatalf("repos = %+v, want /src/web and %s", body.Repos, relAPI)
	}
	if body.Settings == nil || body.Settings.Orchestrator.Agent != "claude-code" || body.Settings.Worker.Agent != "codex" {
		t.Fatalf("settings = %+v", body.Settings)
	}
	if !strings.Contains(out, "created bot bot-1") || !strings.Contains(out, "home session home-1") || !strings.Contains(out, "repos: web") {
		t.Fatalf("output = %q", out)
	}
}

func TestBotCreateAgentServesHomeAndWorkers(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	var requests []string
	var body botCreateDTO
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/bots" {
			return false
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"bot":{"id":"bot-1","name":"Ship","color":"violet","repos":[]}}`)
		return true
	})
	if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "bot", "create", "Ship", "--agent", "codex"); err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	if body.Color != "" {
		t.Fatalf("color = %q, want none sent so the daemon picks the default", body.Color)
	}
	if body.Settings == nil || body.Settings.Orchestrator.Agent != "codex" || body.Settings.Worker.Agent != "codex" {
		t.Fatalf("settings = %+v, want codex for both roles", body.Settings)
	}
}

func TestBotCreateUsageErrors(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	cases := []struct {
		name string
		args []string
		want string
	}{
		{"no name", []string{"bot", "create", "--color", "violet", "--agent", "codex"}, "accepts 1 arg"},
		{"no agent", []string{"bot", "create", "Ship", "--color", "violet"}, "--agent or --worker-agent is required"},
		{"unknown agent", []string{"bot", "create", "Ship", "--color", "violet", "--agent", "nope"}, "unknown agent"},
		{"blank repo", []string{"bot", "create", "Ship", "--color", "violet", "--agent", "codex", "--repo", " "}, "--repo needs a path"},
		{"unknown role", []string{"bot", "create", "Ship", "--agent", "codex", "--role", "manager"}, "--role must be one of orchestrator, quick, custom"},
		{"specialist was removed", []string{"bot", "create", "Ship", "--agent", "codex", "--role", "specialist"}, "--role must be one of orchestrator, quick, custom"},
		{"detail on another role", []string{"bot", "create", "Ship", "--agent", "codex", "--role", "orchestrator", "--role-detail", "x"}, "--role-detail is only for --role custom"},
		{"custom without text", []string{"bot", "create", "Ship", "--agent", "codex", "--role", "custom"}, "--role custom needs --role-detail"},
		{"detail without role", []string{"bot", "create", "Ship", "--agent", "codex", "--role-detail", "x"}, "--role-detail needs --role"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var requests []string
			botDaemon(t, &requests, nil)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v exit=%d, want usage error containing %q", err, ExitCode(err), tc.want)
			}
			if len(requests) != 0 {
				t.Fatalf("requests = %v, want none", requests)
			}
		})
	}
}

func TestBotCreateKeepsDaemonErrorEnvelope(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	var requests []string
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/bots" {
			return false
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"error":"conflict","code":"BOT_NAME_EXISTS","message":"A bot with this name already exists","requestId":"request-1"}`)
		return true
	})
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "bot", "create", "Ship", "--color", "violet", "--agent", "codex")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "BOT_NAME_EXISTS") || !strings.Contains(err.Error(), "request-1") {
		t.Fatalf("err=%v exit=%d", err, ExitCode(err))
	}
}

func TestBotListPrintsTableAndJSON(t *testing.T) {
	var requests []string
	botDaemon(t, &requests, nil)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "bot", "ls")
	if err != nil {
		t.Fatalf("ls: %v", err)
	}
	if !strings.Contains(out, "HOME SESSION") || !strings.Contains(out, "bot-1") || !strings.Contains(out, "web,api") || !strings.Contains(out, "home-1") {
		t.Fatalf("table = %q", out)
	}
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "bot", "ls", "--json")
	if err != nil {
		t.Fatalf("ls --json: %v", err)
	}
	var got botListDTO
	if err := json.Unmarshal([]byte(out), &got); err != nil || len(got.Bots) != 1 || got.Bots[0].Settings.Worker.Agent != "codex" {
		t.Fatalf("json = %s (%v)", out, err)
	}
}

func TestBotShowFindsBotByName(t *testing.T) {
	var requests []string
	botDaemon(t, &requests, nil)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "bot", "show", "Ship")
	if err != nil {
		t.Fatalf("show: %v", err)
	}
	for _, want := range []string{"bot-1", "Keep main green", "home-1", "claude-code", "codex", "web", "/src/web", "main", "api", "custom", "Fix flaky tests"} {
		if !strings.Contains(out, want) {
			t.Fatalf("show output lacks %q: %s", want, out)
		}
	}
	_, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "bot", "show", "Nope")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), `no bot with id or name "Nope"`) {
		t.Fatalf("unknown bot: err=%v exit=%d", err, ExitCode(err))
	}
}

func TestBotDeleteConfirmsUnlessYes(t *testing.T) {
	var requests []string
	botDaemon(t, &requests, nil)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, In: strings.NewReader("no\n")}, "bot", "delete", "Ship")
	if err != nil || !strings.Contains(out, "aborted") {
		t.Fatalf("declined delete: out=%q err=%v", out, err)
	}
	if want := []string{"GET /api/v1/bots"}; !reflect.DeepEqual(requests, want) {
		t.Fatalf("declined requests = %v, want %v", requests, want)
	}

	requests = nil
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, In: strings.NewReader("yes\n")}, "bot", "delete", "bot-1")
	if err != nil || !strings.Contains(out, "deleted bot bot-1") || !strings.Contains(out, "stopping in the background") || !strings.Contains(out, "uncommitted changes, if any, are kept") {
		t.Fatalf("confirmed delete: out=%q err=%v", out, err)
	}

	requests = nil
	if _, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "bot", "delete", "Ship", "--yes"); err != nil {
		t.Fatalf("delete --yes: %v", err)
	}
	if want := []string{"GET /api/v1/bots", "DELETE /api/v1/bots/bot-1"}; !reflect.DeepEqual(requests, want) {
		t.Fatalf("delete --yes requests = %v, want %v", requests, want)
	}
}

func TestSpawnRepoStartsBotWorkerWithoutProject(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "home-1")
	t.Setenv("AO_PROJECT_ID", "")
	var requests []string
	var req spawnRequest
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/sessions" {
			return false
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode: %v", err)
		}
		_, _ = io.WriteString(w, `{"session":{"id":"w-1","status":"working","displayName":"Fix login"}}`)
		return true
	})

	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--repo", "web", "--repo", " api ", "--name", "Fix login", "--prompt", "Fix the login bug")
	if err != nil {
		t.Fatalf("spawn --repo: %v stderr=%s", err, stderr)
	}
	if want := []string{"POST /api/v1/sessions"}; !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests = %v, want %v", requests, want)
	}
	if req.ParentSessionID != "home-1" || !reflect.DeepEqual(req.Repos, []string{"web", "api"}) || req.Kind != "worker" ||
		req.ProjectID != "" || req.Harness != "" || req.Async || req.Prompt != "Fix the login bug" {
		t.Fatalf("spawn request = %#v", req)
	}
	if !strings.Contains(out, "spawned session w-1") {
		t.Fatalf("output = %q", out)
	}
}

func TestSpawnRepoUsageErrors(t *testing.T) {
	t.Setenv("AO_PROJECT_ID", "")
	cases := []struct {
		name    string
		session string
		args    []string
		want    string
	}{
		{"outside a session", "", []string{"--repo", "web"}, "--repo works only inside a bot's session"},
		{"blank repo", "home-1", []string{"--repo", " "}, "--repo needs a repo name"},
		{"with project", "home-1", []string{"--repo", "web", "--project", "demo"}, "--repo cannot be used with --project or --standalone"},
		{"with standalone", "home-1", []string{"--repo", "web", "--standalone", "--agent", "codex"}, "--repo cannot be used with --project or --standalone"},
		{"orchestrator", "home-1", []string{"--repo", "web", "--kind", "orchestrator"}, "--repo starts worker sessions only"},
		{"with branch", "home-1", []string{"--repo", "web", "--branch", "feat/x"}, "--repo does not support --branch, --issue or --claim-pr"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", tc.session)
			var requests []string
			botDaemon(t, &requests, nil)
			args := append([]string{"spawn", "--name", "w"}, tc.args...)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v exit=%d, want usage error containing %q", err, ExitCode(err), tc.want)
			}
			if len(requests) != 0 {
				t.Fatalf("requests = %v, want none", requests)
			}
		})
	}
}

func TestSessionListMineListsSessionsTheBotSessionStarted(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "home-1")
	var requests []string
	var queries []string
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/home-1":
			_, _ = io.WriteString(w, `{"session":{"id":"home-1","kind":"bot","botId":"bot-1","status":"idle","activity":{"state":"idle"},"prs":[]}}`)
			return true
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions":
			queries = append(queries, r.URL.RawQuery)
			if r.URL.Query().Get("active") == "false" {
				_, _ = io.WriteString(w, `{"sessions":[]}`)
				return true
			}
			_, _ = io.WriteString(w, `{"sessions":[{"id":"w-1","kind":"worker","botId":"bot-1","parentSessionId":"home-1","displayName":"Fix login","status":"working","activity":{"state":"active"},"prs":[]}]}`)
			return true
		}
		return false
	})

	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--mine")
	if err != nil {
		t.Fatalf("session ls --mine: %v stderr=%s", err, stderr)
	}
	if !strings.Contains(out, "w-1") {
		t.Fatalf("output = %q", out)
	}
	if len(queries) != 2 || queries[0] != "active=true&parentSessionId=home-1" || queries[1] != "active=false&parentSessionId=home-1" {
		t.Fatalf("queries = %v, want both lists scoped to parentSessionId=home-1", queries)
	}
}

func TestSessionListMineNeedsABotSession(t *testing.T) {
	cases := []struct {
		name    string
		session string
		args    []string
		want    string
	}{
		{"outside a session", "", []string{"session", "ls", "--mine"}, "--mine works only inside a bot's session (AO_SESSION_ID is not set)"},
		{"with project", "home-1", []string{"session", "ls", "--mine", "--project", "demo"}, "--mine cannot be used with --project"},
		{"project session", "demo-1", []string{"session", "ls", "--mine"}, "--mine works only inside a bot's session"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", tc.session)
			var requests []string
			botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1" {
					_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "orchestrator", "idle", false)+`}`)
					return true
				}
				return false
			})
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v exit=%d, want usage error containing %q", err, ExitCode(err), tc.want)
			}
			for _, req := range requests {
				if strings.HasPrefix(req, "GET /api/v1/sessions?") {
					t.Fatalf("listed sessions despite the usage error: %v", requests)
				}
			}
		})
	}
}

func TestBotCreateSendsRole(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	var requests []string
	var body botCreateDTO
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/bots" {
			return false
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"bot":{"id":"bot-1","name":"Ship","color":"blue","repos":[]}}`)
		return true
	})
	if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"bot", "create", "Ship", "--agent", "codex", "--role", " Custom ", "--role-detail", " Fix flaky tests "); err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	if body.Settings == nil || body.Settings.Role != "custom" || body.Settings.RoleDetail != "Fix flaky tests" {
		t.Fatalf("settings = %+v, want custom / Fix flaky tests", body.Settings)
	}
}
