//go:build darwin

package dirseed

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// CloneTree clones a whole directory tree with one APFS clonefile call.
func CloneTree(src, dst string) error {
	err := unix.Clonefile(src, dst, unix.CLONE_NOFOLLOW)
	if err == unix.ENOTSUP || err == unix.EXDEV {
		return ErrCloneUnsupported
	}
	return err
}

func CloneFile(src *os.File, dst *os.Root, path string) bool {
	fd := int(src.Fd())
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Mode&0o7022 != 0 || stat.Flags != 0 {
		return false
	}
	if n, err := unix.Flistxattr(fd, nil); err != nil || n != 0 {
		return false
	}
	parent, err := dst.Open(filepath.Dir(path))
	if err != nil {
		return false
	}
	defer parent.Close()
	return unix.Fclonefileat(fd, int(parent.Fd()), filepath.Base(path), unix.CLONE_NOOWNERCOPY) == nil
}
