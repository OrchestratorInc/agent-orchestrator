package usage

import (
	"encoding/json"
	"runtime"
)

// testRepo is an absolute repository path on every platform. The collector
// refuses a transcript whose working directory is not absolute, and a POSIX
// path such as /repo is not absolute on Windows.
var testRepo = func() string {
	if runtime.GOOS == "windows" {
		return `C:\repo`
	}
	return "/repo"
}()

// jsonString returns s as the inside of a JSON string. A Windows path has
// backslashes, which JSON must escape.
func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b[1 : len(b)-1])
}
