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

func TestClineHookWrappersOverrideSharedHubEnvironment(t *testing.T) {
	dir, executable := buildClineHookDispatcher(t)
	for _, shell := range []string{"bash", "powershell"} {
		t.Run(shell, func(t *testing.T) {
			shellPath, err := exec.LookPath(shell)
			if err != nil {
				t.Skipf("%s unavailable: %v", shell, err)
			}
			for _, key := range []string{"AO_SESSION_ID", "AO_RUNTIME_LAUNCH_ID", "AO_DATA_DIR", "AO_RUN_FILE", "AO_REVIEW_SESSION_ID", "AO_REVIEW_WORKER_SESSION_ID"} {
				t.Setenv(key, "wrong-hub-owner")
			}
			t.Setenv("CLINE_TEST_PROVIDER_ENV", "provider-env-kept")
			capturePath := filepath.Join(dir, "capture.json")
			t.Setenv("CLINE_TEST_CAPTURE", capturePath)
			for _, sessionID := range []string{"cl-4", "cl-5"} {
				cfg := ports.WorkspaceHookConfig{
					SessionID: sessionID, DataDir: dir,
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
						"AO_SESSION_ID": sessionID, "AO_RUNTIME_LAUNCH_ID": "launch-" + sessionID,
						"AO_DATA_DIR": dir, "AO_RUN_FILE": filepath.Join(dir, "running.json"),
						"AO_REVIEW_SESSION_ID": "", "AO_REVIEW_WORKER_SESSION_ID": "", "CLINE_TEST_PROVIDER_ENV": "provider-env-kept",
					}
					if !reflect.DeepEqual(got.Env, wantEnv) || !reflect.DeepEqual(got.Args, []string{"hooks", "cline", event}) || got.Payload != payload {
						t.Fatalf("%s/%s wrong callback: %+v", sessionID, event, got)
					}
				}
			}
		})
	}
}

func TestClineHookWrappersPreserveReviewerEnvironment(t *testing.T) {
	dir, executable := buildClineHookDispatcher(t)
	for _, shell := range []string{"bash", "powershell"} {
		t.Run(shell, func(t *testing.T) {
			shellPath, err := exec.LookPath(shell)
			if err != nil {
				t.Skipf("%s unavailable: %v", shell, err)
			}
			capturePath := filepath.Join(dir, "review-capture.json")
			t.Setenv("CLINE_TEST_CAPTURE", capturePath)
			cfg := ports.WorkspaceHookConfig{
				SessionID: "cl-5", DataDir: dir,
				Env: map[string]string{"AO_RUNTIME_LAUNCH_ID": "worker-launch", "AO_RUN_FILE": "worker-running.json"},
			}
			// A current reviewer names its worker. Older reviewer environments
			// may only name the review; neither may inherit the worker's launch.
			// A subagent borrowing the folder names its owner and keeps its own route.
			for _, route := range []struct{ session, review, workerID, owner string }{
				{review: "review-cl-5", workerID: "cl-5"},
				{review: "review-cl-5"},
				{session: "cl-6", owner: "cl-5"},
			} {
				t.Setenv(ports.EnvWorkspaceOwnerSessionID, route.owner)
				wantEnv := map[string]string{
					"AO_SESSION_ID": route.session, "AO_REVIEW_SESSION_ID": route.review, "AO_REVIEW_WORKER_SESSION_ID": route.workerID,
					"AO_RUNTIME_LAUNCH_ID": "review-launch", "AO_DATA_DIR": "review-data-dir", "AO_RUN_FILE": "review-running.json",
					"CLINE_TEST_PROVIDER_ENV": "provider-env-kept",
				}
				for key, value := range wantEnv {
					t.Setenv(key, value)
				}
				for _, event := range []string{"session-start", "permission-resolved", "stop"} {
					script := renderBashClineHookScript(event, filepath.ToSlash(executable), cfg)
					scriptPath := filepath.Join(dir, "review-hook")
					args := []string{filepath.ToSlash(scriptPath)}
					if shell == "powershell" {
						script = renderPowerShellClineHookScript(event, executable, cfg)
						scriptPath += ".ps1"
						args = []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath}
					}
					if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
						t.Fatal(err)
					}
					payload := `{"sessionContext":{"rootSessionId":"review-native-root"}}`
					cmd := process.CommandContext(t.Context(), shellPath, args...)
					cmd.Stdin = strings.NewReader(payload)
					out, err := cmd.CombinedOutput()
					if err != nil || strings.TrimSpace(string(out)) != `{"cancel": false}` {
						t.Fatalf("%s continuation: %v\n%s", event, err, out)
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
					if !reflect.DeepEqual(got.Env, wantEnv) || !reflect.DeepEqual(got.Args, []string{"hooks", "cline", event}) || got.Payload != payload {
						t.Fatalf("%s (%+v) lost its own routing: %+v", event, route, got)
					}
				}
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
