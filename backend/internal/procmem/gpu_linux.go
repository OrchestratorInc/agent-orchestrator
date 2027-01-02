//go:build linux

package procmem

import (
	"context"
	"os/exec"
)

func collectPlatformGPU(ctx context.Context, run Runner) GPUSample {
	return collectNvidia(ctx, run, exec.LookPath)
}
