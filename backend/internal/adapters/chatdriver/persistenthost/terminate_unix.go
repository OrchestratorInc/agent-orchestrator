//go:build !windows

package persistenthost

import (
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// terminateChatHost ends the host and the provider tree it started. The
// provider runs in a process group of its own, so the host's group alone would
// leave it behind; descendants are terminated first, deepest last.
func terminateChatHost(pid int) error {
	if pid <= 0 {
		return nil
	}
	descendants := processDescendants(pid)
	for i := len(descendants) - 1; i >= 0; i-- {
		child := descendants[i]
		if pgid, err := syscall.Getpgid(child); err == nil && pgid == child {
			if err := aoprocess.TerminateGroup(child, 2*time.Second); err != nil {
				return err
			}
			continue
		}
		if err := syscall.Kill(child, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
			return err
		}
	}
	if pgid, err := syscall.Getpgid(pid); err == nil && pgid == pid {
		return aoprocess.TerminateGroup(pid, 2*time.Second)
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}

// processDescendants lists pid's live descendants, parents before children.
func processDescendants(pid int) []int {
	out, err := aoprocess.Command("ps", "-eo", "pid=,ppid=").Output()
	if err != nil {
		return nil
	}
	children := make(map[int][]int)
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			continue
		}
		child, childErr := strconv.Atoi(fields[0])
		parent, parentErr := strconv.Atoi(fields[1])
		if childErr != nil || parentErr != nil {
			continue
		}
		children[parent] = append(children[parent], child)
	}
	var descendants []int
	queue := []int{pid}
	for len(queue) > 0 {
		current := queue[0]
		queue = queue[1:]
		for _, child := range children[current] {
			descendants = append(descendants, child)
			queue = append(queue, child)
		}
	}
	return descendants
}
