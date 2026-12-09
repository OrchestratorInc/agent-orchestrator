package persistenthost

import (
	"cmp"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// hostProcess is a live chat host found in the process table.
type hostProcess struct {
	pid       int
	sessionID string
	// start is the process's procmem start identity, which tells it apart from
	// a later process that reuses its pid.
	start string
	age   time.Duration
}

// hostProcesses picks the chat hosts serving dataDir out of one reading of the
// process table, reading each process's arguments with args. Arguments are
// matched with their boundaries, which a joined command line such as ps
// prints loses. A process whose start identity is unknown is left out.
func hostProcesses(ids map[int]procmem.Identity, dataDir string, self int, now time.Time, args func(pid int) ([]string, error)) []hostProcess {
	exe, _ := os.Executable()
	var hosts []hostProcess
	for pid, id := range ids {
		if pid <= 1 || pid == self || !id.Known() {
			continue
		}
		argv, err := args(pid)
		if err != nil {
			continue
		}
		sessionID, ok := hostSessionID(argv, dataDir, filepath.Base(exe))
		if !ok {
			continue
		}
		var age time.Duration
		if !id.StartedAt.IsZero() {
			age = now.Sub(id.StartedAt)
		}
		hosts = append(hosts, hostProcess{pid: pid, sessionID: sessionID, start: id.Start, age: age})
	}
	slices.SortFunc(hosts, func(a, b hostProcess) int { return cmp.Compare(a.pid, b.pid) })
	return hosts
}

// hostSessionID returns the session of a chat host serving dataDir: the
// packaged `ao-chat-host <session> <data dir>`, or `chat-host` run as a
// subcommand of an executable named like this one.
func hostSessionID(argv []string, dataDir, self string) (string, bool) {
	switch {
	case len(argv) > 0 && strings.TrimSuffix(filepath.Base(argv[0]), ".exe") == "ao-chat-host":
		argv = argv[1:]
	case len(argv) > 1 && argv[1] == "chat-host" && filepath.Base(argv[0]) == self:
		argv = argv[2:]
	default:
		return "", false
	}
	if len(argv) < 2 || argv[0] == "" || argv[1] != dataDir {
		return "", false
	}
	return argv[0], true
}

// stillRunning returns the providers (pid to start identity) that ids shows
// may still be running. Only an absent pid, or a known start identity that
// differs from the captured one, proves a provider exited: an identity that
// cannot be read is not proof.
func stillRunning(ids map[int]procmem.Identity, providers map[int]string) []int {
	var running []int
	for pid, start := range providers {
		if id, ok := ids[pid]; ok && (start == "" || !id.Known() || id.Start == start) {
			running = append(running, pid)
		}
	}
	slices.Sort(running)
	return running
}
