//go:build windows

package datadirlock

import (
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"golang.org/x/sys/windows"
)

// lockOffset places the one locked byte past the PID text. Windows range locks
// are mandatory, so locking byte 0 would stop a contender from reading the
// holder's PID for its error message. Locking beyond EOF is allowed.
const lockOffset = 1 << 30

// tryLock takes a non-blocking exclusive lock via
// LockFileEx(LOCKFILE_EXCLUSIVE_LOCK|LOCKFILE_FAIL_IMMEDIATELY). Windows drops
// the lock when the owning process's handle is closed on exit, so a crashed
// holder does not wedge the data directory.
func tryLock(file *os.File) error {
	return lock(file, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY)
}

// waitLock is tryLock that sleeps until the holder lets go.
func waitLock(file *os.File) error {
	return lock(file, windows.LOCKFILE_EXCLUSIVE_LOCK)
}

func lock(file *os.File, flags uint32) error {
	ol := &windows.Overlapped{Offset: lockOffset}
	return lockError(windows.LockFileEx(windows.Handle(file.Fd()), flags, 0, 1, 0, ol))
}

// lockError maps LockFileEx's result: ERROR_LOCK_VIOLATION means another process
// holds the lock, and ERROR_NOT_SUPPORTED or ERROR_INVALID_FUNCTION means the
// file system (some network redirectors) cannot lock.
func lockError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, windows.ERROR_LOCK_VIOLATION) || errors.Is(err, windows.ERROR_IO_PENDING):
		return ErrLocked
	case errors.Is(err, windows.ERROR_NOT_SUPPORTED) || errors.Is(err, windows.ERROR_INVALID_FUNCTION):
		return errors.Errorf("%w: %w", ErrUnsupported, err)
	}
	return err
}

func unlock(file *os.File) error {
	ol := &windows.Overlapped{Offset: lockOffset}
	return windows.UnlockFileEx(windows.Handle(file.Fd()), 0, 1, 0, ol)
}
