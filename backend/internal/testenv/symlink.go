package testenv

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
)

// errPrivilegeNotHeld is the Windows error for a process that may not create
// symbolic links. A user gets that right with Developer Mode or an admin shell.
const errPrivilegeNotHeld = syscall.Errno(1314)

// RequireSymlink skips the test when this user cannot make symbolic links. That
// happens only on Windows, and only for the error "privilege not held". On
// every other system, and for every other error, the test still runs.
func RequireSymlink(t testing.TB) {
	t.Helper()
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	if err := os.WriteFile(target, nil, 0o600); err != nil {
		return
	}
	err := os.Symlink(target, filepath.Join(dir, "link"))
	if err != nil && runtime.GOOS == "windows" && errors.Is(err, errPrivilegeNotHeld) {
		t.Skipf("Windows does not allow this user to make symbolic links: %v", err)
	}
}
