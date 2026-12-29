//go:build windows

package process

import (
	"context"
	"os/exec"
	"strconv"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

func configureProcessGroup(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP
	cmd.SysProcAttr.HideWindow = true
}

const windowsTreeKillLimit = 5 * time.Second

func killProcessTree(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	proc := cmd.Process
	// taskkill runs in the background: Go starts WaitDelay only after Cancel returns.
	releaseTreeKill(func() error { return taskkillTree(pid) }, func() { _ = proc.Kill() }, windowsTreeKillLimit)
	return nil
}

func taskkillTree(pid int) error {
	ctx, cancel := context.WithTimeout(context.Background(), windowsTreeKillLimit)
	defer cancel()
	kill := exec.CommandContext(ctx, "taskkill", "/PID", strconv.Itoa(pid), "/T", "/F")
	kill.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW, HideWindow: true}
	return kill.Run()
}

func terminateProcessTree(cmd *exec.Cmd, _ time.Duration) error { return killProcessTree(cmd) }

// cleanupProcessTree is a no-op on Windows: taskkill /T finds children through
// their live parent, and after the parent exited the PID may already belong to
// another process, so there is no safe tree left to kill.
func cleanupProcessTree(*exec.Cmd) error {
	return nil
}
