package desktopauth

import "golang.org/x/sys/unix"

func peerMatches(fd uintptr, uid int) bool {
	cred, err := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	return err == nil && int64(cred.Uid) == int64(uid)
}
