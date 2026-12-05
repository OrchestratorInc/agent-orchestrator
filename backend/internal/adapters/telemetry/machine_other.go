//go:build !darwin && !windows

package telemetry

import (
	"os"
	"strings"
)

// machineID returns the systemd/D-Bus machine ID, or "" when neither file
// exists (some minimal containers).
func machineID() string {
	for _, path := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		if b, err := os.ReadFile(path); err == nil {
			if id := strings.TrimSpace(string(b)); id != "" {
				return id
			}
		}
	}
	return ""
}
