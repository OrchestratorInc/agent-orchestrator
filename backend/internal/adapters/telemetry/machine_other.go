//go:build !darwin && !windows

package telemetry

import (
	"os"
	"strings"
)

// machineID returns the systemd/D-Bus machine ID, or "" when neither file
// exists (some minimal containers) or systemd says this is a container.
func machineID() string {
	if inSystemdContainer(os.ReadFile) {
		return ""
	}
	for _, path := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		if b, err := os.ReadFile(path); err == nil {
			if id := strings.TrimSpace(string(b)); id != "" {
				return id
			}
		}
	}
	return ""
}

// inSystemdContainer reports whether /run/systemd/container names a container
// manager (lxc, systemd-nspawn, ...). It catches containers whose daemon runs
// as a service without the `container` env var, so the image's baked-in
// machine ID is not reported. WSL is a real machine for this purpose. Only the
// hash looks at it; is_container is unchanged.
func inSystemdContainer(read func(string) ([]byte, error)) bool {
	b, err := read("/run/systemd/container")
	if err != nil {
		return false
	}
	kind := strings.TrimSpace(string(b))
	return kind != "" && kind != "wsl"
}
