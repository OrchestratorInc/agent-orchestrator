//go:build linux

package processalive

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

// userHZ is the fixed clock-tick rate of times in /proc (USER_HZ).
const userHZ = 100

// StartTime returns when the live process pid started. It lets a caller tell
// the process that wrote a record from a later process that reuses its pid.
// It reads /proc, which has no time-zone ambiguity, and uses ps when /proc
// cannot answer.
func StartTime(pid int) (time.Time, error) {
	if pid <= 0 {
		return time.Time{}, errors.New("invalid pid")
	}
	stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return psStartTime(pid)
	}
	ticks, err := parseProcStartTicks(string(stat))
	if err != nil {
		return psStartTime(pid)
	}
	boot, err := BootTime()
	if err != nil {
		return psStartTime(pid)
	}
	return boot.Add(time.Duration(ticks) * time.Second / userHZ), nil
}

// parseProcStartTicks reads field 22 (starttime) of /proc/<pid>/stat. The
// command name (field 2) can hold spaces and parentheses, so fields are
// counted after its last ')'.
func parseProcStartTicks(stat string) (uint64, error) {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return 0, errors.New("unexpected /proc stat format")
	}
	fields := strings.Fields(stat[end+1:])
	// fields[0] is field 3 (state), so field 22 is fields[19].
	if len(fields) < 20 {
		return 0, errors.New("unexpected /proc stat format")
	}
	return strconv.ParseUint(fields[19], 10, 64)
}
