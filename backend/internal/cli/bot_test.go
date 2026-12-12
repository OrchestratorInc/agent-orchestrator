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

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionenv"
)

const botListJSON = `{"bots":[{"id":"bot-1","name":"Ship","color":"violet",
  "settings":{"version":1,"orchestrator":{"agent":"claude-code"},"worker":{"agent":"codex"},"role":"orchestrator"},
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
		"bot", "create", "Ship", "--color", "violet",
		"--repo", "/src/web", "--repo", "rel/api", "--agent", "claude", "--worker-agent", "codex")
	if err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	absWeb, _ := filepath.Abs("/src/web")
	relAPI, _ := filepath.Abs("rel/api")
	if body.Name != "Ship" || body.Color != "violet" {
		t.Fatalf("body = %+v", body)
	}
	if len(body.Repos) != 2 || body.Repos[0].Path != absWeb || body.Repos[1].Path != relAPI {
		t.Fatalf("repos = %+v, want %s and %s", body.Repos, absWeb, relAPI)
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
		{"no role to pick", []string{"bot", "create", "Ship", "--agent", "codex", "--role", "quick"}, "unknown flag: --role"},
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
	for _, want := range []string{"bot-1", "home-1", "claude-code", "codex", "web", "/src/web", "main", "api"} {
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

// --repo was removed: a bot's worker always gets every repo. It is a usage
// error everywhere, before any request, and says what to do instead.
func TestSpawnRepoIsRemoved(t *testing.T) {
	t.Setenv("AO_PROJECT_ID", "")
	cases := []struct {
		name    string
		session string
		bot     string
		args    []string
	}{
		{"inside a bot's session", "home-1", "bot-1", []string{"--repo", "web"}},
		{"several repos", "home-1", "bot-1", []string{"--repo", "web", "--repo", "api"}},
		{"outside a session", "", "", []string{"--repo", "web"}},
		{"with project", "home-1", "bot-1", []string{"--repo", "web", "--project", "demo"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", tc.session)
			t.Setenv(sessionenv.EnvBotID, tc.bot)
			var requests []string
			botDaemon(t, &requests, nil)
			args := append([]string{"spawn", "--name", "w"}, tc.args...)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "--repo was removed") ||
				!strings.Contains(err.Error(), "every one of the bot's repos") {
				t.Fatalf("err = %v exit=%d, want the --repo removed usage error", err, ExitCode(err))
			}
			if len(requests) != 0 {
				t.Fatalf("requests = %v, want none", requests)
			}
		})
	}
}

func TestBotCreateObjectiveIsRemoved(t *testing.T) {
	var requests []string
	botDaemon(t, &requests, nil)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"bot", "create", "Ship", "--agent", "codex", "--objective", "Keep main green")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "unknown flag: --objective") {
		t.Fatalf("err = %v exit=%d, want unknown flag --objective", err, ExitCode(err))
	}
	if len(requests) != 0 {
		t.Fatalf("requests = %v, want none", requests)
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

func TestBotCreateSendsNoRole(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	var requests []string
	var raw map[string]map[string]any
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/bots" {
			return false
		}
		_ = json.NewDecoder(r.Body).Decode(&raw)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"bot":{"id":"bot-1","name":"Ship","color":"blue","repos":[]}}`)
		return true
	})
	if _, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"bot", "create", "Ship", "--agent", "codex"); err != nil {
		t.Fatalf("create: %v stderr=%s", err, stderr)
	}
	// Every bot is an orchestrator; the daemon fills the role in.
	if _, ok := raw["settings"]["role"]; ok {
		t.Fatalf("settings = %v, want no role sent", raw["settings"])
	}
}

func TestBotObjectiveShowsSetsAndResets(t *testing.T) {
	var requests []string
	var bodies []string
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPut || r.URL.Path != "/api/v1/bots/bot-1/objective" {
			return false
		}
		var req struct {
			Objective string `json:"objective"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		bodies = append(bodies, req.Objective)
		effective := req.Objective
		if effective == "" {
			effective = "The default"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"bot": map[string]any{"id": "bot-1", "name": "Ship", "objective": effective, "settings": map[string]any{"objective": req.Objective}}})
		return true
	})
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, _, err := executeCLI(t, deps, "bot", "objective", "Ship", "--set", "Keep main green")
	if err != nil || strings.TrimSpace(out) != "Keep main green" {
		t.Fatalf("set: out=%q err=%v", out, err)
	}
	out, _, err = executeCLI(t, deps, "bot", "objective", "bot-1", "--default", "--json")
	if err != nil || !strings.Contains(out, `"default": true`) || !strings.Contains(out, "The default") {
		t.Fatalf("reset: out=%q err=%v", out, err)
	}
	if want := []string{"Keep main green", ""}; !reflect.DeepEqual(bodies, want) {
		t.Fatalf("PUT bodies = %q, want %q", bodies, want)
	}

	requests = nil
	for _, args := range [][]string{
		{"bot", "objective", "Ship", "--set", "x", "--default"},
		{"bot", "objective", "Ship", "--set", "  "},
	} {
		if _, _, err := executeCLI(t, deps, args...); err == nil || ExitCode(err) != 2 {
			t.Fatalf("%v: err=%v exit=%d, want a usage error", args, err, ExitCode(err))
		}
	}
	if len(requests) != 0 {
		t.Fatalf("usage errors reached the daemon: %v", requests)
	}
}
