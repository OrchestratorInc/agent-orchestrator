//go:build !windows

package sessionmanager

import (
	"os"

	"golang.org/x/sys/unix"
)

func openForkFileAt(parent *os.File, name string) *os.File {
	fd, err := unix.Openat(int(parent.Fd()), name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NOCTTY, 0)
	if err != nil {
		return nil
	}
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG || unix.SetNonblock(fd, false) != nil {
		_ = unix.Close(fd)
		return nil
	}
	return os.NewFile(uintptr(fd), name)
}

func removeForkClaimDir(parent *os.File, name string) {
	_ = unix.Unlinkat(int(parent.Fd()), name, unix.AT_REMOVEDIR)
}
