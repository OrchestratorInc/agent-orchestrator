//go:build unix

package session

import (
	"io/fs"
	"strconv"
	"syscall"
)

// fileIdentity names the file behind info: its inode. Git moves a ref by
// renaming a lock file over it, so a moved ref is a new file even where the
// filesystem's mtime is too coarse to tell two moves in one second apart.
func fileIdentity(info fs.FileInfo) string {
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		return strconv.FormatUint(st.Ino, 36)
	}
	return ""
}
