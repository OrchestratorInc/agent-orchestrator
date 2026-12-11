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
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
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

// poolDaemon fakes one machine of a project's worker host pool: it has
// project demo and liveWorkers running workers, and records spawns.
type poolDaemon struct {
	hostID      string
	config      string
	liveWorkers int
	// bots is how many bot home sessions run there; they are not workers.
	bots int
	// full answers spawns as a daemon whose last slot another spawn took.
	full     bool
	spawned  []map[string]any
	requests []string
}

func (d *poolDaemon) serve(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		d.requests = append(d.requests, r.Method+" "+r.URL.Path)
		switch r.Method + " " + r.URL.Path {
		case "GET /api/v1/identity":
			_, _ = io.WriteString(w, `{"hostId":`+jsonQuote(d.hostID)+`,"apiVersion":1}`)
		case "GET /api/v1/mobile/status":
			_, _ = io.WriteString(w, `{"hostId":`+jsonQuote(d.hostID)+`,"accountLinked":true}`)
		case "GET /api/v1/projects/demo":
			cfg := d.config
			if cfg == "" {
				cfg = `{}`
			}
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","kind":"git","path":"/repo","config":`+cfg+`}}`)
		case "GET /api/v1/sessions":
			sessions := make([]string, 0, d.liveWorkers)
			for i := range d.liveWorkers {
				sessions = append(sessions, `{"id":"w-`+strings.Repeat("x", i+1)+`","projectId":"other","kind":"worker","isTerminated":false,"status":"working"}`)
			}
			for i := range d.bots {
				sessions = append(sessions, `{"id":"bot-`+strings.Repeat("x", i+1)+`","kind":"bot","isTerminated":false,"status":"working"}`)
			}
			_, _ = io.WriteString(w, `{"sessions":[`+strings.Join(sessions, ",")+`]}`)
		case "POST /api/v1/sessions":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			// Like a daemon, refuse at the cap the spawn sends.
			if limit, _ := body["maxLiveWorkers"].(float64); d.full || (limit > 0 && d.liveWorkers >= int(limit)) {
				w.WriteHeader(http.StatusConflict)
				_, _ = io.WriteString(w, `{"code":"WORKER_HOST_FULL","message":"this machine already runs 2 of its 2 workers"}`)
				return
			}
			d.spawned = append(d.spawned, body)
			_, _ = io.WriteString(w, `{"session":{"id":"demo-7","status":"working","displayName":"fix it"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// startPool runs this machine's daemon and one account machine named box,
// and signs the CLI in with box on the account.
func startPool(t *testing.T, local, box *poolDaemon) {
	t.Helper()
	cfg := setConfigEnv(t)
	writeRunFileFor(t, cfg, local.serve(t))
	remote := box.serve(t)
	if err := writeCLILogin(&cliLogin{CloudURL: "http://127.0.0.1:1", ClientID: defaultWorkOSClientID, RefreshToken: "refresh-1", UserID: "user_1",
		Hosts: []accountHost{{HostID: box.hostID, Label: "box", URL: remote.URL, Token: "tok-b"}}}); err != nil {
		t.Fatal(err)
	}
	t.Setenv(caller.ShellTerminalEnv, "")
	t.Setenv("AO_SESSION_ID", "demo-orch")
}

const twoMachinePool = `{"worker":{"agent":"codex"},"workerHosts":[{"host":"local","maxWorkers":2},{"host":"box"}]}`

func TestSpawnPlacesTheWorkerOnTheLeastBusyPoolMachine(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: twoMachinePool, liveWorkers: 1}
	box := &poolDaemon{hostID: "h_b"}
	startPool(t, local, box)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix the bug.", "--skip-agent-check", "--json")
	if err != nil {
		t.Fatalf("spawn: %v\nstderr=%s", err, errOut)
	}
	var res spawnResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode %q: %v", out, err)
	}
	if res.Host != "box" || res.Session.ID != "demo-7" {
		t.Fatalf("result = %+v, want demo-7 on box", res)
	}
	if len(local.spawned) != 0 || len(box.spawned) != 1 {
		t.Fatalf("spawns: local %d, box %d; want only box", len(local.spawned), len(box.spawned))
	}
	got := box.spawned[0]
	if got["parentSessionId"] != nil || got["harness"] != "codex" || got["projectId"] != "demo" {
		t.Fatalf("box spawn body = %v, want no parent, this project's worker agent and its project", got)
	}
	prompt, _ := got["prompt"].(string)
	if !strings.HasPrefix(prompt, "Fix the bug.") || !strings.Contains(prompt, "ao send --host h_a --session demo-orch") {
		t.Fatalf("box prompt = %q, want the task and the way back to demo-orch on h_a", prompt)
	}
}

func TestSpawnKeepsTheWorkerHereWhenThisMachineIsLeastBusy(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: twoMachinePool}
	box := &poolDaemon{hostID: "h_b", liveWorkers: 3}
	startPool(t, local, box)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix the bug.", "--skip-agent-check")
	if err != nil {
		t.Fatalf("spawn: %v\nstderr=%s", err, errOut)
	}
	wantOutput(t, out, "spawned session demo-7", "on this machine")
	if len(local.spawned) != 1 || len(box.spawned) != 0 {
		t.Fatalf("spawns: local %d, box %d; want only local", len(local.spawned), len(box.spawned))
	}
	if got := local.spawned[0]; got["parentSessionId"] != "demo-orch" || got["prompt"] != "Fix the bug." || got["maxLiveWorkers"] != float64(2) {
		t.Fatalf("local spawn body = %v, want the parent, the prompt unchanged and local's cap of 2", got)
	}
}

func TestSpawnRefusesWhenEveryPoolMachineIsFullOrAway(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"local","maxWorkers":1},{"host":"box","project":"missing"}]}`, liveWorkers: 1}
	box := &poolDaemon{hostID: "h_b"}
	startPool(t, local, box)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix the bug.", "--skip-agent-check")
	if err == nil || !strings.Contains(err.Error(), "local: full (1 of 1 workers)") || !strings.Contains(err.Error(), "box: has no project missing") {
		t.Fatalf("err = %v, want both machines' reasons", err)
	}
	if len(local.spawned)+len(box.spawned) != 0 {
		t.Fatal("a spawn ran although no machine could take it")
	}
}

func TestSpawnWithAnAgentTokenStaysOnThisMachine(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"box"}]}`}
	box := &poolDaemon{hostID: "h_b"}
	startPool(t, local, box)
	t.Setenv(agentTokenEnv, "aoa_test")

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix the bug.", "--skip-agent-check")
	if code := ExitCode(err); code != exitRefused {
		t.Fatalf("exit = %d (%v), want %d", code, err, exitRefused)
	}
	if len(box.requests) != 0 {
		t.Fatalf("box was called with an agent token set: %v", box.requests)
	}
}

func TestSpawnWithAnAgentTokenRefusesAnotherMachineBeforeReadingTheAccount(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"h_c"}]}`}
	startPool(t, local, &poolDaemon{hostID: "h_b"})
	carol := addCarolAfterSignIn(t, 1)
	t.Setenv(agentTokenEnv, "aoa_test")

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check", "--host", "carol")
	if code := ExitCode(err); code != exitRefused || len(carol.requests) != 0 {
		t.Fatalf("exit = %d (%v), carol calls %v; want %d before any account read", code, err, carol.requests, exitRefused)
	}
}

func TestSessionListShowsThePoolMachinesSessions(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: twoMachinePool}
	box := &poolDaemon{hostID: "h_b", liveWorkers: 1}
	startPool(t, local, box)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--project", "demo", "--json")
	if err != nil {
		t.Fatalf("session ls: %v\nstderr=%s", err, errOut)
	}
	var res sessionListOutput
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("decode %q: %v", out, err)
	}
	if len(res.Hosts) != 1 || res.Hosts[0].Host != "box" || len(res.Hosts[0].Data) != 1 || res.Hosts[0].Error != "" {
		t.Fatalf("hosts = %+v, want box with its one worker", res.Hosts)
	}
}

func TestWorkerHostFlagsKeepEachMachinesProject(t *testing.T) {
	hosts, err := parseWorkerHostFlags([]string{"local:4", "box"})
	if err != nil {
		t.Fatal(err)
	}
	merged := mergeWorkerHostProjects(hosts, []workerHostConfig{{Host: "Box", Project: "demo-box"}})
	want := []workerHostConfig{{Host: "local", MaxWorkers: 4}, {Host: "box", Project: "demo-box"}}
	if !reflect.DeepEqual(merged, want) {
		t.Fatalf("pool = %+v, want %+v", merged, want)
	}
	if cleared, err := parseWorkerHostFlags([]string{""}); err != nil || cleared != nil {
		t.Fatalf("empty value = %v, %v; want the pool cleared", cleared, err)
	}
	if _, err := parseWorkerHostFlags([]string{"box:many"}); err == nil {
		t.Fatal("a non-numeric cap was accepted")
	}
}

func TestSpawnOnAnotherMachineKeepsThisProjectsWorkerPermission(t *testing.T) {
	pool := `{"agentConfig":{"permissions":"accept-edits"},"workerHosts":[{"host":"box"}]}`
	for name, tc := range map[string]struct {
		flag    []string
		want    string
		refused bool
	}{
		"no flag takes the project's":    {want: "accept-edits"},
		"a stricter one is kept":         {flag: []string{"--permission", "default"}, want: "default"},
		"a looser one is refused":        {flag: []string{"--permission", "bypass-permissions"}, refused: true},
		"a padded looser one is refused": {flag: []string{"--permission", " bypass-permissions "}, refused: true},
	} {
		t.Run(name, func(t *testing.T) {
			box := &poolDaemon{hostID: "h_b"}
			startPool(t, &poolDaemon{hostID: "h_a", config: pool}, box)
			args := append([]string{"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check"}, tc.flag...)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
			if tc.refused {
				if ExitCode(err) != 2 || len(box.spawned) != 0 {
					t.Fatalf("err = %v, spawns on box = %d; want a usage error and none", err, len(box.spawned))
				}
				return
			}
			if err != nil || len(box.spawned) != 1 || box.spawned[0]["approvalMode"] != tc.want {
				t.Fatalf("err = %v, spawns = %v; want one with approvalMode %s", err, box.spawned, tc.want)
			}
		})
	}
}

func TestSpawnHostFlagPicksTheMachine(t *testing.T) {
	for name, tc := range map[string]struct {
		host         string
		local, onBox int
	}{
		"another machine": {host: "box", onBox: 1},
		"this machine":    {host: "local", local: 1},
		"the pool":        {host: "auto", onBox: 1},
	} {
		t.Run(name, func(t *testing.T) {
			local := &poolDaemon{hostID: "h_a", config: twoMachinePool, liveWorkers: 1}
			box := &poolDaemon{hostID: "h_b"}
			startPool(t, local, box)
			_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check", "--host", tc.host)
			if err != nil {
				t.Fatalf("spawn --host %s: %v\nstderr=%s", tc.host, err, errOut)
			}
			if len(local.spawned) != tc.local || len(box.spawned) != tc.onBox {
				t.Fatalf("spawns: local %d, box %d; want %d, %d", len(local.spawned), len(box.spawned), tc.local, tc.onBox)
			}
		})
	}
}

func TestSessionListWithAnAgentTokenStaysOnThisMachine(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: twoMachinePool}
	box := &poolDaemon{hostID: "h_b", liveWorkers: 1}
	startPool(t, local, box)
	t.Setenv(agentTokenEnv, "aoa_test")

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--project", "demo", "--json")
	if err != nil {
		t.Fatalf("session ls: %v\nstderr=%s", err, errOut)
	}
	if strings.Contains(out, `"hosts"`) || len(box.requests) != 0 {
		t.Fatalf("box was read with an agent token set: requests %v, output %s", box.requests, out)
	}
}

func TestSpawnHostFlagByIDUsesThePoolEntryForThatMachine(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"box","project":"missing"}]}`}
	box := &poolDaemon{hostID: "h_b"}
	startPool(t, local, box)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check", "--host", "h_b")
	if err == nil || !strings.Contains(err.Error(), "has no project missing") || len(box.spawned) != 0 {
		t.Fatalf("err = %v, spawns on box = %d; want box's pool entry (project missing) applied", err, len(box.spawned))
	}
}

// addCarolAfterSignIn runs a machine named carol (h_c) that the saved sign-in
// does not list, and an account directory that lists it after failing its
// first failFirst reads.
func addCarolAfterSignIn(t *testing.T, failFirst int) *poolDaemon {
	t.Helper()
	carol := &poolDaemon{hostID: "h_c"}
	carolURL := carol.serve(t).URL
	workos := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"access-1","refresh_token":"refresh-2","user":{"id":"user_1"}}`)
	}))
	t.Cleanup(workos.Close)
	previous := workOSAPIBase
	workOSAPIBase = workos.URL
	t.Cleanup(func() { workOSAPIBase = previous })
	var mu sync.Mutex
	reads := 0
	cloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		reads++
		failing := reads <= failFirst
		mu.Unlock()
		if failing {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"hosts":[{"hostId":"h_c","label":"carol","url":`+jsonQuote(carolURL)+`,"token":"tok-c"}]}`)
	}))
	t.Cleanup(cloud.Close)
	login, err := readCLILogin()
	if err != nil {
		t.Fatal(err)
	}
	login.CloudURL = cloud.URL
	if err := writeCLILogin(login); err != nil {
		t.Fatal(err)
	}
	return carol
}

func TestSpawnHostFlagForAMachineAddedSinceSignInUsesItsPoolEntry(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"h_c","project":"missing"}]}`}
	startPool(t, local, &poolDaemon{hostID: "h_b"})
	carol := addCarolAfterSignIn(t, 0)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check", "--host", "carol")
	if err == nil || !strings.Contains(err.Error(), "has no project missing") || len(carol.spawned) != 0 {
		t.Fatalf("err = %v, spawns on carol = %d; want carol's pool entry (project missing) applied", err, len(carol.spawned))
	}
}

func TestSpawnHostFlagThatCannotBeResolvedStartsNothing(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"h_c","project":"missing"}]}`}
	startPool(t, local, &poolDaemon{hostID: "h_b"})
	carol := addCarolAfterSignIn(t, 1)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check", "--host", "carol")
	if err == nil || !strings.Contains(err.Error(), "--host carol") || len(carol.spawned) != 0 || len(local.spawned) != 0 {
		t.Fatalf("err = %v, spawns on carol = %d; want the failed account read reported and nothing started", err, len(carol.spawned))
	}
}

func TestSpawnDoesNotCountABotHomeAsAWorker(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"local","maxWorkers":1},{"host":"box"}]}`, bots: 1}
	box := &poolDaemon{hostID: "h_b", liveWorkers: 1}
	startPool(t, local, box)

	_, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check")
	if err != nil {
		t.Fatalf("spawn: %v\nstderr=%s", err, errOut)
	}
	if len(local.spawned) != 1 || len(box.spawned) != 0 {
		t.Fatalf("spawns: local %d, box %d; want local, whose only session is a bot home", len(local.spawned), len(box.spawned))
	}
}

func TestSpawnSaysWhenTheMachineFilledUpMeanwhile(t *testing.T) {
	local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"box","maxWorkers":2}]}`}
	box := &poolDaemon{hostID: "h_b", full: true}
	startPool(t, local, box)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check")
	if err == nil || !strings.Contains(err.Error(), "box has no free worker slot") || !strings.Contains(err.Error(), "run ao spawn again") {
		t.Fatalf("err = %v, want the full machine named and what to do", err)
	}
}

func TestSpawnOnThisMachineByNameKeepsItsPoolCap(t *testing.T) {
	for name, tc := range map[string]struct {
		live    int
		started bool
	}{
		"under the cap": {live: 0, started: true},
		"at the cap":    {live: 1},
	} {
		t.Run(name, func(t *testing.T) {
			local := &poolDaemon{hostID: "h_a", config: `{"workerHosts":[{"host":"local","maxWorkers":1},{"host":"box"}]}`, liveWorkers: tc.live}
			box := &poolDaemon{hostID: "h_b"}
			startPool(t, local, box)

			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
				"spawn", "--project", "demo", "--name", "fix it", "--prompt", "Fix.", "--skip-agent-check", "--host", "local")
			if tc.started {
				if err != nil || len(local.spawned) != 1 || local.spawned[0]["maxLiveWorkers"] != float64(1) {
					t.Fatalf("err = %v, spawns = %v; want one carrying local's cap of 1", err, local.spawned)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), "local has no free worker slot") || !strings.Contains(err.Error(), "--host") || len(local.spawned)+len(box.spawned) != 0 {
				t.Fatalf("err = %v, spawns local %d box %d; want local refused at its cap and nothing started", err, len(local.spawned), len(box.spawned))
			}
		})
	}
}
