//go:build !windows && !linux

package processalive

import "time"

// StartTime returns when the live process pid started, to one second. It lets
// a caller tell the process that wrote a record from a later process that
// reuses its pid.
func StartTime(pid int) (time.Time, error) {
	return psStartTime(pid)
}
