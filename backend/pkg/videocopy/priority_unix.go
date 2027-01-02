//go:build !windows

package videocopy

import (
	"context"
	"os/exec"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

func lowPriority(ctx context.Context, path string, args []string) *exec.Cmd {
	return process.CommandContext(ctx, "nice", append([]string{"-n", "19", path}, args...)...)
}
