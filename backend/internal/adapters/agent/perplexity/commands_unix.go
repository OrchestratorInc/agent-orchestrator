//go:build !windows

package perplexity

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

const commandStopGrace = 2 * time.Second

type localProcess struct {
	pid           int
	args, environ []string
}

// stopSessionCommands ends the command groups Perplexity started in workspace; `session stop` leaves them running.
// A command never names its session, so nothing is stopped while another session uses the same folder.
func stopSessionCommands(ctx context.Context, id, workspace string) error {
	if workspace == "" {
		return nil
	}
	processes, err := localProcesses()
	if err != nil {
		return err
	}
	pids, shared := folderCommands(processes, workspace)
	if shared {
		return nil
	}
	// Checked after the listing: a terminal registers itself before it runs a command, so every listed command's terminal shows here.
	shared, err = otherTerminalIn(id, workspace)
	if err != nil || shared {
		return err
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
		if json.Unmarshal(data, &live) == nil && live.Task.ID != id && foldersOverlap(canonicalPath(live.Cwd), canonicalPath(workspace)) &&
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

// parseProcArgs reads macOS's KERN_PROCARGS2 block: argc, the executable path, NUL padding, the arguments, the environment.
func parseProcArgs(data []byte) (args, environ []string, ok bool) {
	if len(data) < 4 {
		return nil, nil, false
	}
	argc := int(binary.LittleEndian.Uint32(data))
	_, rest, found := bytes.Cut(data[4:], []byte{0})
	fields := nulFields(bytes.TrimLeft(rest, "\x00"))
	if !found || argc < 1 || argc > len(fields) {
		return nil, nil, false
	}
	return fields[:argc], fields[argc:], true
}

func nulFields(data []byte) []string {
	return strings.Split(strings.TrimRight(string(data), "\x00"), "\x00")
}

// folderCommands finds the commands Perplexity started in workspace, and reports a `computer exec` run still going there.
func folderCommands(processes []localProcess, workspace string) (pids []int, shared bool) {
	folders := []string{filepath.Clean(workspace), canonicalPath(workspace)}
	for _, item := range processes {
		started := slices.ContainsFunc(folders, func(folder string) bool { return startedIn(item.environ, folder) })
		switch {
		case slices.ContainsFunc(item.environ, isCommandMarker):
			if started {
				pids = append(pids, item.pid)
			}
		case strings.Contains(strings.Join(item.args, " "), " computer exec "):
			shared = shared || started || slices.ContainsFunc(folders, func(folder string) bool { return startedAbove(item.environ, folder) })
		}
	}
	return pids, shared
}

func isCommandMarker(entry string) bool {
	id, ok := strings.CutPrefix(entry, "PERPLEXITY_TASK_ID=")
	return ok && id != ""
}

func startedIn(environ []string, folder string) bool {
	return slices.ContainsFunc(environ, func(entry string) bool {
		name, value, _ := strings.Cut(entry, "=")
		return (name == "PWD" || name == "OLDPWD") && inFolder(value, folder)
	})
}

func startedAbove(environ []string, folder string) bool {
	return slices.ContainsFunc(environ, func(entry string) bool {
		dir, ok := strings.CutPrefix(entry, "PWD=")
		return ok && dir != "" && inFolder(folder, dir)
	})
}

// foldersOverlap is also true for a folder above: a session there can run commands in the one below.
func foldersOverlap(a, b string) bool { return inFolder(a, b) || inFolder(b, a) }

func inFolder(path, folder string) bool {
	return path == folder || strings.HasPrefix(path, strings.TrimSuffix(folder, "/")+"/")
}
