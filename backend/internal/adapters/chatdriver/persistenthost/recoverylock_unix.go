//go:build !windows

package persistenthost

import (
	"os"
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func tryLockRecoveryFile(f *os.File) (bool, error) {
	err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return false, nil
	}
	return false, err
}

func unlockRecoveryFile(f *os.File) {
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
}
