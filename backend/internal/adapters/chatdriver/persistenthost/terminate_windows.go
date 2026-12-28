//go:build windows

package persistenthost

import (
	"context"
	"os"
	"strconv"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// terminateChatHost ends the host and every provider descendant it owns.
func terminateChatHost(pid int) error {
	if pid <= 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	kill := aoprocess.CommandContext(ctx, "taskkill", "/PID", strconv.Itoa(pid), "/T", "/F")
	if err := kill.Run(); err != nil {
		process, findErr := os.FindProcess(pid)
		if findErr != nil {
			return findErr
		}
		return process.Kill()
	}
	return nil
}
