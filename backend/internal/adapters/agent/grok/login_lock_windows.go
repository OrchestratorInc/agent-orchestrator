//go:build windows

package grok

import (
	"math"
	"os"
	"os/exec"

	"golang.org/x/sys/windows"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func lockLoginFile(file *os.File) (busy bool, err error) {
	flags := uint32(windows.LOCKFILE_EXCLUSIVE_LOCK | windows.LOCKFILE_FAIL_IMMEDIATELY)
	err = windows.LockFileEx(windows.Handle(file.Fd()), flags, 0, math.MaxUint32, math.MaxUint32, new(windows.Overlapped))
	return errors.Is(err, windows.ERROR_LOCK_VIOLATION) || errors.Is(err, windows.ERROR_IO_PENDING), err
}

func unlockLoginFile(file *os.File) error {
	return windows.UnlockFileEx(windows.Handle(file.Fd()), 0, math.MaxUint32, math.MaxUint32, new(windows.Overlapped))
}

// ShareWith does nothing: a Windows file lock belongs to one process and cannot be shared.
func (*LoginLock) ShareWith(*exec.Cmd) {}
