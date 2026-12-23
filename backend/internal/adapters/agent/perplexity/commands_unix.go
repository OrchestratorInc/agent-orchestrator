//go:build !windows

package perplexity

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const commandStopGrace = 2 * time.Second

var commandMarker = regexp.MustCompile(` PERPLEXITY_TASK_ID=\S`)

// localProcess holds the whole `ps -E` line in both fields on macOS, which does not separate them.
type localProcess struct {
	pid              int
	command, environ string
}

// stopSessionCommands ends the command groups Perplexity started in workspace; `session stop` leaves them running.
// A command never names its session, so nothing is stopped while another session uses the same folder.
func stopSessionCommands(ctx context.Context, id, workspace string) error {
	if workspace == "" {
		return nil
	}
	shared, err := otherTerminalIn(id, workspace)
	if err != nil || shared {
		return err
	}
	processes, err := localProcesses(ctx)
	if err != nil {
		return err
	}
	pids, shared := folderCommands(processes, workspace)
	if shared {
		return nil
	}
	seen := map[int]bool{syscall.Getpgrp(): true}
	var stopErr error
	for _, pid := range pids {
		group, err := syscall.Getpgid(pid)
		if err != nil || group <= 1 || seen[group] {
			continue
		}
		seen[group] = true
		stopErr = errors.Join(stopErr, process.TerminateGroup(group, commandStopGrace))
	}
	return stopErr
}

func otherTerminalIn(id, workspace string) (bool, error) {
	files, err := runtimeFiles(nil, "live", "*.json")
	if err != nil {
		return false, err
	}
	for _, file := range files {
		data, err := os.ReadFile(file) //nolint:gosec // Perplexity's own state file
		if err != nil {
			continue
		}
		var live struct {
			Task struct {
				ID string `json:"id"`
			} `json:"task"`
			Cwd string `json:"cwd"`
		}
		if json.Unmarshal(data, &live) == nil && live.Task.ID != id && canonicalPath(live.Cwd) == canonicalPath(workspace) &&
			lockHeld(strings.TrimSuffix(file, ".json")+".lock") {
			return true, nil
		}
	}
	return false, nil
}

// lockHeld tells an open terminal from one that was killed and left its files behind.
func lockHeld(path string) bool {
	file, err := os.Open(path) //nolint:gosec // Perplexity's own state file
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	return syscall.Flock(int(file.Fd()), syscall.LOCK_SH|syscall.LOCK_NB) != nil
}

func localProcesses(ctx context.Context) ([]localProcess, error) {
	if runtime.GOOS != "linux" {
		out, err := process.CommandContext(ctx, "ps", "-E", "-ww", "-x", "-o", "pid=,command=").Output()
		if err != nil {
			return nil, errors.Errorf("perplexity: list session commands: %w", err)
		}
		return psProcesses(string(out)), nil
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, errors.Errorf("perplexity: list session commands: %w", err)
	}
	var processes []localProcess
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		command, commandErr := os.ReadFile("/proc/" + entry.Name() + "/cmdline")
		environ, environErr := os.ReadFile("/proc/" + entry.Name() + "/environ")
		if commandErr != nil || environErr != nil {
			continue
		}
		processes = append(processes, localProcess{pid: pid, command: spaced(command), environ: " " + spaced(environ)})
	}
	return processes, nil
}

func spaced(data []byte) string {
	return string(bytes.ReplaceAll(data, []byte{0}, []byte{' '}))
}

func psProcesses(out string) []localProcess {
	var processes []localProcess
	for _, line := range strings.Split(out, "\n") {
		number, rest, _ := strings.Cut(strings.TrimSpace(line), " ")
		if pid, err := strconv.Atoi(number); err == nil {
			processes = append(processes, localProcess{pid: pid, command: rest, environ: rest})
		}
	}
	return processes
}

// folderCommands finds the commands Perplexity started in workspace, and reports a `computer exec` run still going there.
func folderCommands(processes []localProcess, workspace string) (pids []int, shared bool) {
	folders := []string{workspace, canonicalPath(workspace)}
	for _, item := range processes {
		if !slices.ContainsFunc(folders, func(folder string) bool { return startedIn(item.environ, folder) }) {
			continue
		}
		switch {
		case commandMarker.MatchString(item.environ):
			pids = append(pids, item.pid)
		case strings.Contains(item.command, " computer exec "):
			shared = true
		}
	}
	return pids, shared
}

func startedIn(environ, folder string) bool {
	for _, variable := range []string{" PWD=", " OLDPWD="} {
		_, after, ok := strings.Cut(environ, variable+folder)
		if ok && (after == "" || after[0] == ' ' || after[0] == '/') {
			return true
		}
	}
	return false
}
