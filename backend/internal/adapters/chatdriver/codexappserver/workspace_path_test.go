package codexappserver

import "runtime"

// testWorkspace is an absolute workspace path on every platform. The driver
// refuses a path that is not absolute, and the POSIX path /tmp/ws is not absolute on Windows.
var testWorkspace = func() string {
	if runtime.GOOS == "windows" {
		return `C:\tmp\ws`
	}
	return "/tmp/ws"
}()
