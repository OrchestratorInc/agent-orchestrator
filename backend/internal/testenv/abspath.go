package testenv

import (
	"path/filepath"
	"runtime"
)

// AbsPath turns a POSIX absolute path such as /opt/tool into an absolute path
// on this system. On Windows, /opt/tool is not absolute, because it has no
// drive, so AbsPath returns C:\opt\tool. On other systems it returns the path
// unchanged. Use it for fixture paths that the product checks with
// filepath.IsAbs but never opens.
func AbsPath(posix string) string {
	if runtime.GOOS == "windows" {
		return `C:` + filepath.FromSlash(posix)
	}
	return posix
}
