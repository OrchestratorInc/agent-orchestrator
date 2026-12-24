//go:build !windows

package pilotupdate

import (
	"os/exec"
)

// lowPriorityCommand runs the tool under nice when nice exists.
func lowPriorityCommand(name string, args []string) (string, []string) {
	if nice, err := exec.LookPath("nice"); err == nil {
		return nice, append([]string{"-n", "10", name}, args...)
	}
	return name, args
}

func setLowPriority(*exec.Cmd) {}
