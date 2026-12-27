package desktopauth

import "golang.org/x/sys/unix"

func peerMatches(fd uintptr, uid int) bool {
	cred, err := unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	return err == nil && int64(cred.Uid) == int64(uid)
}
