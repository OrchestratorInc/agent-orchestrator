//go:build windows

package telemetry

import "golang.org/x/sys/windows/registry"

// machineID returns the MachineGuid Windows writes at install time, read from
// the 64-bit registry view so a 32-bit process sees the same value.
func machineID() string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Cryptography`, registry.QUERY_VALUE|registry.WOW64_64KEY)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, err := k.GetStringValue("MachineGuid")
	if err != nil {
		return ""
	}
	return v
}
