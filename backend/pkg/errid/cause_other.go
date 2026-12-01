//go:build !windows

package errid

import "syscall"

// platformCause names the shared cause of an errno only Windows has. Elsewhere
// the errno values SharedCause checks cover everything.
func platformCause(syscall.Errno) Cause { return 0 }
