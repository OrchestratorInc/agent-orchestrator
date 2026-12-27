//go:build !windows

package agentexit

import (
	"os/exec"
	"syscall"
)

func exitSignal(exit *exec.ExitError) int {
	if status, ok := exit.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return int(status.Signal())
	}
	return 0
}
