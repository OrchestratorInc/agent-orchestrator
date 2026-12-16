//go:build !windows

package process

import "golang.org/x/sys/unix"

// LeadsSession reports whether pid leads its terminal session, as the shell a
// terminal was opened with does.
func LeadsSession(pid int) bool {
	sid, err := unix.Getsid(pid)
	return err == nil && sid == pid
}
