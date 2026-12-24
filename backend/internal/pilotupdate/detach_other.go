//go:build !windows

package pilotupdate

import (
	"context"
	"os"
	"os/exec"
	"syscall"
)

// startDetached starts a program in its own session. The new program does not
// end when its parent ends.
func startDetached(exe string, args []string, dir string, env []string) (int, error) {
	cmd := exec.Command(exe, args...) //nolint:gosec // The caller names the program.
	cmd.Dir = dir
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if null, err := os.OpenFile(os.DevNull, os.O_RDWR, 0); err == nil {
		defer func() { _ = null.Close() }()
		cmd.Stdin, cmd.Stdout, cmd.Stderr = null, null, null
	}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	return pid, cmd.Process.Release()
}

// startApp starts the desktop app. Only Windows needs a fallback.
func startApp(exe string, args []string, dir string, _ map[string]string, env []string) (int, error) {
	return startDetached(exe, args, dir, env)
}

// closeProgram asks a program to end with SIGTERM. It does not force it.
func closeProgram(_ context.Context, pid int) error {
	p, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return p.Signal(syscall.SIGTERM)
}
