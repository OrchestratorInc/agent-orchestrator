//go:build !windows

package orchestratoreval

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	buildOnce sync.Once
	aoBinDir  string
	buildErr  error
)

func buildAO() (string, error) {
	buildOnce.Do(func() {
		dir, err := os.MkdirTemp("", "ao-orch-eval-bin-")
		if err != nil {
			buildErr = err
			return
		}
		cmd := exec.Command("go", "build", "-o", filepath.Join(dir, "ao"), "./cmd/ao")
		cmd.Dir = "../.."
		if out, err := cmd.CombinedOutput(); err != nil {
			buildErr = fmt.Errorf("go build ./cmd/ao: %w\n%s", err, out)
			return
		}
		aoBinDir = dir
	})
	return aoBinDir, buildErr
}

const stubAgent = `#!/bin/bash
case "$1" in
  --version|-V|version) echo "goose 1.20.0"; exit 0;;
  --help|-h|help) printf "Usage: goose <COMMAND>\n\nCommands:\n  session  Start a session\n  recipe   Recipes\n  run      Run\n"; exit 0;;
esac
inbox="$AO_EVAL_INBOX"; mkdir -p "$inbox"
f="$inbox/${AO_SESSION_ID:-unknown}.log"
echo "$(date +%s) START" >> "$f"
env | grep -E '^AO_(SESSION_ID|PROJECT_ID|RUNTIME_LAUNCH_ID)=' > "$inbox/${AO_SESSION_ID:-unknown}.env"
printf '> '
while IFS= read -r line; do echo "$(date +%s) $line" >> "$f"; printf '> '; done
sleep 999999
`

var keepEnv = map[string]bool{"AO_ACP_RUNTIME_DIR": true, "AO_TMUX_BINARY": true, "AO_CLOUDFLARED_PATH": true, "AO_WAKE_HELPER": true}
var dropEnv = map[string]bool{"ZDOTDIR": true, "BASH_ENV": true, "ENV": true, "TMUX": true, "TMUX_PANE": true}

type daemon struct {
	dir     string
	port    int
	baseURL string
	env     []string
	cmd     *exec.Cmd
	log     *os.File
}

func startDaemon(ctx context.Context, dir string, scale float64) (*daemon, error) {
	bin, err := buildAO()
	if err != nil {
		return nil, err
	}
	stubDir := filepath.Join(dir, "stub")
	if err := os.MkdirAll(stubDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(stubDir, "goose"), []byte(stubAgent), 0o755); err != nil {
		return nil, err
	}
	port, err := freePort()
	if err != nil {
		return nil, err
	}
	var env []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if (strings.HasPrefix(k, "AO_") && !keepEnv[k]) || strings.HasPrefix(k, "CLAUDE") || dropEnv[k] || k == "PATH" {
			continue
		}
		env = append(env, kv)
	}
	dataDir := filepath.Join(dir, "data")
	env = append(env,
		"PATH="+bin+":"+stubDir+":"+os.Getenv("PATH"),
		"AO_DATA_DIR="+dataDir,
		"AO_RUN_FILE="+filepath.Join(dataDir, "running.json"),
		"AO_PORT="+strconv.Itoa(port),
		"AO_TELEMETRY_REMOTE=off",
		"AO_TMUX_SOCKET_NAME=ao-orch-eval-"+strconv.Itoa(port),
		"AO_TEST_TIME_SCALE="+strconv.FormatFloat(scale, 'f', -1, 64),
		"AO_EVAL_INBOX="+filepath.Join(dir, "inbox"),
	)
	logFile, err := os.Create(filepath.Join(dir, "daemon.log"))
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(filepath.Join(bin, "ao"), "daemon")
	cmd.Env, cmd.Stdout, cmd.Stderr = env, logFile, logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	d := &daemon{dir: dir, port: port, baseURL: fmt.Sprintf("http://127.0.0.1:%d/api/v1", port), env: env, cmd: cmd, log: logFile}
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		if status, err := d.call(ctx, "GET", "/settings", nil, nil); err == nil && status == http.StatusOK {
			return d, nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	d.stop()
	return nil, fmt.Errorf("daemon never became ready on :%d", port)
}

func (d *daemon) stop() {
	if d.cmd == nil || d.cmd.Process == nil {
		return
	}
	var list struct {
		Sessions []struct {
			ID           string `json:"id"`
			IsTerminated bool   `json:"isTerminated"`
		} `json:"sessions"`
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := d.call(ctx, "GET", "/sessions", nil, &list); err == nil {
		for _, s := range list.Sessions {
			if !s.IsTerminated {
				_, _ = d.call(ctx, "POST", "/sessions/"+s.ID+"/kill", nil, nil)
			}
		}
	}
	_, _ = d.ao(ctx, nil, "stop")
	done := make(chan struct{})
	go func() { _, _ = d.cmd.Process.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
	}
	_ = syscall.Kill(-d.cmd.Process.Pid, syscall.SIGKILL)
	d.cmd = nil
	_ = d.log.Close()
}

func (d *daemon) call(ctx context.Context, method, path string, body, out any) (int, error) {
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, d.baseURL+path, r)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, err
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return resp.StatusCode, fmt.Errorf("%s %s: decode %q: %w", method, path, trim(string(raw), 300), err)
		}
	}
	if resp.StatusCode >= 300 {
		return resp.StatusCode, fmt.Errorf("%s %s: %d %s", method, path, resp.StatusCode, trim(string(raw), 300))
	}
	return resp.StatusCode, nil
}

func (d *daemon) ao(ctx context.Context, extraEnv []string, args ...string) (string, error) {
	return d.aoStdin(ctx, extraEnv, "", args...)
}

func (d *daemon) aoStdin(ctx context.Context, extraEnv []string, stdin string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, filepath.Join(aoBinDir, "ao"), args...)
	cmd.Env = append(append([]string{}, d.env...), extraEnv...)
	cmd.Dir = d.dir
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("ao %s: %w: %s", strings.Join(args, " "), err, trim(string(out), 300))
	}
	return string(out), nil
}

func (d *daemon) setupProject(ctx context.Context, cfg map[string]string) (string, error) {
	repo := filepath.Join(d.dir, "repo")
	for _, args := range [][]string{
		{"git", "init", "-q", "-b", "main", repo},
		{"sh", "-c", "printf '# orders service\\n' > " + filepath.Join(repo, "README.md")},
		{"git", "-C", repo, "add", "."},
		{"git", "-C", repo, "-c", "user.email=eval@example.test", "-c", "user.name=eval", "commit", "-qm", "init"},
	} {
		if out, err := exec.CommandContext(ctx, args[0], args[1:]...).CombinedOutput(); err != nil {
			return "", fmt.Errorf("%v: %w: %s", args, err, out)
		}
	}
	if _, err := d.ao(ctx, nil, "project", "add", "--path", repo, "--id", "demo", "--name", "demo",
		"--default-branch", "main", "--worker-agent", "goose", "--orchestrator-agent", "claude-code", "--json"); err != nil {
		return "", err
	}
	if _, err := d.call(ctx, "PATCH", "/settings/session-interface", map[string]string{"defaultSessionMode": "tui"}, nil); err != nil {
		return "", err
	}
	if _, err := d.call(ctx, "PATCH", "/settings/orchestrator-mode", map[string]string{"mode": "v2"}, nil); err != nil {
		return "", err
	}
	if mode := os.Getenv("AO_ORCH_EVAL_PERMISSION"); mode != "" {
		if _, err := d.ao(ctx, nil, "project", "set-config", "demo", "--permission", mode); err != nil {
			return "", err
		}
	}
	if doneReports := cfg["doneReports"]; doneReports != "" {
		if _, err := d.ao(ctx, nil, "project", "set-config", "demo", "--done-reports", doneReports); err != nil {
			return "", err
		}
	}
	if silent := cfg["silentWorkers"]; silent != "" {
		if _, err := d.ao(ctx, nil, "project", "set-config", "demo", "--silent-workers", silent); err != nil {
			return "", err
		}
	}
	var ensured struct {
		Session struct {
			ID string `json:"id"`
		} `json:"session"`
	}
	if _, err := d.call(ctx, "POST", "/projects/demo/orchestrator/ensure-chat", nil, &ensured); err != nil {
		return "", err
	}
	if ensured.Session.ID == "" {
		return "", fmt.Errorf("ensure-chat returned no orchestrator session")
	}
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		var s struct {
			Session struct {
				ProvisionState string `json:"provisionState"`
			} `json:"session"`
		}
		if _, err := d.call(ctx, "GET", "/sessions/"+ensured.Session.ID, nil, &s); err == nil && s.Session.ProvisionState == "ready" {
			return ensured.Session.ID, nil
		}
		time.Sleep(time.Second)
	}
	return "", fmt.Errorf("orchestrator %s never became ready", ensured.Session.ID)
}

func freePort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := l.Addr().(*net.TCPAddr).Port
	return port, l.Close()
}

func trim(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
