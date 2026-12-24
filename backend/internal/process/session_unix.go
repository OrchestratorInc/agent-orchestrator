//go:build !windows

package process

import "golang.org/x/sys/unix"

// LeadsSession is true for the shell a terminal was opened with.
func LeadsSession(pid int) bool {
	sid, err := unix.Getsid(pid)
	return err == nil && sid == pid
}
