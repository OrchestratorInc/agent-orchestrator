package resourcestop

import (
	"os"
	"strconv"
	"strings"
)

// oomKills counts the processes the kernel killed for memory: on the whole machine, and in AO's own memory limit when
// it runs under one, such as in a container.
func oomKills() (uint64, bool) {
	total, known := oomCount("/proc/vmstat")
	if group, err := os.ReadFile("/proc/self/cgroup"); err == nil {
		for line := range strings.Lines(string(group)) {
			path, ok := strings.CutPrefix(strings.TrimSpace(line), "0::")
			if !ok {
				continue
			}
			if n, ok := oomCount("/sys/fs/cgroup" + path + "/memory.events"); ok {
				total, known = max(total, n), true
			}
		}
	}
	return total, known
}

func oomCount(path string) (uint64, bool) {
	body, err := os.ReadFile(path) //nolint:gosec // fixed kernel files.
	if err != nil {
		return 0, false
	}
	for line := range strings.Lines(string(body)) {
		if value, ok := strings.CutPrefix(line, "oom_kill "); ok {
			n, err := strconv.ParseUint(strings.TrimSpace(value), 10, 64)
			return n, err == nil
		}
	}
	return 0, false
}
