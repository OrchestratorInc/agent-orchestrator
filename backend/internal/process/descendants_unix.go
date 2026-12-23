//go:build !windows

package process

import (
	"context"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Descendants returns rootPID followed by all live descendant PIDs in its
// process tree, sorted and deduplicated. Returns nil if rootPID is invalid or
// not present in the current process table.
func Descendants(rootPID int) []int {
	if rootPID <= 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ps", "-eo", "pid=,ppid=").Output() //nolint:forbidigo // read-only process table snapshot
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

func collectDescendants(rootPID int, children map[int][]int) []int {
	if _, exists := children[rootPID]; !exists {
		return nil
	}
	seen := map[int]struct{}{rootPID: {}}
	queue := []int{rootPID}
	result := []int{rootPID}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, child := range children[cur] {
			if _, ok := seen[child]; ok {
				continue
			}
			seen[child] = struct{}{}
			result = append(result, child)
			queue = append(queue, child)
		}
	}
	slices.Sort(result)
	return result
}
