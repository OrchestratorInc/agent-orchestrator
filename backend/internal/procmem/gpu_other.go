//go:build !darwin && !linux && !windows

package procmem

import "context"

func collectPlatformGPU(context.Context, Runner) GPUSample {
	return GPUSample{}
}
