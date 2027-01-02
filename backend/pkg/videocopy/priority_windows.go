//go:build windows

package videocopy

import (
	"context"
	"os/exec"

	"golang.org/x/sys/windows"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

func lowPriority(ctx context.Context, path string, args []string) *exec.Cmd {
	cmd := process.CommandContext(ctx, path, args...)
	cmd.SysProcAttr.CreationFlags |= windows.IDLE_PRIORITY_CLASS
	return cmd
}
