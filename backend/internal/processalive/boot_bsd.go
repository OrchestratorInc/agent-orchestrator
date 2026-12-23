//go:build darwin || freebsd || netbsd || openbsd || dragonfly

package processalive

import (
	"time"

	"golang.org/x/sys/unix"
)

// BootTime returns when the operating system started.
func BootTime() (time.Time, error) {
	tv, err := unix.SysctlTimeval("kern.boottime")
	if err != nil {
		return time.Time{}, err
	}
	return time.Unix(tv.Unix()), nil
}
