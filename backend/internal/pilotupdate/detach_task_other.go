//go:build !windows

package pilotupdate

// DeleteScheduledTask exists on Windows only.
func DeleteScheduledTask(string) error { return errorf("scheduled tasks exist on Windows only") }
