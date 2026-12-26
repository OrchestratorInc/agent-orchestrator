package sessionimport

import (
	"runtime"
	"strings"
)

// workRepo is an absolute repository path on every platform. The importer
// refuses a transcript whose working directory is not absolute, and a POSIX
// path such as /work/repo is not absolute on Windows.
var workRepo = func() string {
	if runtime.GOOS == "windows" {
		return `C:\work\repo`
	}
	return "/work/repo"
}()

// workRepoJSON is workRepo as the inside of a JSON string.
var workRepoJSON = strings.ReplaceAll(workRepo, `\`, `\\`)
