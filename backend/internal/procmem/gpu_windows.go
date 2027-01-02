//go:build windows

package procmem

import (
	"context"
	"os/exec"

	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

func execRunner(ctx context.Context, name string, args ...string) ([]byte, error) {
	return aoprocess.CommandContext(ctx, name, args...).Output()
}

func collectPlatformGPU(ctx context.Context, run Runner) GPUSample {
	return collectNvidia(ctx, run, exec.LookPath)
}
