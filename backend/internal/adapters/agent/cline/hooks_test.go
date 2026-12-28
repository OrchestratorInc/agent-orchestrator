package cline

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func buildClineHookDispatcher(t *testing.T) (string, string) {
	t.Helper()
	goBinary, err := exec.LookPath("go")
	if err != nil {
		t.Fatal(err)
	}
	// Shell metacharacters and quotes in real paths must remain literal.
	dir := filepath.Join(t.TempDir(), "owner's D\u2019Angelo \u2018x\u201a\u201b $data `dir` \u4e16\u754c")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(dir, "ao")
	if runtime.GOOS == "windows" {
		executable += ".exe"
	}
	build := process.CommandContext(t.Context(), goBinary, "build", "-o", executable, "./testdata/hook-dispatcher")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build dispatcher fixture: %v\n%s", err, out)
	}
	return dir, executable
}

func TestClineHookWrappersAddOwnerRoute(t *testing.T) {
	dir, executable := buildClineHookDispatcher(t)
	for _, shell := range []string{"bash", "powershell"} {
		t.Run(shell, func(t *testing.T) {
			shellPath, err := exec.LookPath(shell)
			if err != nil {
				t.Skipf("%s unavailable: %v", shell, err)
			}
			for _, key := range []string{"AO_SESSION_ID", "AO_RUNTIME_LAUNCH_ID", "AO_DATA_DIR", "AO_RUN_FILE", "AO_REVIEW_SESSION_ID", "AO_REVIEW_WORKER_SESSION_ID"} {
				t.Setenv(key, "inherited")
			}
			t.Setenv("CLINE_TEST_PROVIDER_ENV", "provider-env-kept")
			capturePath := filepath.Join(dir, "capture.json")
			t.Setenv("CLINE_TEST_CAPTURE", capturePath)
			for _, sessionID := range []string{"cl-4", "cl-5"} {
				cfg := ports.WorkspaceHookConfig{
					SessionID: sessionID, DataDir: dir, NativeSessionID: "native-" + sessionID,
					Env: map[string]string{"AO_RUNTIME_LAUNCH_ID": "launch-" + sessionID, "AO_RUN_FILE": filepath.Join(dir, "running.json"), "SECRET": "must-not-be-written"},
				}
				for _, event := range []string{"session-start", "permission-resolved", "stop"} {
					script := renderBashClineHookScript(event, filepath.ToSlash(executable), cfg)
					scriptPath := filepath.Join(dir, "hook")
					args := []string{filepath.ToSlash(scriptPath)}
					if shell == "powershell" {
						script = renderPowerShellClineHookScript(event, executable, cfg)
						scriptPath += ".ps1"
						args = []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath}
					}
					if strings.Contains(script, "must-not-be-written") {
						t.Fatal("wrapper leaked unrelated launch environment")
					}
					if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
						t.Fatal(err)
					}
					payload := `{"sessionContext":{"rootSessionId":"native-` + sessionID + `"},"text":"hello 世界"}`
					cmd := process.CommandContext(t.Context(), shellPath, args...)
					cmd.Stdin = strings.NewReader(payload)
					out, err := cmd.CombinedOutput()
					if err != nil || strings.TrimSpace(string(out)) != `{"cancel": false}` {
						t.Fatalf("%s/%s continuation: %v\n%s", sessionID, event, err, out)
					}
					data, err := os.ReadFile(capturePath)
					if err != nil {
						t.Fatal(err)
					}
					var got struct {
						Args    []string
						Env     map[string]string
						Payload string
					}
					if err := json.Unmarshal(data, &got); err != nil {
						t.Fatal(err)
					}
					wantEnv := map[string]string{
						envHookOwnerSession: sessionID, envHookOwnerLaunch: "launch-" + sessionID, envHookOwnerNativeID: "native-" + sessionID,
						envHookOwnerDataDir: dir, envHookOwnerRunFile: filepath.Join(dir, "running.json"),
						"AO_SESSION_ID": "inherited", "AO_RUNTIME_LAUNCH_ID": "inherited", "AO_DATA_DIR": "inherited", "AO_RUN_FILE": "inherited",
						"AO_REVIEW_SESSION_ID": "inherited", "AO_REVIEW_WORKER_SESSION_ID": "inherited", "CLINE_TEST_PROVIDER_ENV": "provider-env-kept",
					}
					if !reflect.DeepEqual(got.Env, wantEnv) || !reflect.DeepEqual(got.Args, []string{"hooks", "cline", event}) || got.Payload != payload {
						t.Fatalf("%s/%s wrong callback: %+v", sessionID, event, got)
					}
				}
			}
		})
	}
}

func TestClineHookRoute(t *testing.T) {
	home := t.TempDir()
	const rootID = "1792275014518_yyjbm"
	dir := filepath.Join(home, ".cline", "data", "sessions", rootID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	type inherited struct{ session, owner, review, reviewWorker string }
	worker, otherWorker := inherited{session: "cl-5"}, inherited{session: "cl-4"}
	reviewer, borrower := inherited{review: "review-1", reviewWorker: "cl-5"}, inherited{session: "cl-6", owner: "cl-5"}
	own := MarkSystemPrompt("work", "cl-5")
	for _, tc := range []struct {
		name   string
		env    inherited
		prompt string
		native string
		want   string
	}{
		{"worker in its own hub", worker, own, "", "owner"},
		{"worker in another worker's hub", otherWorker, own, "", "owner"},
		{"worker in its reviewer's hub", reviewer, own, "", "owner"},
		{"resumed conversation from before the marker", otherWorker, "work", rootID, "owner"},
		{"resumed conversation without a saved prompt", otherWorker, "", rootID, "owner"},
		{"conversation started by hand in the worker's hub", worker, "default prompt", "older", "none"},
		{"conversation of a session with a longer ID", worker, MarkSystemPrompt("work", "cl-55"), "", "none"},
		{"reviewer in its own hub", reviewer, MarkReviewerPrompt("review", "cl-5"), "", "inherited"},
		{"reviewer in the worker's hub", worker, MarkReviewerPrompt("review", "cl-5"), "", "none"},
		{"conversation started by hand in the reviewer's hub", reviewer, "default prompt", "", "none"},
		{"borrower in its own hub", borrower, MarkSystemPrompt("help", "cl-6"), "", "inherited"},
		{"borrower in the worker's hub", worker, MarkSystemPrompt("help", "cl-6"), "", "none"},
		{"worker in its own process", worker, "", "", "inherited"},
		{"reviewer in its own process", reviewer, "", "", "inherited"},
		{"older reviewer in its own process", inherited{review: "review-1"}, "", "", "inherited"},
		{"borrower in its own process", borrower, "", "", "inherited"},
		{"other worker in its own process", otherWorker, "", "", "none"},
		{"reviewer of another worker", inherited{review: "review-2", reviewWorker: "cl-4"}, "", "", "none"},
		{"no Orchestrator session", inherited{}, "", "", "none"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			metadata := map[string]any{"title": "x"}
			if tc.prompt != "" {
				metadata["systemPrompt"] = tc.prompt
			}
			data, err := json.Marshal(map[string]any{"session_id": rootID, "metadata": metadata})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, rootID+".json"), data, 0o600); err != nil {
				t.Fatal(err)
			}
			for key, value := range map[string]string{
				"HOME": home, "USERPROFILE": home, "CLINE_DIR": "", "CLINE_DATA_DIR": "", "CLINE_SESSION_DATA_DIR": "",
				"AO_SESSION_ID": tc.env.session, ports.EnvWorkspaceOwnerSessionID: tc.env.owner,
				"AO_REVIEW_SESSION_ID": tc.env.review, "AO_REVIEW_WORKER_SESSION_ID": tc.env.reviewWorker,
				envHookOwnerSession: "cl-5", envHookOwnerLaunch: "launch-5", envHookOwnerNativeID: tc.native,
			} {
				t.Setenv(key, value)
			}
			route, ok := HookRoute([]byte(`{"sessionContext":{"rootSessionId":"` + rootID + `"}}`))
			got := "none"
			if ok && route == nil {
				got = "inherited"
			} else if ok && route["AO_SESSION_ID"] == "cl-5" && route["AO_RUNTIME_LAUNCH_ID"] == "launch-5" && route["AO_REVIEW_SESSION_ID"] == "" {
				got = "owner"
			}
			if got != tc.want {
				t.Fatalf("route = %q (%v), want %q", got, route, tc.want)
			}
		})
	}
}

func TestClineHookRouteReadsLargeAndRejectsUnreadableConversations(t *testing.T) {
	home := t.TempDir()
	const rootID = "1792275014518_yyjbm"
	path := filepath.Join(home, ".cline", "data", "sessions", rootID, rootID+".json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]string{
		"HOME": home, "USERPROFILE": home, "CLINE_DIR": "", "CLINE_DATA_DIR": "", "CLINE_SESSION_DATA_DIR": "",
		"AO_SESSION_ID": "cl-5", ports.EnvWorkspaceOwnerSessionID: "", "AO_REVIEW_SESSION_ID": "", "AO_REVIEW_WORKER_SESSION_ID": "",
		envHookOwnerSession: "cl-5", envHookOwnerLaunch: "launch-5", envHookOwnerNativeID: "",
	} {
		t.Setenv(key, value)
	}
	padding := `{"prompt":"` + strings.Repeat("x", 17<<20) + `","metadata":{"systemPrompt":"`
	for _, tc := range []struct {
		name, saved string
		want        bool
	}{
		{"large, of another session", padding + conversationMarker("cl-4") + `"}}`, false},
		{"large, of the owner", padding + conversationMarker("cl-5") + `"}}`, true},
		{"cut off", `{"metadata":`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(tc.saved), 0o600); err != nil {
				t.Fatal(err)
			}
			route, ok := HookRoute([]byte(`{"sessionContext":{"rootSessionId":"` + rootID + `"}}`))
			if ok != tc.want || ok && (route["AO_SESSION_ID"] != "cl-5" || route["AO_RUNTIME_LAUNCH_ID"] != "launch-5") {
				t.Fatalf("route = %v, %v; want %v", route, ok, tc.want)
			}
		})
	}
}

func TestClinePrepareRuntimeLaunchRefreshesManagedHooks(t *testing.T) {
	p := New()
	cfg := ports.WorkspaceHookConfig{
		SessionID: "cl-5", WorkspacePath: t.TempDir(), DataDir: t.TempDir(),
		Env: map[string]string{"AO_RUNTIME_LAUNCH_ID": "launch-old", "AO_RUN_FILE": "owner-running.json"},
	}
	if err := p.GetAgentHooks(t.Context(), cfg); err != nil {
		t.Fatal(err)
	}
	userPath := filepath.Join(clineHooksDir(cfg.WorkspacePath), clineHookScriptName("TaskCancel"))
	userHook := []byte("# user-owned hook\n")
	if err := os.WriteFile(userPath, userHook, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg.Env["AO_RUNTIME_LAUNCH_ID"] = "launch-new"
	if err := p.PrepareRuntimeLaunch(t.Context(), cfg); err != nil {
		t.Fatal(err)
	}
	for _, spec := range clineManagedHooks {
		data, err := os.ReadFile(filepath.Join(clineHooksDir(cfg.WorkspacePath), clineHookScriptName(spec.Event)))
		if err != nil {
			t.Fatal(err)
		}
		if spec.Event == "TaskCancel" {
			if !bytes.Equal(data, userHook) {
				t.Fatal("launch preparation overwrote user hook")
			}
			continue
		}
		if !bytes.Contains(data, []byte("launch-new")) || bytes.Contains(data, []byte("launch-old")) || !bytes.Contains(data, []byte("cl-5")) {
			t.Fatalf("%s did not refresh owner generation:\n%s", spec.Event, data)
		}
	}
	taskStart := filepath.Join(clineHooksDir(cfg.WorkspacePath), clineHookScriptName("TaskStart"))
	owned, err := os.ReadFile(taskStart)
	if err != nil {
		t.Fatal(err)
	}
	borrower := cfg
	borrower.SessionID = "cl-6"
	borrower.Env = map[string]string{ports.EnvWorkspaceOwnerSessionID: "cl-5"}
	if err := p.GetAgentHooks(t.Context(), borrower); err != nil {
		t.Fatal(err)
	}
	if kept, err := os.ReadFile(taskStart); err != nil || !bytes.Equal(kept, owned) {
		t.Fatalf("a borrowing subagent replaced its parent's hooks (%v):\n%s", err, kept)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := p.PrepareRuntimeLaunch(ctx, cfg); err == nil {
		t.Fatal("launch preparation ignored cancellation")
	}
}
