package previewserver

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// Without .ao/launch.json a session's preview is the app of .ao/verify.json, the
// same way `ao verify` starts it. A host process of its own keeps it running
// (verify.Host): that process holds the app's port, and stops the app when its
// standard input closes, which the kernel does for a daemon that crashes.

// HostCommand is the hidden ao command that is the host process. It takes the
// folder with the locks of this machine's runs.
const HostCommand = "preview-host"

// hostStopGrace is longer than the host itself gives the recipe's stop command.
const hostStopGrace = 90 * time.Second

// host is the daemon's side of a host process.
type host struct {
	hold  io.Closer // its standard input
	ready chan string
	// failure is why the app does not run. Read it once the process has ended.
	failure string
	line    []byte
}

// Write reads the reports that the host process prints.
func (h *host) Write(p []byte) (int, error) {
	h.line = append(h.line, p...)
	for {
		line, rest, whole := bytes.Cut(h.line, []byte("\n"))
		if !whole {
			return len(p), nil
		}
		h.line = rest
		var report verify.KeepReport
		if json.Unmarshal(line, &report) != nil {
			continue
		}
		if report.Error != "" {
			h.failure = report.Error
		}
		if report.URL != "" {
			select {
			case h.ready <- report.URL:
			default:
			}
		}
	}
}

// UseRecipes sets whether a preview can be the app of .ao/verify.json. Without it none is.
func (m *Manager) UseRecipes(enabled func(context.Context) bool) { m.recipesOn.Store(&enabled) }

func (m *Manager) recipesEnabled(ctx context.Context) bool {
	enabled := m.recipesOn.Load()
	return enabled != nil && (*enabled)(ctx)
}

// RecipeSessions are the sessions whose preview is the app of their recipe.
func (m *Manager) RecipeSessions() []domain.SessionID {
	m.mu.Lock()
	defer m.mu.Unlock()
	var sessions []domain.SessionID
	for id, run := range m.runs {
		if run.host != nil {
			sessions = append(sessions, id)
		}
	}
	return sessions
}

// recipeRoot is the checkout whose recipe a preview runs: the session's own, or
// the repo of a workspace that has one, by its folder's name when several do.
func recipeRoot(workspacePath, name string) (string, error) {
	if hasRecipe(workspacePath) {
		if name != "" {
			return "", serviceError("PREVIEW_CONFIGURATION_NOT_FOUND", fmt.Sprintf("preview configuration %q was not found: there is no %s", name, ConfigPath))
		}
		return workspacePath, nil
	}
	found, _ := filepath.Glob(filepath.Join(workspacePath, "*", filepath.FromSlash(verify.RecipePath)))
	var roots []string
	for _, path := range found {
		root := filepath.Dir(filepath.Dir(path))
		if name == "" || name == filepath.Base(root) {
			roots = append(roots, root)
		}
	}
	switch len(roots) {
	case 0:
		return "", serviceError("PREVIEW_CONFIG_NOT_FOUND", fmt.Sprintf("this session has no %s and no %s that says how to start its app", ConfigPath, verify.RecipePath))
	case 1:
		return roots[0], nil
	}
	return "", serviceError("PREVIEW_CONFIGURATION_REQUIRED", fmt.Sprintf("several repos have %s; give the folder of one", verify.RecipePath))
}

func hasRecipe(root string) bool {
	_, err := os.Stat(filepath.Join(root, filepath.FromSlash(verify.RecipePath)))
	return err == nil
}

// startRecipe replaces the session's preview with the app of the recipe at root
// and waits until it answers. The host process ends the wait at the recipe's
// time limit.
func (m *Manager) startRecipe(ctx context.Context, sessionID domain.SessionID, root string, projectEnv map[string]string, releaseOperation func()) (Status, error) {
	ao, err := m.executable()
	if err != nil {
		return stoppedStatus(sessionID), serviceError("PREVIEW_START_FAILED", fmt.Sprintf("find ao: %v", err))
	}
	if _, err := m.stop(context.Background(), sessionID); err != nil {
		return stoppedStatus(sessionID), err
	}
	cmd := previewCommand(ao, HostCommand, verify.LockDir(m.dataDir))
	cmd.Dir = root
	cmd.Env = previewEnvironment(os.Environ(), projectEnv, nil, sessionID, 0)
	hold, err := cmd.StdinPipe()
	if err != nil {
		return stoppedStatus(sessionID), serviceError("PREVIEW_START_FAILED", err.Error())
	}
	logs := newLineBuffer(maxBufferedLogLines)
	app := &host{hold: hold, ready: make(chan string, 1)}
	cmd.Stdout, cmd.Stderr = app, logs
	// What the app leaves running in the background must not keep its log open.
	cmd.WaitDelay = time.Second
	run := &serverRun{
		projectEnv: agentlaunch.MergeEnv(projectEnv, nil),
		status: Status{SessionID: sessionID, State: StateStarting, Configuration: verify.RecipePath,
			TargetKind: TargetApp, StartedAt: time.Now().UTC(), Logs: []string{}},
		cmd: cmd, done: make(chan struct{}), logs: logs, host: app,
	}
	if err := m.launch(ctx, sessionID, run); err != nil {
		return m.statusFor(run), err
	}
	// Turned off since the check in Start, too early for StopRecipe to find this run.
	if !m.recipesEnabled(ctx) {
		stopped, err := m.stop(context.Background(), sessionID)
		if err != nil {
			return stopped, err
		}
		return stopped, serviceError("PREVIEW_START_CANCELED", "Test suite was turned off")
	}
	releaseOperation()
	select {
	case address := <-app.ready:
		m.mu.Lock()
		run.status.URL, run.status.Port = address, portOf(address)
		m.mu.Unlock()
		return m.markReady(sessionID, run)
	case <-run.done:
		status := m.statusFor(run)
		return status, serviceError("PREVIEW_EXITED", status.Error)
	case <-ctx.Done():
		return m.failAndStop(sessionID, run, "PREVIEW_START_CANCELED", "preview start canceled: "+ctx.Err().Error())
	}
}

// StopRecipe stops the session's preview when it is the app of its recipe, and
// returns what it was.
func (m *Manager) StopRecipe(ctx context.Context, sessionID domain.SessionID) (Status, error) {
	// Held before the look, so that a server that replaces the app meanwhile is not the one stopped.
	releaseOperation := m.acquireOperation(sessionID)
	defer releaseOperation()
	m.mu.Lock()
	run := m.runs[sessionID]
	m.mu.Unlock()
	if run == nil || run.host == nil {
		return stoppedStatus(sessionID), nil
	}
	return m.stop(ctx, sessionID)
}

// stopUnfinished stops the apps that a restart of this machine cut off.
func (m *Manager) stopUnfinished() {
	var log bytes.Buffer
	verify.StopUnfinished(context.Background(), verify.LockDir(m.dataDir), previewEnvironment(os.Environ(), nil, nil, "", 0), &log)
	if log.Len() > 0 {
		m.log.Info("stopped apps that were left running", "log", log.String())
	}
}

// terminate asks the run's process to end.
func (r *serverRun) terminate(cmd *exec.Cmd) error {
	if r.host == nil {
		return terminatePreviewProcess(cmd, r.startTime)
	}
	if err := r.host.hold.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
		return err
	}
	return nil
}

// grace is how long the run's process may take to end before it is killed.
func (r *serverRun) grace(server time.Duration) time.Duration {
	if r.host != nil {
		return hostStopGrace
	}
	return server
}

func portOf(address string) int {
	parsed, err := url.Parse(address)
	if err != nil {
		return 0
	}
	port, _ := strconv.Atoi(parsed.Port())
	return port
}
