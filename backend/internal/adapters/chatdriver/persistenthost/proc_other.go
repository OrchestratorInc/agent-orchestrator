//go:build !darwin && !windows

package persistenthost

import (
	"os"
	"strconv"
	"strings"
)

// processes lists the process table from /proc, as ps does, so an install
// without ps (no procps package) can still find its chat hosts.
func processes() ([]process, error) {
	raw, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return nil, err
	}
	seconds, _, _ := strings.Cut(string(raw), " ")
	uptime, err := strconv.ParseFloat(seconds, 64)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var procs []process
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile("/proc/" + entry.Name() + "/stat")
		if err != nil {
			continue // The process exited after /proc was listed.
		}
		if p, ok := parseProcStat(pid, stat, uptime); ok {
			procs = append(procs, p)
		}
	}
	return procs, nil
}

// processArgs reads pid's arguments with their boundaries.
func processArgs(pid int) ([]string, error) {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil {
		return nil, err
	}
	return strings.Split(strings.TrimSuffix(string(b), "\x00"), "\x00"), nil
}
