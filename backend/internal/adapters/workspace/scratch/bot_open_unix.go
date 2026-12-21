//go:build unix

package scratch

import "syscall"

const botFileOpenFlags = syscall.O_NONBLOCK | syscall.O_NOFOLLOW
