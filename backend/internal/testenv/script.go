package testenv

import (
	"os"
	"runtime"
	"strings"
	"testing"
)

// WriteScript writes a fake command for a test and returns its path. On
// Windows it writes cmdBody to path+".cmd", because Windows cannot run a
// POSIX shell script and finds a command on PATH only with an extension from
// PATHEXT. On other systems it writes shBody to path as an executable file.
// Line ends in cmdBody become CRLF.
func WriteScript(t testing.TB, path, shBody, cmdBody string) string {
	t.Helper()
	body := shBody
	if runtime.GOOS == "windows" {
		path += ".cmd"
		body = strings.ReplaceAll(strings.ReplaceAll(cmdBody, "\r\n", "\n"), "\n", "\r\n")
	}
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil { //nolint:gosec // A fake command must be executable.
		t.Fatal(err)
	}
	return path
}
