//go:build darwin

package procmem

import "context"

func collectPlatformGPU(ctx context.Context, run Runner) GPUSample {
	out, err := run(ctx, "ioreg", "-r", "-c", "IOAccelerator", "-d", "1")
	if err != nil {
		return GPUSample{}
	}
	util, used, ok := parseIOAccelerator(string(out))
	if !ok {
		return GPUSample{}
	}
	return GPUSample{Supported: true, UtilPercent: util, UsedBytes: used, PerProcess: map[int]ProcessGPU{}}
}
