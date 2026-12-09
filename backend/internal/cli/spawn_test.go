package cli

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
)

func authorizedAgentsJSON(agent string) string {
	return readinessAgentsJSON(agent, "installed", "authorized")
}

func readinessAgentsJSON(agent, installation, authentication string) string {
	return `{"agents":[{"id":` + jsonQuote(agent) + `,"label":` + jsonQuote(agent) +
		`,"installation":{"state":` + jsonQuote(installation) + `,"freshness":"fresh","reasonCode":"test","reason":"test"}` +
		`,"authentication":{"state":` + jsonQuote(authentication) + `,"freshness":"fresh","reasonCode":"test","reason":"test"}` +
		`,"effectiveReadiness":"unknown","usageCount":0}]}`
}

func TestSpawnHelpListsPrimeAgentHarness(t *testing.T) {
	out, errOut, err := executeCLI(t, Deps{}, "spawn", "--help")
	if err != nil {
		t.Fatalf("spawn --help: %v\nstderr: %s", err, errOut)
	}
	if !strings.Contains(out, "prime-agent") {
		t.Fatalf("spawn help does not list prime-agent:\n%s", out)
	}
}

func TestSpawnHelpListsFXHarness(t *testing.T) {
	out, _, err := executeCLI(t, Deps{}, "spawn", "--help")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, ", fx,") {
		t.Fatalf("spawn help does not list fx:\n%s", out)
	}
}

func TestSpawnHelpListsOpenCodeV2Harness(t *testing.T) {
	out, _, err := executeCLI(t, Deps{}, "spawn", "--help")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "opencode, opencode-v2") {
		t.Fatalf("spawn help does not list OpenCode 1 and 2 distinctly:\n%s", out)
	}
}

func TestSpawnHelpListsOpenInterpreterHarness(t *testing.T) {
	out, _, err := executeCLI(t, Deps{}, "spawn", "--help")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "stakpak, open-interpreter") {
		t.Fatalf("spawn help does not list open-interpreter:\n%s", out)
	}
}

func TestSpawnHelpListsEveryRegisteredHarness(t *testing.T) {
	out, _, err := executeCLI(t, Deps{}, "spawn", "--help")
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range registry.Harnessed() {
		if id := string(harness.Harness); !strings.Contains(out, id) {
			t.Errorf("spawn help does not list registered harness %q:\n%s", id, out)
		}
	}
}

// TestSpawnCommand_MissingProjectContext asserts `ao spawn` gives a project
// setup hint when neither --project, AO_PROJECT_ID, nor cwd can resolve one.
func TestSpawnCommand_MissingProjectContext(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects" {
			_, _ = io.WriteString(w, `{"projects":[]}`)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--agent", "codex", "--name", "worker")
	if err == nil {
		t.Fatal("expected an error when project context is missing")
	}
	if !strings.Contains(err.Error(), "ao project add --path <repo-path> --worker-agent <agent>") {
		t.Fatalf("error = %v, want project add hint", err)
	}
	if want := []string{"GET /api/v1/projects"}; !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

// TestProjectAddCommand_RequiresPath asserts `ao project add` rejects a missing
// --path before touching the network.
func TestProjectAddCommand_RequiresPath(t *testing.T) {
	var out, errb bytes.Buffer
	root := NewRootCommand(Deps{Out: &out, Err: &errb})
	root.SetArgs([]string{"project", "add"})
	err := root.Execute()
	if err == nil {
		t.Fatal("expected an error when --path is missing")
	}
	if !strings.Contains(err.Error(), "--path is required") {
		t.Fatalf("error = %v, want it to mention --path is required", err)
	}
}

func TestProjectAddResolvesRelativePathFromCallerDirectory(t *testing.T) {
	t.Chdir(t.TempDir())
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ path, want string }{
		{path: "sub", want: filepath.Join(wd, "sub")},
		{path: "../repo", want: filepath.Join(filepath.Dir(wd), "repo")},
		{path: "~/x", want: "~/x"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var body addProjectRequest
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewDecoder(r.Body).Decode(&body)
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"project":{"id":"demo","path":"/repo/demo","repo":"https://example.com/demo.git"}}`)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "project", "add", "--path", tc.path); err != nil {
				t.Fatal(err)
			}
			if body.Path != tc.want {
				t.Fatalf("posted path = %q, want %q", body.Path, tc.want)
			}
		})
	}
}

func TestProjectAddWithHostSendsPathUnchanged(t *testing.T) {
	var calls []hostCall
	remote := remoteDaemon(t, "tok", &calls)
	f := &linkFixture{}
	f.start(t)
	f.signIn(t, accountHost{HostID: "h_b", Label: "box", URL: remote.URL, Token: "tok"})
	clearCallerEnv(t)
	_, _ = f.exec(t, "project", "add", "--path", "sub", "--host", "box")
	var body addProjectRequest
	if len(calls) != 1 || json.Unmarshal([]byte(calls[0].body), &body) != nil || body.Path != "sub" {
		t.Fatalf("calls = %+v, want one POST with path %q", calls, "sub")
	}
}

// A repository with no remote and no resolvable default branch is still
// registered, with a warning naming the command that sets one. --default-branch
// sets it up front.
func TestProjectAddDefaultBranch(t *testing.T) {
	for _, tc := range []struct {
		name, flag, replyBranch, replyRepo string
		wantWarning                        bool
	}{
		{name: "unresolved without a remote warns", replyBranch: "auto", wantWarning: true},
		{name: "unresolved with a remote resolves at spawn", replyBranch: "auto", replyRepo: "https://example.com/demo.git"},
		{name: "flag is sent", flag: "trunk", replyBranch: "trunk"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var body addProjectRequest
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/api/v1/projects" {
					http.NotFound(w, r)
					return
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"project":{"id":"demo","path":"/repo/demo","repo":"`+tc.replyRepo+`","defaultBranch":"`+tc.replyBranch+`"}}`)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			args := []string{"project", "add", "--path", "/repo/demo"}
			if tc.flag != "" {
				args = append(args, "--default-branch", tc.flag)
			}
			out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
			if err != nil || !strings.Contains(out, "registered project demo") {
				t.Fatalf("project add: err=%v out=%q", err, out)
			}
			if got := strings.Contains(errOut, "ao project set-config demo --default-branch"); got != tc.wantWarning {
				t.Fatalf("stderr = %q, warning present = %t, want %t", errOut, got, tc.wantWarning)
			}
			if tc.flag != "" && (body.Config == nil || body.Config.DefaultBranch != tc.flag) {
				t.Fatalf("request config = %+v, want defaultBranch %q", body.Config, tc.flag)
			}
		})
	}
}

func TestSpawnClaimPRWiring(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-9/pr/claim":
			var req claimPRRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.PR != "https://github.com/aoagents/agent-orchestrator/pull/142" || req.AllowTakeover {
				t.Fatalf("claim request = %#v", req)
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-9","prs":[{"url":"https://github.com/aoagents/agent-orchestrator/pull/142","number":142,"state":"open","ci":"passing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--claim-pr", "142", "--no-takeover")
	if err != nil {
		t.Fatalf("spawn claim-pr failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(out, "claimed https://github.com/aoagents/agent-orchestrator/pull/142") {
		t.Fatalf("output missing claimed label: %s", out)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions", "POST /api/v1/sessions/demo-9/pr/claim"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

// TestSpawnReviewTurnsSwitchesOffBeforeClaim: a reviewer spawned with
// --review must have every switch off before the PR is claimed, so the
// claimed PR's CI failures and review comments never reach the agent and the
// native reviewer never starts on it. --review alone also implies --no-takeover.
func TestSpawnReviewTurnsSwitchesOffBeforeClaim(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"idle"}}`)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/sessions/demo-9/auto-inject-ci":
			var req sessionAutoInjectCIRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.AutoInjectCI {
				t.Errorf("auto-inject-ci request = %#v err=%v, want off", req, err)
			}
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/sessions/demo-9/auto-inject-review":
			var req sessionAutoInjectReviewRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.AutoInjectReview {
				t.Errorf("auto-inject-review request = %#v err=%v, want off", req, err)
			}
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-9/auto-review":
			var req sessionAutoReviewRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Enabled {
				t.Errorf("auto-review request = %#v err=%v, want off", req, err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-9/pr/claim":
			var req claimPRRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.AllowTakeover {
				t.Errorf("claim request = %#v err=%v, want allowTakeover false (--review implies --no-takeover)", req, err)
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-9","prs":[{"url":"https://github.com/aoagents/agent-orchestrator/pull/142","number":142,"state":"open","ci":"failing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "review-pr-142", "--claim-pr", "142", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	want := []string{
		"GET /api/v1/projects/demo",
		"POST /api/v1/agents/readiness/ensure",
		"POST /api/v1/sessions",
		"PATCH /api/v1/sessions/demo-9/auto-inject-ci",
		"PATCH /api/v1/sessions/demo-9/auto-inject-review",
		"PUT /api/v1/sessions/demo-9/auto-review",
		"POST /api/v1/sessions/demo-9/pr/claim",
	}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnReviewSelectsReviewerLaunchSettingsAndDefaultsToWorkerKind(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"harness":"codex"},"reviewers":[{"harness":"claude-code","agentConfig":{"model":"sonnet","effort":"high"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("claude-code"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Kind != "worker" {
		t.Fatalf("spawnReq.Kind = %q, want worker", spawnReq.Kind)
	}
	if spawnReq.Harness != "claude-code" {
		t.Fatalf("spawnReq.Harness = %q, want claude-code", spawnReq.Harness)
	}
	if spawnReq.Model != "sonnet" {
		t.Fatalf("spawnReq.Model = %q, want sonnet", spawnReq.Model)
	}
	if spawnReq.Effort != "high" {
		t.Fatalf("spawnReq.Effort = %q, want high", spawnReq.Effort)
	}
	if spawnReq.EffortOverride == nil || *spawnReq.EffortOverride != false {
		t.Fatalf("spawnReq.EffortOverride = %v, want false (inherited)", spawnReq.EffortOverride)
	}
}

func TestSpawnReviewPreservesExplicitWorkerKind(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"harness":"codex"},"reviewers":[{"harness":"claude-code","agentConfig":{"model":"sonnet","effort":"high"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("claude-code"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--kind", "worker", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Kind != "worker" {
		t.Fatalf("spawnReq.Kind = %q, want worker", spawnReq.Kind)
	}
	if spawnReq.Harness != "claude-code" {
		t.Fatalf("spawnReq.Harness = %q, want claude-code", spawnReq.Harness)
	}
	if spawnReq.Effort != "high" {
		t.Fatalf("spawnReq.Effort = %q, want high", spawnReq.Effort)
	}
	if spawnReq.EffortOverride == nil || *spawnReq.EffortOverride != false {
		t.Fatalf("spawnReq.EffortOverride = %v, want false (inherited)", spawnReq.EffortOverride)
	}
}

func TestSpawnReviewGrokTUIInheritsEffortWithoutExplicitOverride(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"harness":"grok"},"reviewers":[{"harness":"grok","agentConfig":{"model":"grok-4.7","effort":"high"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("grok"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--mode", "tui", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Kind != "worker" {
		t.Fatalf("spawnReq.Kind = %q, want worker", spawnReq.Kind)
	}
	if spawnReq.Harness != "grok" {
		t.Fatalf("spawnReq.Harness = %q, want grok", spawnReq.Harness)
	}
	if spawnReq.Mode != "tui" {
		t.Fatalf("spawnReq.Mode = %q, want tui", spawnReq.Mode)
	}
	if spawnReq.Effort != "high" {
		t.Fatalf("spawnReq.Effort = %q, want high", spawnReq.Effort)
	}
	if spawnReq.EffortOverride == nil || *spawnReq.EffortOverride != false {
		t.Fatalf("spawnReq.EffortOverride = %v, want false (inherited)", spawnReq.EffortOverride)
	}
}

func TestSpawnReviewOpencodeInheritsEffortWithoutExplicitOverride(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"harness":"opencode"},"reviewers":[{"harness":"opencode","agentConfig":{"model":"default","effort":"high"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("opencode"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Kind != "worker" {
		t.Fatalf("spawnReq.Kind = %q, want worker", spawnReq.Kind)
	}
	if spawnReq.Harness != "opencode" {
		t.Fatalf("spawnReq.Harness = %q, want opencode", spawnReq.Harness)
	}
	if spawnReq.Effort != "high" {
		t.Fatalf("spawnReq.Effort = %q, want high", spawnReq.Effort)
	}
	if spawnReq.EffortOverride == nil || *spawnReq.EffortOverride != false {
		t.Fatalf("spawnReq.EffortOverride = %v, want false (inherited)", spawnReq.EffortOverride)
	}
}

func TestSpawnReviewExplicitEffortSentToDaemon(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"harness":"opencode"},"reviewers":[{"harness":"opencode","agentConfig":{"model":"default"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("opencode"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review", "--effort", "high")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Effort != "high" {
		t.Fatalf("spawnReq.Effort = %q, want high", spawnReq.Effort)
	}
	if spawnReq.EffortOverride == nil || *spawnReq.EffortOverride != true {
		t.Fatalf("spawnReq.EffortOverride = %v, want true (explicit)", spawnReq.EffortOverride)
	}
}

func TestSpawnReviewDoesNotCopyModelWhenHarnessMismatches(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"harness":"codex"},"reviewers":[{"harness":"claude-code","agentConfig":{"model":"sonnet","effort":"high"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Kind != "worker" {
		t.Fatalf("spawnReq.Kind = %q, want worker", spawnReq.Kind)
	}
	if spawnReq.Harness != "codex" {
		t.Fatalf("spawnReq.Harness = %q, want codex", spawnReq.Harness)
	}
	if spawnReq.Model != "" {
		t.Fatalf("spawnReq.Model = %q, want empty (not copied from claude-code reviewer)", spawnReq.Model)
	}
	if spawnReq.Effort != "" {
		t.Fatalf("spawnReq.Effort = %q, want empty (not copied from claude-code reviewer)", spawnReq.Effort)
	}
}

// TestSpawnReviewExplicitModelWithoutEffort: a caller-picked model must not
// carry the reviewer's effort, which was tuned for the reviewer's own model.
// The effort is left empty and effortOverride is omitted so the daemon applies
// the selected model's default.
func TestSpawnReviewExplicitModelWithoutEffort(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"codex"},"reviewers":[{"harness":"claude-code","agentConfig":{"model":"sonnet","effort":"high"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("claude-code"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review", "--model", "haiku")
	if err != nil {
		t.Fatalf("spawn --review --model failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Model != "haiku" {
		t.Fatalf("spawnReq.Model = %q, want haiku", spawnReq.Model)
	}
	if spawnReq.Effort != "" {
		t.Fatalf("spawnReq.Effort = %q, want empty for a caller-picked model", spawnReq.Effort)
	}
	if spawnReq.EffortOverride != nil {
		t.Fatalf("spawnReq.EffortOverride = %v, want omitted", *spawnReq.EffortOverride)
	}
}

// TestSpawnReviewSendsReviewerPermissions: when a reviewer configures its own
// permission mode, review sessions rerouted to that agent use it instead of the
// worker role's permissions.
func TestSpawnReviewSendsReviewerPermissions(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"claude-code","agentConfig":{"permissions":"bypass-permissions"}},"reviewers":[{"harness":"cursor","agentConfig":{"permissions":"accept-edits"}}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("cursor"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Harness != "cursor" {
		t.Fatalf("spawnReq.Harness = %q, want cursor", spawnReq.Harness)
	}
	if spawnReq.ApprovalMode != "accept-edits" {
		t.Fatalf("spawnReq.ApprovalMode = %q, want reviewer's accept-edits", spawnReq.ApprovalMode)
	}
}

// TestSpawnReviewAvoidsWorkerBypassWhenRerouted: a review session launched on a
// different agent than the worker must not inherit the worker's
// bypass-permissions. It pins the non-escalating agent default instead.
func TestSpawnReviewAvoidsWorkerBypassWhenRerouted(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"claude-code","agentConfig":{"permissions":"bypass-permissions"}},"reviewers":[{"harness":"cursor"}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("cursor"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-10/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-10/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Harness != "cursor" {
		t.Fatalf("spawnReq.Harness = %q, want cursor", spawnReq.Harness)
	}
	if spawnReq.ApprovalMode != "default" {
		t.Fatalf("spawnReq.ApprovalMode = %q, want non-escalating default", spawnReq.ApprovalMode)
	}
}

// TestSpawnClaimPR_Draft covers #4171: `ao spawn --claim-pr` on a draft PR must
// keep the spawned session instead of rolling it back with PR_NOT_OPEN.
func TestSpawnClaimPR_Draft(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-9/pr/claim":
			var req claimPRRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.PR != "https://github.com/aoagents/agent-orchestrator/pull/4168" {
				t.Fatalf("claim request = %#v", req)
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-9","prs":[{"url":"https://github.com/aoagents/agent-orchestrator/pull/4168","number":4168,"state":"draft","ci":"pending","review":"none","mergeability":"unknown","reviewComments":false,"updatedAt":"2026-08-20T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--claim-pr", "4168")
	if err != nil {
		t.Fatalf("spawn claim-pr draft failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(out, "claimed https://github.com/aoagents/agent-orchestrator/pull/4168") {
		t.Fatalf("output missing claimed label: %s", out)
	}
	// No rollback: the draft claim succeeded.
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions", "POST /api/v1/sessions/demo-9/pr/claim"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnClaimPR_GitLab(t *testing.T) {
	cfg := setConfigEnv(t)
	var capturedReq claimPRRequest
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://gitlab.com/castai/ctxd","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-9/pr/claim":
			_ = json.NewDecoder(r.Body).Decode(&capturedReq)
			if capturedReq.PR != "https://gitlab.com/castai/ctxd/-/merge_requests/9" || capturedReq.AllowTakeover {
				t.Fatalf("claim request = %#v", capturedReq)
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-9","prs":[{"url":"https://gitlab.com/castai/ctxd/-/merge_requests/9","number":9,"state":"open","ci":"passing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--claim-pr", "https://gitlab.com/castai/ctxd/-/merge_requests/9", "--no-takeover")
	if err != nil {
		t.Fatalf("spawn claim-pr gitlab failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(out, "claimed https://gitlab.com/castai/ctxd/-/merge_requests/9") {
		t.Fatalf("output missing claimed label: %s", out)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions", "POST /api/v1/sessions/demo-9/pr/claim"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnClaimPRFailureRollsBackSession(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	sessions := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			sessions["demo-10"] = true
			_, _ = io.WriteString(w, `{"session":{"id":"demo-10","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/pr/claim":
			if !sessions["demo-10"] {
				t.Fatal("claim called before session existed")
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"not_found","code":"PR_NOT_FOUND","message":"PR not found"}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-10/rollback":
			delete(sessions, "demo-10")
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-10","deleted":true}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--claim-pr", "142")
	if err == nil {
		t.Fatal("expected spawn claim failure")
	}
	msg := err.Error()
	if !strings.Contains(msg, "failed to claim PR 142") || !strings.Contains(msg, "rolled back session demo-10") {
		t.Fatalf("error = %v", err)
	}
	if sessions["demo-10"] {
		t.Fatalf("spawned session still present after claim rollback: %#v", sessions)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions", "POST /api/v1/sessions/demo-10/pr/claim", "POST /api/v1/sessions/demo-10/rollback"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnNoTakeoverRequiresClaimPR(t *testing.T) {
	_, _, err := executeCLI(t, Deps{}, "spawn", "--project", "demo", "--name", "worker", "--no-takeover")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "--no-takeover requires --claim-pr") {
		t.Fatalf("err=%v exit=%d", err, ExitCode(err))
	}
}

func TestSpawnReviewRequiresClaimPR(t *testing.T) {
	_, _, err := executeCLI(t, Deps{}, "spawn", "--project", "demo", "--name", "worker", "--review")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "--review requires --claim-pr") {
		t.Fatalf("err=%v exit=%d", err, ExitCode(err))
	}
}

// TestSpawnCommand_RequiresName asserts `ao spawn` rejects a missing --name
// without contacting the daemon.
func TestSpawnCommand_RequiresName(t *testing.T) {
	_, _, err := executeCLI(t, Deps{}, "spawn", "--project", "demo", "--agent", "codex")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "--name is required") {
		t.Fatalf("err=%v exit=%d, want --name is required", err, ExitCode(err))
	}
}

// TestSpawnCommand_RejectsOverlongName asserts `ao spawn` rejects a --name
// longer than 100 characters without contacting the daemon.
func TestSpawnCommand_RejectsOverlongName(t *testing.T) {
	_, _, err := executeCLI(t, Deps{}, "spawn", "--project", "demo", "--name", strings.Repeat("x", 101))
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "100 characters or fewer") {
		t.Fatalf("err=%v exit=%d, want 100 characters or fewer", err, ExitCode(err))
	}
}

func TestSpawnConfirmationIncludesDisplayName(t *testing.T) {
	// Issue #2592: the confirmation line echoed only the session id, forcing a
	// follow-up lookup to map the id back to the --name just passed.
	tests := []struct {
		name        string
		sessionJSON string
		want        string
	}{
		{
			name:        "daemon echoes displayName",
			sessionJSON: `{"id":"demo-11","status":"idle","displayName":"worker"}`,
			want:        `spawned session demo-11 "worker" (idle)`,
		},
		{
			name:        "daemon omits displayName falls back to --name",
			sessionJSON: `{"id":"demo-11","status":"idle"}`,
			want:        `spawned session demo-11 "worker" (idle)`,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","config":{"worker":{"agent":"codex"}}}}`)
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
					_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
					_, _ = io.WriteString(w, `{"session":`+tt.sessionJSON+`,"promptBytes":0,"systemPromptBytes":0}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				"spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
			if err != nil {
				t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
			}
			if !strings.Contains(out, tt.want) {
				t.Fatalf("confirmation missing display name:\nwant %q\n got %q", tt.want, out)
			}
		})
	}
}

func TestSpawnResolvesProjectFromEnvAndDefaultAgent(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","config":{"worker":{"agent":"codex"}}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-11","status":"idle"},"promptBytes":0,"systemPromptBytes":123}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	t.Setenv("AO_PROJECT_ID", "demo")

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--prompt", "Fix failing tests in auth", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(out, "spawned session demo-11") {
		t.Fatalf("output missing spawn: %s", out)
	}
	if !strings.Contains(out, "[prompt 0 B, system 123 B]") {
		t.Fatalf("output missing system-only prompt metrics: %s", out)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" || req.DisplayName != "worker" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnResolvesProjectFromAOSessionID(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "idle", false)+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","config":{"worker":{"agent":"codex"}}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-15","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	t.Setenv("AO_SESSION_ID", "demo-1")

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--prompt", "Fix tests", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" || req.ParentSessionID != "demo-1" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/sessions/demo-1", "GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnAOSessionIDFailureRequiresProject(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/missing":
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"Session not found"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	t.Setenv("AO_SESSION_ID", "missing")

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--agent", "codex", "--name", "worker")
	if err == nil || !strings.Contains(err.Error(), `project could not be resolved from AO_SESSION_ID "missing"; pass --project`) {
		t.Fatalf("err=%v, want AO_SESSION_ID project error", err)
	}
	want := []string{"GET /api/v1/sessions/missing"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnResolvesProjectFromCWD(t *testing.T) {
	cfg := setConfigEnv(t)
	repo := filepath.Join(t.TempDir(), "repo")
	subdir := filepath.Join(repo, "pkg")
	if err := os.MkdirAll(subdir, 0o755); err != nil {
		t.Fatal(err)
	}
	oldwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(subdir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(oldwd) })

	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects":
			_, _ = io.WriteString(w, `{"projects":[{"id":"demo","name":"Demo"}]}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":`+jsonQuote(repo)+`,"config":{"worker":{"agent":"codex"}}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-12","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--prompt", "Fix tests", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" {
		t.Fatalf("spawn request = %#v", req)
	}
}

func TestSpawnStandaloneOmitsProject(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"standalone-1","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--standalone", "--agent", "codex", "--name", "Try AO", "--prompt", "Try AO")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(out, "spawned session standalone-1") {
		t.Fatalf("output missing standalone session: %s", out)
	}
	if req.ProjectID != "" || req.Harness != "codex" || req.Kind != "worker" || req.Branch != "" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestRequestedOutputArtifactSetsRequestedOutput(t *testing.T) {
	cfg := setConfigEnv(t)
	var req map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"standalone-1","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--standalone", "--agent", "codex", "--name", "Report", "--output", "artifact"); err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if req["requestedOutput"] != "artifact" {
		t.Fatalf("requestedOutput = %#v, want artifact; request=%#v", req["requestedOutput"], req)
	}
}

func TestSpawnOutputRejectsInvalidUse(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{name: "unknown value", args: []string{"--output", "slides"}, want: `--output must be "artifact"`},
		{name: "orchestrator", args: []string{"--output", "artifact", "--kind", "orchestrator"}, want: "--output is supported for worker sessions only"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			args := append([]string{"spawn", "--project", "demo", "--name", "worker"}, tc.args...)
			_, _, err := executeCLI(t, Deps{}, args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err=%v exit=%d, want %q", err, ExitCode(err), tc.want)
			}
		})
	}
}

// TestSpawnReviewAllowsArtifactOutput: a review-only worker may still ask the
// agent to write an artifact report instead of opening a PR.
func TestSpawnReviewAllowsArtifactOutput(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"codex"},"reviewers":[{"harness":"claude-code"}]}}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("claude-code"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(&spawnReq)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-99","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-99/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-99/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-99","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-99/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-99","prs":[{"url":"https://github.com/o/r/pull/123","number":123}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--name", "review-pr-123", "--claim-pr", "123", "--review", "--output", "artifact")
	if err != nil {
		t.Fatalf("spawn --review --output artifact failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Kind != "worker" {
		t.Fatalf("spawnReq.Kind = %q, want worker", spawnReq.Kind)
	}
	if spawnReq.RequestedOutput != "artifact" {
		t.Fatalf("spawnReq.RequestedOutput = %q, want artifact", spawnReq.RequestedOutput)
	}
}

func TestSpawnStandaloneRejectsProjectOnlyOptions(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
	}{
		{name: "project", args: []string{"--project", "demo"}},
		{name: "branch", args: []string{"--branch", "feature/x"}},
		{name: "base", args: []string{"--base", "feature/parent"}},
		{name: "issue", args: []string{"--issue", "42"}},
		{name: "claim pr", args: []string{"--claim-pr", "42"}},
		{name: "orchestrator", args: []string{"--kind", "orchestrator"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			args := []string{"spawn", "--standalone", "--agent", "codex", "--name", "Notes"}
			args = append(args, tc.args...)
			_, _, err := executeCLI(t, Deps{}, args...)
			if err == nil || ExitCode(err) != 2 {
				t.Fatalf("err=%v exit=%d, want usage error", err, ExitCode(err))
			}
		})
	}
}

func TestSpawnScratchRejectsGitOnlyFlags(t *testing.T) {
	for _, tc := range []struct {
		name    string
		args    []string
		wantErr string
	}{
		{name: "branch", args: []string{"spawn", "--project", "scratch", "--agent", "codex", "--name", "Scratch Task", "--branch", "feature/x"}, wantErr: "scratch projects do not support --branch"},
		{name: "base", args: []string{"spawn", "--project", "scratch", "--agent", "codex", "--name", "Scratch Task", "--base", "feature/parent"}, wantErr: "scratch projects do not support --base"},
		{name: "claim pr", args: []string{"spawn", "--project", "scratch", "--agent", "codex", "--name", "Scratch Task", "--claim-pr", "142"}, wantErr: "scratch projects do not support --claim-pr"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var requests []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				appendPrimaryRequest(&requests, r)
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/scratch":
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"scratch","name":"Scratch","kind":"scratch","path":"/ao/scratch","config":{"worker":{"agent":"codex"}}}}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err=%v exit=%d, want %q", err, ExitCode(err), tc.wantErr)
			}
			want := []string{"GET /api/v1/projects/scratch"}
			if !reflect.DeepEqual(requests, want) {
				t.Fatalf("requests=%#v want %#v", requests, want)
			}
		})
	}
}

func TestSpawnTargetedReadinessAllowsAuthorizedAgent(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("codex", "installed", "authorized"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-12","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if errOut != "" {
		t.Fatalf("stderr = %q, want no warning after fresh authorized probe", errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnUnauthorizedReadinessWarnsAndAllows(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("codex", "installed", "unauthorized"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-12","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(errOut, "may need auth according to daemon readiness") {
		t.Fatalf("stderr missing warning: %s", errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnUnknownAuthReadinessWarnsAndAllows(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("codex", "installed", "unknown"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-12","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(errOut, "auth status is unknown") {
		t.Fatalf("stderr missing warning: %s", errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnUnsupportedAgentReadinessBlocks(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"bad_request","message":"Unknown agent adapter: unknown","code":"UNKNOWN_AGENT_ID","requestId":"req-unknown"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "unknown", "--name", "worker")
	if err == nil || !strings.Contains(err.Error(), "agent \"unknown\" is not supported") {
		t.Fatalf("err=%v, want unsupported", err)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnNotInstalledAgentReadinessBlocks(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("codex", "not_installed", "unknown"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err == nil || !strings.Contains(err.Error(), "agent \"codex\" needs install") {
		t.Fatalf("err=%v, want needs install", err)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnInstalledWithUnknownAuthWarnsAndAllows(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("codex", "installed", "unknown"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-12","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(errOut, "auth status is unknown") {
		t.Fatalf("stderr missing warning: %s", errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnUnknownInstallationWarnsAndAllows(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("codex", "unknown", "unknown"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-12","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(errOut, "installation status is unknown") {
		t.Fatalf("stderr missing warning: %s", errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnReadinessServerErrorBlocks(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"message":"probe failed","code":"PROBE_FAILED","requestId":"req-1"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err == nil || !strings.Contains(err.Error(), "probe failed (PROBE_FAILED) [request req-1]") {
		t.Fatalf("err=%v, want probe server error", err)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnSkipAgentCheckBypassesOnlyPreflight(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-14","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "unsupported", "--skip-agent-check", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "unsupported" {
		t.Fatalf("spawn request = %#v", req)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnInvalidHarnessPreservesDaemonErrorEnvelope(t *testing.T) {
	cfg := setConfigEnv(t)
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(&requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"bad_request","message":"Unknown agent harness","code":"UNKNOWN_HARNESS","requestId":"req-harness"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "unknown", "--skip-agent-check", "--name", "worker")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "Unknown agent harness (UNKNOWN_HARNESS) [request req-harness]") {
		t.Fatalf("err=%v exit=%d, want preserved daemon error envelope", err, ExitCode(err))
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/sessions"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

func TestSpawnUnknownAuthEnsureWarnsAndAllows(t *testing.T) {
	cfg := setConfigEnv(t)
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, readinessAgentsJSON("codex", "installed", "unknown"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-13","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(errOut, "auth status is unknown") {
		t.Fatalf("stderr missing warning: %s", errOut)
	}
	if req.ProjectID != "demo" || req.Harness != "codex" {
		t.Fatalf("spawn request = %#v", req)
	}
}

// TestSpawnCommand_RejectsInvalidKind asserts `ao spawn` rejects a --kind value
// outside worker/orchestrator at the CLI boundary, without contacting the daemon.
func TestSpawnCommand_RejectsInvalidKind(t *testing.T) {
	// Pass a valid --name so this exercises the --kind boundary specifically:
	// spawn validates the required --name before --kind, so omitting it would
	// trip the "--name is required" error instead of the kind error.
	_, _, err := executeCLI(t, Deps{}, "spawn", "--project", "demo", "--name", "orch", "--kind", "orchestartor")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), `--kind must be "worker" or "orchestrator"`) {
		t.Fatalf("err=%v exit=%d, want --kind validation error", err, ExitCode(err))
	}
	_, _, err = executeCLI(t, Deps{}, "spawn", "--project", "demo", "--name", "rev", "--kind", "reviewer")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), `--kind must be "worker" or "orchestrator"`) {
		t.Fatalf("err=%v exit=%d, want --kind validation error for reviewer", err, ExitCode(err))
	}
}

// TestResolveSpawnHarness_ReviewerDefault asserts the reviewer role falls back
// to the project's reviewer agent, falling back to the worker agent if unconfigured.
func TestResolveSpawnHarness_ReviewerDefault(t *testing.T) {
	project := projectDetails{
		ID: "demo",
		Config: &projectConfig{
			Worker:    roleOverride{Agent: "codex"},
			Reviewers: []reviewerConfig{{Harness: "claude-code"}},
		},
	}
	if got := resolveSpawnHarness("", "reviewer", project); got != "claude-code" {
		t.Fatalf("reviewer default: got %q, want claude-code", got)
	}
	if got := resolveSpawnHarness("aider", "reviewer", project); got != "aider" {
		t.Fatalf("explicit reviewer agent: got %q, want aider", got)
	}
	// With no reviewers configured, falls back to worker.agent.
	noReviewer := projectDetails{
		ID: "demo",
		Config: &projectConfig{
			Worker: roleOverride{Agent: "codex"},
		},
	}
	if got := resolveSpawnHarness("", "reviewer", noReviewer); got != "codex" {
		t.Fatalf("reviewer fallback to worker: got %q, want codex", got)
	}
	// When worker agent is not an unattended-safe reviewer (e.g. aider), falls back to claude-code.
	unattendedUnsafeWorker := projectDetails{
		ID: "demo",
		Config: &projectConfig{
			Worker: roleOverride{Agent: "aider"},
		},
	}
	if got := resolveSpawnHarness("", "reviewer", unattendedUnsafeWorker); got != "claude-code" {
		t.Fatalf("reviewer fallback for unsafe worker: got %q, want claude-code", got)
	}
	// With no reviewers and no worker agent configured, mirror the daemon's
	// reviewer rule and use the unattended-safe fallback reviewer.
	noAgent := projectDetails{ID: "demo", Config: &projectConfig{}}
	if got := resolveSpawnHarness("", "reviewer", noAgent); got != "claude-code" {
		t.Fatalf("missing reviewer agent: got %q, want fallback claude-code", got)
	}
}

// TestResolveSpawnHarness_OrchestratorDefault asserts the orchestrator role falls
// back to the project's orchestrator agent (and worker to the worker agent), while
// an explicit --agent always wins.
func TestResolveSpawnHarness_OrchestratorDefault(t *testing.T) {
	project := projectDetails{
		ID: "demo",
		Config: &projectConfig{
			Worker:       roleOverride{Agent: "codex"},
			Orchestrator: roleOverride{Agent: "claude-code"},
		},
	}
	if got := resolveSpawnHarness("", "orchestrator", project); got != "claude-code" {
		t.Fatalf("orchestrator default: got %q, want claude-code", got)
	}
	if got := resolveSpawnHarness("", "worker", project); got != "codex" {
		t.Fatalf("worker default: got %q, want codex", got)
	}
	if got := resolveSpawnHarness("aider", "orchestrator", project); got != "aider" {
		t.Fatalf("explicit agent: got %q, want aider", got)
	}
	// Unset kind is the default `ao spawn` path and must resolve to worker.agent.
	if got := resolveSpawnHarness("", "", project); got != "codex" {
		t.Fatalf("unset kind: got %q, want codex", got)
	}
	// Orchestrator spawn with no orchestrator.agent configured leaves the
	// harness to the daemon, which fills the project's empty roles.
	noOrch := projectDetails{ID: "demo", Config: &projectConfig{Worker: roleOverride{Agent: "codex"}}}
	if got := resolveSpawnHarness("", "orchestrator", noOrch); got != "" {
		t.Fatalf("missing orchestrator agent: got %q, want daemon-resolved empty harness", got)
	}
}

// TestSpawnModelFlagWiring asserts `ao spawn --model` sends the model override
// to the daemon without touching project config.
func TestSpawnModelFlagWiring(t *testing.T) {
	cfg := setConfigEnv(t)
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-20","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--model", "gpt-5.6-sol")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if req.Model != "gpt-5.6-sol" {
		t.Fatalf("spawn request model = %q, want gpt-5.6-sol", req.Model)
	}
}

// TestSpawnEffortFlagWiring asserts `ao spawn --effort` sends the reasoning
// effort override to the daemon without touching project config.
func TestSpawnEffortFlagWiring(t *testing.T) {
	cfg := setConfigEnv(t)
	var req spawnRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"demo-21","status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--effort", " high ")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if req.Effort != "high" {
		t.Fatalf("spawn request effort = %q, want high", req.Effort)
	}
}

// TestSpawnPermissionFlagWiring asserts `ao spawn --permission` reaches the
// daemon as the spawn's own approval mode, and that leaving it out sends none,
// so the project's role setting (or the spawning orchestrator's) applies (#5954).
func TestSpawnPermissionFlagWiring(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{"flag set", []string{"--permission", " bypass-permissions "}, "bypass-permissions"},
		{"flag omitted", nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var req spawnRequest
			var raw map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
					_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
					body, _ := io.ReadAll(r.Body)
					if err := json.Unmarshal(body, &req); err != nil {
						t.Fatal(err)
					}
					_ = json.Unmarshal(body, &raw)
					_, _ = io.WriteString(w, `{"session":{"id":"demo-21","status":"idle"}}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			args := append([]string{"spawn", "--project", "demo", "--agent", "codex", "--name", "worker"}, tc.args...)
			_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
			if err != nil {
				t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
			}
			if req.ApprovalMode != tc.want {
				t.Fatalf("spawn request approvalMode = %q, want %q", req.ApprovalMode, tc.want)
			}
			if _, sent := raw["approvalMode"]; sent != (tc.want != "") {
				t.Fatalf("approvalMode sent = %v, want %v", sent, tc.want != "")
			}
		})
	}
}

// TestSpawnEffortSurfacesDaemonUnsupportedEffort asserts `ao spawn --effort`
// on a harness that cannot honor it fails with the daemon's UNSUPPORTED_EFFORT
// envelope instead of a CLI-side harness allowlist: the daemon owns which
// harnesses support effort, so the list cannot drift in the thin client.
func TestSpawnEffortSurfacesDaemonUnsupportedEffort(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("gemini"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid","code":"UNSUPPORTED_EFFORT","message":"effort is only supported for codex, claude-code, and command-code agents","requestId":"req-1"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "gemini", "--name", "Worker", "--effort", "high")
	if err == nil || ExitCode(err) != 1 {
		t.Fatalf("err=%v exit=%d, want daemon error exit 1", err, ExitCode(err))
	}
	if !strings.Contains(err.Error(), "UNSUPPORTED_EFFORT") || !strings.Contains(err.Error(), "effort is only supported") {
		t.Fatalf("err=%v, want daemon UNSUPPORTED_EFFORT envelope", err)
	}
}

// reviewSpawnServerOpts configures a reviewSpawnServer for a single test scenario.
type reviewSpawnServerOpts struct {
	// projectJSON is the full JSON for the project response body (required).
	projectJSON string
	// sessionID is the ID the server returns for spawned sessions (default: "demo-10").
	sessionID string
	// agentJSON is the readiness JSON (default: authorizedAgentsJSON("claude-code")).
	agentJSON string
	// captureSpawn receives the decoded spawnRequest (may be nil).
	captureSpawn *spawnRequest
}

// newReviewSpawnServer builds an httptest.Server that handles the standard
// review-spawn route sequence: GET project, POST readiness, POST sessions,
// PATCH auto-inject-*, PUT auto-review, POST pr/claim.  Routes outside this
// set answer 404.
//
// Tests that care about individual auto-inject bodies (e.g.
// TestSpawnReviewTurnsSwitchesOffBeforeClaim) must keep their own server
// because they assert on the request bodies of those routes. This helper is
// for tests that only care about the spawn request or the top-level outcome.
func newReviewSpawnServer(t *testing.T, opts reviewSpawnServerOpts) *httptest.Server {
	t.Helper()
	if opts.sessionID == "" {
		opts.sessionID = "demo-10"
	}
	if opts.agentJSON == "" {
		opts.agentJSON = authorizedAgentsJSON("claude-code")
	}
	sid := opts.sessionID
	projectPath := "/api/v1/projects/demo"
	sessionPath := "/api/v1/sessions/" + sid
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == projectPath:
			_, _ = io.WriteString(w, opts.projectJSON)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, opts.agentJSON)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			if opts.captureSpawn != nil {
				_ = json.NewDecoder(r.Body).Decode(opts.captureSpawn)
			}
			_, _ = io.WriteString(w, `{"session":{"id":"`+sid+`","status":"idle"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, sessionPath+"/auto-inject"):
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodPut && r.URL.Path == sessionPath+"/auto-review":
			_, _ = io.WriteString(w, `{"session":{"id":"`+sid+`","status":"idle"}}`)
		case r.Method == http.MethodPost && r.URL.Path == sessionPath+"/pr/claim":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"`+sid+`","prs":[{"url":"https://github.com/o/r/pull/42","number":42}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// spawnStartServer answers a project spawn as provisioning, then reports the
// given provision states one GET at a time.
func spawnStartServer(t *testing.T, states []string, requests *[]string, spawnBody *map[string]any) *httptest.Server {
	t.Helper()
	polls := 0
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appendPrimaryRequest(requests, r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
			_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			_ = json.NewDecoder(r.Body).Decode(spawnBody)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"spawning","provisionState":"provisioning"}}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-9":
			state := states[min(polls, len(states)-1)]
			polls++
			body := map[string]any{"id": "demo-9", "status": "working", "provisionState": state, "isTerminated": false}
			if state == "failed" {
				body["provisionError"] = "git worktree add failed"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"session": body})
		default:
			http.NotFound(w, r)
		}
	}))
}

// `ao spawn` takes the async start, so the session opens as starting with its
// prompt shown, and still answers only once the agent is running.
func TestSpawnWaitsForBackgroundStart(t *testing.T) {
	cfg := setConfigEnv(t)
	spawnStartPollInterval = time.Millisecond
	t.Cleanup(func() { spawnStartPollInterval = 500 * time.Millisecond })
	var requests []string
	var body map[string]any
	srv := spawnStartServer(t, []string{"provisioning", "ready"}, &requests, &body)
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--prompt", "fix it")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	if body["async"] != true {
		t.Fatalf("spawn body = %v, want async", body)
	}
	if !strings.Contains(out, "spawned session demo-9") || !strings.Contains(out, "(working)") {
		t.Fatalf("output = %q, want the started session's status", out)
	}
	want := []string{"GET /api/v1/projects/demo", "POST /api/v1/agents/readiness/ensure", "POST /api/v1/sessions", "GET /api/v1/sessions/demo-9", "GET /api/v1/sessions/demo-9"}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests=%#v want %#v", requests, want)
	}
}

// A start that fails in the background still fails the command, with the
// daemon's reason.
func TestSpawnReportsBackgroundStartFailure(t *testing.T) {
	cfg := setConfigEnv(t)
	spawnStartPollInterval = time.Millisecond
	t.Cleanup(func() { spawnStartPollInterval = 500 * time.Millisecond })
	var requests []string
	var body map[string]any
	srv := spawnStartServer(t, []string{"failed"}, &requests, &body)
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--prompt", "fix it")
	if err == nil || !strings.Contains(err.Error(), "session demo-9 failed to start: git worktree add failed") {
		t.Fatalf("err = %v, want the start failure reason", err)
	}
	if !strings.Contains(err.Error(), "ao session resume-agent demo-9") {
		t.Fatalf("err = %v, want the retry command", err)
	}
}

// TestSpawnReviewKindOrchestratorRejected: --review --kind orchestrator must be
// rejected before hitting the network because review sessions must be workers
// (the reviewer harness runs as a worker-kind session that claims the PR).
func TestSpawnReviewKindOrchestratorRejected(t *testing.T) {
	_, _, err := executeCLI(t, Deps{}, "spawn", "--project", "demo", "--name", "rev", "--claim-pr", "42", "--review", "--kind", "orchestrator")
	if err == nil || ExitCode(err) != 2 {
		t.Fatalf("err=%v exit=%d, want usage error exit 2", err, ExitCode(err))
	}
	if !strings.Contains(err.Error(), "--review sessions must be workers") {
		t.Fatalf("err=%v, want --review-must-be-workers message", err)
	}
}

// TestSpawnPermissionFlagOverridesReviewerConfig: an explicit --permission on a
// review spawn must win over the reviewer's configured permissions.
func TestSpawnPermissionFlagOverridesReviewerConfig(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := newReviewSpawnServer(t, reviewSpawnServerOpts{
		projectJSON:  `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"codex"},"reviewers":[{"harness":"claude-code","agentConfig":{"permissions":"accept-edits"}}]}}}`,
		agentJSON:    authorizedAgentsJSON("claude-code"),
		captureSpawn: &spawnReq,
	})
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review", "--permission", "auto")
	if err != nil {
		t.Fatalf("spawn --permission failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.ApprovalMode != "auto" {
		t.Fatalf("spawnReq.ApprovalMode = %q, want caller-explicit auto", spawnReq.ApprovalMode)
	}
}

// TestSpawnReviewNoReviewersConfigured: when no reviewers are set in the
// project config, --review must still succeed using the worker's resolved
// harness and send no ApprovalMode if the reviewer runs on the same agent.
func TestSpawnReviewNoReviewersConfigured(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := newReviewSpawnServer(t, reviewSpawnServerOpts{
		// Project with worker configured, no reviewers section.
		projectJSON:  `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"codex"}}}}`,
		agentJSON:    authorizedAgentsJSON("codex"),
		captureSpawn: &spawnReq,
	})
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review without reviewers config failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Kind != "worker" {
		t.Fatalf("spawnReq.Kind = %q, want worker", spawnReq.Kind)
	}
	// No reviewers configured: harness falls back to worker agent via reviewer rule.
	if spawnReq.Harness == "" {
		t.Fatalf("spawnReq.Harness is empty, expected fallback harness")
	}
	// Reviewer runs on worker's agent (same): no approval mode override expected.
	if spawnReq.ApprovalMode != "" {
		t.Fatalf("spawnReq.ApprovalMode = %q, want empty (same harness as worker)", spawnReq.ApprovalMode)
	}
}

// TestSpawnReviewModelEqualsReviewerModel: when --model equals the reviewer's
// configured model, effort should still be inherited (modelMatchesReviewer = true).
func TestSpawnReviewModelEqualsReviewerModel(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := newReviewSpawnServer(t, reviewSpawnServerOpts{
		projectJSON:  `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"codex"},"reviewers":[{"harness":"claude-code","agentConfig":{"model":"sonnet","effort":"high"}}]}}}`,
		agentJSON:    authorizedAgentsJSON("claude-code"),
		captureSpawn: &spawnReq,
	})
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review", "--model", "sonnet")
	if err != nil {
		t.Fatalf("spawn failed: %v stderr=%s", err, errOut)
	}
	// Model equals reviewer model: effort should be inherited.
	if spawnReq.Model != "sonnet" {
		t.Fatalf("spawnReq.Model = %q, want sonnet", spawnReq.Model)
	}
	if spawnReq.Effort != "high" {
		t.Fatalf("spawnReq.Effort = %q, want high (inherited, model matches reviewer)", spawnReq.Effort)
	}
	if spawnReq.EffortOverride == nil || *spawnReq.EffortOverride != false {
		t.Fatalf("spawnReq.EffortOverride = %v, want false (inherited effort)", spawnReq.EffortOverride)
	}
}

// TestSpawnReviewClaudeCodeInheritsEffortWithoutExplicitOverride covers the
// claude-code case for inherited effort (the existing tests cover grok TUI and opencode).
func TestSpawnReviewClaudeCodeInheritsEffortWithoutExplicitOverride(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := newReviewSpawnServer(t, reviewSpawnServerOpts{
		projectJSON:  `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"claude-code"},"reviewers":[{"harness":"claude-code","agentConfig":{"model":"opus","effort":"medium"}}]}}}`,
		agentJSON:    authorizedAgentsJSON("claude-code"),
		captureSpawn: &spawnReq,
	})
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Harness != "claude-code" {
		t.Fatalf("spawnReq.Harness = %q, want claude-code", spawnReq.Harness)
	}
	if spawnReq.Effort != "medium" {
		t.Fatalf("spawnReq.Effort = %q, want medium", spawnReq.Effort)
	}
	if spawnReq.EffortOverride == nil || *spawnReq.EffortOverride != false {
		t.Fatalf("spawnReq.EffortOverride = %v, want false (inherited)", spawnReq.EffortOverride)
	}
}

// TestSpawnReviewEmptyWorkerHarnessDefaultsPermission: when the project has no
// configured worker.agent but the reviewer harness runs as a named agent, the
// CLI cannot know if they match; it should fall back to the non-escalating default
// rather than send no approvalMode.
func TestSpawnReviewEmptyWorkerHarnessDefaultsPermission(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	srv := newReviewSpawnServer(t, reviewSpawnServerOpts{
		// No worker.agent set; reviewer specifies cursor with no permissions config.
		projectJSON:  `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"reviewers":[{"harness":"cursor"}]}}}`,
		agentJSON:    authorizedAgentsJSON("cursor"),
		captureSpawn: &spawnReq,
	})
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review failed: %v stderr=%s", err, errOut)
	}
	if spawnReq.Harness != "cursor" {
		t.Fatalf("spawnReq.Harness = %q, want cursor", spawnReq.Harness)
	}
	// Empty worker with explicit reviewer harness: reviewerRunsOnDifferentAgent
	// returns true (safe side), so approvalMode must be "default".
	if spawnReq.ApprovalMode != "default" {
		t.Fatalf("spawnReq.ApprovalMode = %q, want default (empty worker, named reviewer harness)", spawnReq.ApprovalMode)
	}
}

// TestSpawnReviewHarnessMismatchDoesNotApplyReviewerPermissions: when --agent
// overrides the reviewer's configured harness, the reviewer's permissions must
// NOT be applied (they're tuned for a different agent). The safety fallback
// (non-escalating default) should apply if the overridden harness differs from
// the worker.
func TestSpawnReviewHarnessMismatchDoesNotApplyReviewerPermissions(t *testing.T) {
	cfg := setConfigEnv(t)
	var spawnReq spawnRequest
	// Reviewer configured with cursor + accept-edits; caller forces codex.
	srv := newReviewSpawnServer(t, reviewSpawnServerOpts{
		projectJSON:  `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main","config":{"worker":{"agent":"claude-code","agentConfig":{"permissions":"bypass-permissions"}},"reviewers":[{"harness":"cursor","agentConfig":{"permissions":"accept-edits"}}]}}}`,
		agentJSON:    authorizedAgentsJSON("codex"),
		captureSpawn: &spawnReq,
	})
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--agent", "codex", "--name", "review-pr-42", "--claim-pr", "42", "--review")
	if err != nil {
		t.Fatalf("spawn --review --agent codex failed: %v stderr=%s", err, errOut)
	}
	// Harness mismatch: reviewer config's accept-edits must NOT be inherited.
	// Worker runs on claude-code, codex is different → safe fallback = "default".
	if spawnReq.ApprovalMode == "accept-edits" {
		t.Fatalf("spawnReq.ApprovalMode = %q, reviewer permissions must not apply when harness mismatches", spawnReq.ApprovalMode)
	}
	if spawnReq.ApprovalMode != "default" {
		t.Fatalf("spawnReq.ApprovalMode = %q, want default (safe fallback when rerouted to unrelated agent)", spawnReq.ApprovalMode)
	}
}
