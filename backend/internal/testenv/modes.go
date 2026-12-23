package testenv

import (
	"runtime"
	"testing"
)

// RequireUnixModes skips the test on Windows. A Windows file has no POSIX
// permission bits: Go reports 0666 for every writable file. The product protects
// a private file there with an ACL, and this test cannot check an ACL. Linux and
// macOS still run the test.
func RequireUnixModes(t testing.TB) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Windows files have no POSIX permission bits")
	}
}

// HasUnixModes reports whether files on this system have POSIX permission bits.
// Use it to check a mode only where one exists, and keep the rest of the test
// running on Windows. It is false only on Windows.
func HasUnixModes() bool {
	return runtime.GOOS != "windows"
}
