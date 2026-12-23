//go:build !windows

package persistenthost

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

func hostProcessAlive(pid int, _ time.Time) bool {
	return processalive.Alive(pid)
}
