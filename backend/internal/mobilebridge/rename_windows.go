package mobilebridge

import (
	"errors"
	"os"
	"syscall"
	"time"
)

const (
	errorAccessDenied     = syscall.Errno(5)
	errorSharingViolation = syscall.Errno(32)
	errorLockViolation    = syscall.Errno(33)
)

// replaceFile moves oldPath over newPath. Windows refuses the move while another
// reader has newPath open, because Go opens files without the delete share.
// A status read in the daemon is such a reader and lasts for a moment only. So
// the move is tried again for a short time when the error is a sharing error.
func replaceFile(oldPath, newPath string) error {
	delay := time.Millisecond
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := os.Rename(oldPath, newPath)
		if err == nil || !isSharingError(err) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(delay)
		if delay < 50*time.Millisecond {
			delay *= 2
		}
	}
}

func isSharingError(err error) bool {
	return errors.Is(err, errorAccessDenied) || errors.Is(err, errorSharingViolation) || errors.Is(err, errorLockViolation)
}
