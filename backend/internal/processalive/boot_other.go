//go:build !windows && !linux && !darwin && !freebsd && !netbsd && !openbsd && !dragonfly

package processalive

import (
	"errors"
	"time"
)

// BootTime is unknown on this system. Callers treat the error as "no proof".
func BootTime() (time.Time, error) {
	return time.Time{}, errors.New("boot time is not available on this system")
}
