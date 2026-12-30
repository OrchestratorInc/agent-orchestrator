//go:build !windows

package grok

import (
	"os"
	"os/exec"

	"golang.org/x/sys/unix"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func lockLoginFile(file *os.File) (busy bool, err error) {
	err = unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	return errors.Is(err, unix.EWOULDBLOCK), err
}

func unlockLoginFile(file *os.File) error {
	return unix.Flock(int(file.Fd()), unix.LOCK_UN)
}

// ShareWith keeps the login locked until cmd exits, even if this process dies first.
func (l *LoginLock) ShareWith(cmd *exec.Cmd) {
	cmd.ExtraFiles = append(cmd.ExtraFiles, l.file)
}
