//go:build unix

package session

import (
	"io/fs"
	"strconv"
	"syscall"
)

// fileIdentity names the file at path: its inode. Git moves a ref by renaming
// a lock file over it, so a moved ref is a new file even where the
// filesystem's mtime is too coarse to tell two moves in one second apart.
func fileIdentity(_ string, info fs.FileInfo) (string, bool) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", false
	}
	return strconv.FormatUint(st.Ino, 36), true
}
