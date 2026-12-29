//go:build !windows

package process

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// Descendants returns rootPID followed by all live descendant PIDs in its
// process tree, sorted and deduplicated. Returns nil if rootPID is invalid,
// ctx is canceled, or rootPID is not present in the current process table.
func Descendants(ctx context.Context, rootPID int) []int {
	if rootPID <= 0 || ctx.Err() != nil {
		return nil
	}
	enumCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(enumCtx, "ps", "-eo", "pid=,ppid=").Output()
	if err != nil {
		return nil
	}
	return collectDescendants(rootPID, parseUnixProcessTable(string(out)))
}

func parseUnixProcessTable(out string) map[int][]int {
	children := make(map[int][]int)
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		pid, err1 := strconv.Atoi(fields[0])
		ppid, err2 := strconv.Atoi(fields[1])
		if err1 != nil || err2 != nil || pid <= 0 {
			continue
		}
		children[ppid] = append(children[ppid], pid)
		if _, ok := children[pid]; !ok {
			children[pid] = nil
		}
	}
	return children
}
