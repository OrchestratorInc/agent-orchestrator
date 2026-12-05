//go:build darwin

package telemetry

import (
	"context"
	"os/exec"
	"time"
)

// machineID returns the hardware UUID (IOPlatformUUID), or "" when ioreg is
// unavailable.
func machineID() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice").Output()
	if err != nil {
		return ""
	}
	return parseIOPlatformUUID(string(out))
}
