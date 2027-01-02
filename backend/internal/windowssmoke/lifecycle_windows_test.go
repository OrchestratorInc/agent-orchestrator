//go:build windows && ao_windows_smoke

// This opt-in suite crosses the real AO ConPTY and Git worktree adapter boundary.
// It deliberately does not test Electron, the daemon HTTP API, or an AI provider.
package windowssmoke

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runtime/conpty"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/botrepos"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/fspath"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"golang.org/x/sys/windows"
)

const probeArg = "ao-windows-smoke-probe"

type probeResult struct {
	CWD      string
	Repo     string
	ShellPID int
	Error    string
}

// The production spawner invokes the current executable as "pty-host".
// Only this test binary adds the deterministic local probe mode.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "pty-host":
			os.Exit(conpty.RunHost(os.Args[2:], os.Stdout))
		case probeArg:
			os.Exit(writeProbe())
		}
	}
	os.Exit(m.Run())
}

func writeProbe() int {
	path := os.Getenv("AO_WINDOWS_SMOKE_REPORT")
	if path == "" {
		return 1
	}
	result := probeResult{ShellPID: os.Getppid()}
	cwd, err := os.Getwd()
	result.CWD = cwd
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	output, gitErr := exec.CommandContext(ctx, "git", "-c", "core.quotePath=false", "rev-parse", "--show-toplevel").CombinedOutput()
	result.Repo = strings.TrimRight(string(output), "\r\n")
	if err != nil || gitErr != nil {
		result.Error = fmt.Sprintf("cwd: %v; git: %v; output: %s", err, gitErr, output)
	}
	data, err := json.Marshal(result)
	if err != nil || os.WriteFile(path+".tmp", data, 0o600) != nil || os.Rename(path+".tmp", path) != nil {
		return 1
	}
	return 0
}

func TestNativeWindowsWorktreeShellLifecycle(t *testing.T) {
	root := t.TempDir()
	phys := filepath.Join(root, "AO smoke 雪")
	if err := os.Mkdir(phys, 0o700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "TEMP alias")
	system32 := filepath.Join(os.Getenv("SystemRoot"), "System32")
	ps := filepath.Join(system32, "WindowsPowerShell", "v1.0", "powershell.exe")
	cmd := filepath.Join(system32, "cmd.exe")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	// Use an NTFS junction, not a symlink or an 8.3 name. Do not enable machine
	// settings or silently substitute a plain directory if fixture setup fails.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	junction := exec.CommandContext(ctx, ps, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
		"New-Item -ItemType Junction -Path $env:AO_SMOKE_ALIAS -Target $env:AO_SMOKE_PHYSICAL -ErrorAction Stop | Out-Null")
	junction.Env = append(os.Environ(), "AO_SMOKE_ALIAS="+alias, "AO_SMOKE_PHYSICAL="+phys)
	if output, err := junction.CombinedOutput(); err != nil {
		t.Fatalf("create TEMP junction: %v: %s", err, output)
	}
	t.Cleanup(func() {
		if err := os.Remove(alias); err != nil {
			t.Errorf("remove fixture junction: %v", err)
		}
	})
	canonical := mustResolve(t, phys)
	if strings.EqualFold(filepath.Clean(alias), canonical) || !strings.EqualFold(mustResolve(t, alias), canonical) {
		t.Fatalf("TEMP alias %q does not resolve to physical path %q", alias, canonical)
	}
	t.Setenv("TEMP", alias)
	t.Setenv("TMP", alias)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(root, "empty-gitconfig"))
	repo := filepath.Join(phys, "local repo")
	if err := os.Mkdir(repo, 0o700); err != nil {
		t.Fatal(err)
	}
	git(t, repo, "init", "-q", "-b", "main")
	git(t, repo, "-c", "user.name=AO CI", "-c", "user.email=ci@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture")

	ws := botrepos.New(filepath.Join(alias, "bots 雪"))
	control, controlDir := place(t, ws, repo, "control")
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := ws.Destroy(ctx, control, false); err != nil {
			t.Errorf("cleanup control worktree: %v", err)
		}
	})
	controlKey := mustResolve(t, controlDir)
	rt := conpty.New(conpty.Options{RunFilePath: filepath.Join(phys, "running.json")})
	for _, shell := range []struct {
		name  string
		argv  []string
		input string
	}{
		{"powershell", []string{ps, "-NoLogo", "-NoProfile", "-NoExit"}, "& $env:AO_WINDOWS_SMOKE_EXE " + probeArg},
		{"cmd", []string{cmd, "/D", "/Q"}, "%AO_WINDOWS_SMOKE_EXE_COMMAND% " + probeArg},
	} {
		t.Run(shell.name, func(t *testing.T) {
			folder, dir := place(t, ws, repo, shell.name)
			removed, cleanupSafe := false, true
			t.Cleanup(func() {
				if !removed && cleanupSafe {
					cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
					defer cancel()
					if err := ws.Destroy(cleanup, folder, false); err != nil {
						t.Errorf("cleanup fixture worktree: %v", err)
					}
				}
			})
			worktreeKey := mustResolve(t, dir)
			report := filepath.Join(phys, shell.name+".json")
			registered := registrations(t, repo)
			if !hasPath(registered, worktreeKey) || !hasPath(registered, controlKey) {
				t.Fatalf("both fixture worktrees must be registered before launch: %q", registered)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			handle, err := rt.Create(ctx, ports.RuntimeConfig{
				SessionID: domain.SessionID("win-smoke-" + shell.name), WorkspacePath: dir,
				Argv: shell.argv, ExitOnCommandCompletion: true, StartOnAttach: true,
				Env: map[string]string{
					"AO_WINDOWS_SMOKE_EXE": exe, "AO_WINDOWS_SMOKE_EXE_COMMAND": "\"" + exe + "\"",
					"AO_WINDOWS_SMOKE_REPORT": report,
				},
			})
			if err != nil {
				t.Fatalf("AO ConPTY create: %v", err)
			}
			stopped := false
			cleanupSafe = false
			var process windows.Handle
			identified := false
			t.Cleanup(func() {
				if process != 0 {
					defer windows.CloseHandle(process)
				}
				if !stopped {
					cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
					defer cancel()
					if err := rt.Destroy(cleanup, handle); err != nil {
						t.Errorf("cleanup AO ConPTY: %v", err)
						return
					}
				}
				if !cleanupSafe && identified {
					status, err := windows.WaitForSingleObject(process, 5_000)
					cleanupSafe = err == nil && status == uint32(windows.WAIT_OBJECT_0)
				}
			})
			stream, err := rt.Attach(ctx, handle, 36, 120)
			if err != nil {
				t.Fatalf("AO ConPTY attach: %v", err)
			}
			defer stream.Close()
			transcript := &limitedTranscript{}
			go func() { _, _ = io.Copy(transcript, stream) }()
			t.Cleanup(func() {
				if t.Failed() {
					t.Logf("bounded ConPTY output: %q", transcript.String())
				}
			})
			if _, err := io.WriteString(stream, shell.input+"\r"); err != nil {
				t.Fatalf("write fixture command: %v", err)
			}
			result := awaitProbe(t, ctx, report)
			if result.Error != "" {
				t.Fatal(result.Error)
			}
			if !strings.EqualFold(mustResolve(t, result.CWD), worktreeKey) || !strings.EqualFold(mustResolve(t, result.Repo), worktreeKey) {
				t.Fatalf("shell reported cwd=%q repo=%q; want the worker worktree %q", result.CWD, result.Repo, worktreeKey)
			}
			// Open the exact process while the shell is still running to avoid
			// checking a PID that could already have been recycled.
			if result.ShellPID <= 0 {
				t.Fatalf("invalid shell PID %d", result.ShellPID)
			}
			process, err = windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(result.ShellPID))
			if err != nil {
				t.Fatalf("open owned shell process: %v", err)
			}
			image := make([]uint16, 32_768)
			size := uint32(len(image))
			if err := windows.QueryFullProcessImageName(process, 0, &image[0], &size); err != nil {
				t.Fatalf("read owned shell image: %v", err)
			}
			actualShell := windows.UTF16ToString(image[:size])
			if !strings.EqualFold(mustResolve(t, actualShell), mustResolve(t, shell.argv[0])) {
				t.Fatalf("probe parent is %q; want the native shell %q", actualShell, shell.argv[0])
			}
			identified = true
			if status, err := windows.WaitForSingleObject(process, 0); err != nil || status != uint32(windows.WAIT_TIMEOUT) {
				t.Fatalf("shell was not alive before AO stop: status=%d err=%v", status, err)
			}
			if err := rt.Destroy(ctx, handle); err != nil {
				t.Fatalf("AO ConPTY destroy: %v", err)
			}
			stopped = true
			if status, err := windows.WaitForSingleObject(process, 5_000); err != nil || status != uint32(windows.WAIT_OBJECT_0) {
				t.Fatalf("owned shell survived AO stop: status=%d err=%v", status, err)
			}
			cleanupSafe = true
			if err := ws.Destroy(ctx, folder, false); err != nil {
				t.Fatalf("AO worktree cleanup: %v", err)
			}
			removed = true
			for _, spelling := range []string{dir, worktreeKey} {
				if _, err := os.Stat(spelling); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("clean worktree %q not removed: %v", spelling, err)
				}
			}
			if _, err := os.Stat(controlDir); err != nil {
				t.Fatalf("control worktree removed: %v", err)
			}
			registered = registrations(t, repo)
			if hasPath(registered, worktreeKey) || !hasPath(registered, controlKey) {
				t.Fatalf("cleanup must unregister only the target worktree: %q", registered)
			}
		})
	}
}

func place(t *testing.T, ws *botrepos.Workspace, origin, name string) (string, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	folder, err := ws.SessionDir("win-smoke", name)
	if err != nil {
		t.Fatal(err)
	}
	result, err := ws.Ensure(ctx, folder, []botrepos.Repo{{Name: "worker repo", Path: origin, Ref: "main", Branch: "smoke-" + name}})
	if err != nil || len(result) != 1 || !result[0].Created {
		t.Fatalf("create worktree %s: result=%+v err=%v", name, result, err)
	}
	return folder, result[0].Dir
}

func awaitProbe(t *testing.T, ctx context.Context, path string) probeResult {
	t.Helper()
	tick := time.NewTicker(25 * time.Millisecond)
	defer tick.Stop()
	for {
		data, err := os.ReadFile(path)
		if err == nil {
			var result probeResult
			if err := json.Unmarshal(data, &result); err != nil {
				t.Fatalf("decode fixture probe: %v", err)
			}
			return result
		}
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("read fixture probe: %v", err)
		}
		select {
		case <-ctx.Done():
			t.Fatalf("fixture probe did not run in the shell: %v", ctx.Err())
		case <-tick.C:
		}
	}
}

func mustResolve(t *testing.T, path string) string {
	t.Helper()
	if path == "" {
		t.Fatal("expected a nonempty path")
	}
	resolved, err := fspath.Resolved(path)
	if err != nil {
		t.Fatalf("resolve %q: %v", path, err)
	}
	return resolved
}

// Resolve the existing prefix even if the worktree itself is gone. Git may
// keep a stale registration, and its spelling need not match the TEMP alias.
func registrationKey(path string) string {
	path = filepath.Clean(path)
	var tail []string
	for current := path; ; current = filepath.Dir(current) {
		if resolved, err := fspath.Resolved(current); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return resolved
		}
		parent := filepath.Dir(current)
		if parent == current {
			return path
		}
		tail = append(tail, filepath.Base(current))
	}
}

func registrations(t *testing.T, repo string) []string {
	t.Helper()
	var paths []string
	for _, field := range strings.Split(git(t, repo, "worktree", "list", "--porcelain", "-z"), "\x00") {
		if path, found := strings.CutPrefix(field, "worktree "); found {
			paths = append(paths, registrationKey(path))
		}
	}
	return paths
}

func hasPath(paths []string, target string) bool {
	for _, p := range paths {
		if strings.EqualFold(p, target) {
			return true
		}
	}
	return false
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, output)
	}
	return string(output)
}

// Keep diagnostics useful without retaining arbitrary output or blocking the PTY.
type limitedTranscript struct {
	mu   sync.Mutex
	data []byte
}

func (t *limitedTranscript) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if room := 4096 - len(t.data); room > 0 {
		t.data = append(t.data, p[:min(room, len(p))]...)
	}
	return len(p), nil
}
func (t *limitedTranscript) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.data)
}
