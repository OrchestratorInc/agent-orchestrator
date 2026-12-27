//go:build !windows && !darwin

package process

import (
	"os"
	"strconv"
)

// Inspect returns the arguments and environment a running process was started with.
func Inspect(pid int) (args, environ []string, ok bool) {
	dir := "/proc/" + strconv.Itoa(pid)
	argv, argvErr := os.ReadFile(dir + "/cmdline")
	env, envErr := os.ReadFile(dir + "/environ")
	if argvErr != nil || envErr != nil {
		return nil, nil, false
	}
	return nulFields(argv), nulFields(env), true
}
