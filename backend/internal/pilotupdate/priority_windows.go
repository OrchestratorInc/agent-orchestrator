//go:build windows

package pilotupdate

import (
	"os/exec"
	"syscall"
)

const belowNormalPriorityClass = 0x00004000

func lowPriorityCommand(name string, args []string) (string, []string) { return name, args }

func setLowPriority(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: belowNormalPriorityClass, HideWindow: true}
}
