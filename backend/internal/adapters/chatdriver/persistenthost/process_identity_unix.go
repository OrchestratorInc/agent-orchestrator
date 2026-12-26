//go:build !windows

package persistenthost

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

// Replaced in tests.
var (
	processAlive     = processalive.Alive
	processStartTime = processalive.StartTime
)

// hostProcessAlive reports whether pid can still be the host that wrote a
// record or lock at recordedAt. A record from an earlier OS boot, or a pid
// that a process started after the record now holds, names no live host.
// When the OS cannot give a start time, a live pid stays alive: without
// proof, recovery must not take over the host.
func hostProcessAlive(pid int, recordedAt time.Time) bool {
	if recordedBeforeBoot(recordedAt) {
		return false
	}
	if !processAlive(pid) {
		return false
	}
	if recordedAt.IsZero() {
		return true
	}
	started, err := processStartTime(pid)
	if err != nil {
		return true
	}
	// Allow for whole-second start times and small clock differences.
	return !started.After(recordedAt.Add(time.Second))
}
