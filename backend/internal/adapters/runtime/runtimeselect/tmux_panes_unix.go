//go:build !windows

package runtimeselect

import (
	"context"
	"log/slog"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// StopTmuxPanes stops agents and shells that an older version left running in
// tmux for dataDir. Nothing can show or stop them now, and a resumed session
// would put a second agent in the same worktree.
func StopTmuxPanes(ctx context.Context, dataDir string, log *slog.Logger) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := process.CommandContext(ctx, "ps", "-axww", "-o", "pid=,pgid=,args=").Output()
	if err != nil {
		log.Warn("could not look for sessions left in tmux", "err", err)
		return
	}
	var wg sync.WaitGroup
	for _, pid := range tmuxPanePIDs(string(out), dataDir) {
		wg.Go(func() {
			err := process.TerminateGroup(pid, 3*time.Second)
			log.Info("stopped a session an older version left in tmux", "pid", pid, "err", err)
		})
	}
	wg.Wait()
}

// tmuxPanePIDs finds the shells tmux ran launches in. A pane's shell leads its
// own process group, and its command starts in this data dir, or loads or
// exports this data dir's launch environment.
func tmuxPanePIDs(ps, dataDir string) []int {
	var pids []int
	for line := range strings.Lines(ps) {
		fields := strings.Fields(line)
		if len(fields) < 6 || fields[0] != fields[1] || fields[3] != "-c" || fields[4] != "cd" {
			continue
		}
		if !strings.HasPrefix(fields[5], "'"+dataDir+"/") &&
			!strings.Contains(line, " . '"+filepath.Join(dataDir, "runtime-env", "launch-")) &&
			!strings.Contains(line, "; export AO_DATA_DIR='"+dataDir+"'; ") {
			continue
		}
		if pid, err := strconv.Atoi(fields[0]); err == nil {
			pids = append(pids, pid)
		}
	}
	return pids
}
