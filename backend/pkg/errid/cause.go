package errid

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"syscall"
)

// Cause is the last two digits of an ID: why the place failed. 0 means the
// cause is unknown. 1 to 19 are the shared causes (CauseTimeout and the rest),
// the same in every area; 20 to 98 belong to one area. All are generated from
// the registry.
type Cause int

// Causes is a place's cause table, generated from the registry: the place's ID
// for each cause it lists, and its 00 ID under 0.
type Causes map[Cause]ID

// ForCause returns the place's ID for cause, or the place's 00 ID when the
// place does not list that cause. Every ID it returns is a registered one.
func ForCause(place Causes, cause Cause) ID {
	if id, ok := place[cause]; ok {
		return id
	}
	return place[0]
}

// SharedCause names the shared cause behind err, from typed errors only, or
// returns 0. When err matches several, the first in this order wins:
// Cancelled, Timeout, Killed, DiskFull, ReadOnly, PermissionDenied,
// PathTooLong, BinaryMissing, Locked, InUse, AlreadyExists, NotFound,
// NotSignedIn, RateLimited, Network, ExitedNonZero (docs/error-ids.md).
//
// Message text is never read: a caller whose errors lost their type (git
// output, a child's stderr) matches the text itself. NotSignedIn and
// RateLimited have no standard-library type, so the place that sees the 401,
// the 429 or its own sentinel names them; SharedCause never returns them.
func SharedCause(err error) Cause {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	// An ExitError with no ProcessState (built by hand) has no exit facts.
	exited := errors.As(err, &exitErr) && exitErr.ProcessState != nil
	var errno syscall.Errno
	hasErrno := errors.As(err, &errno)
	is := func(targets ...error) bool {
		for _, target := range targets {
			if errors.Is(err, target) {
				return true
			}
		}
		return false
	}
	platform := func(c Cause) bool { return hasErrno && platformCause(errno) == c }
	switch {
	case is(context.Canceled):
		return CauseCancelled
	case is(context.DeadlineExceeded, os.ErrDeadlineExceeded, syscall.ETIMEDOUT) || isNetTimeout(err) || platform(CauseTimeout):
		return CauseTimeout
	case exited && !exitErr.Exited():
		return CauseKilled
	case is(syscall.ENOSPC, syscall.EDQUOT) || platform(CauseDiskFull):
		return CauseDiskFull
	case is(syscall.EROFS) || platform(CauseReadOnly):
		return CauseReadOnly
	case is(os.ErrPermission):
		return CausePermissionDenied
	case is(syscall.ENAMETOOLONG) || platform(CausePathTooLong):
		return CausePathTooLong
	case is(exec.ErrNotFound):
		return CauseBinaryMissing
	case platform(CauseLocked):
		return CauseLocked
	case is(syscall.EBUSY, syscall.EADDRINUSE) || platform(CauseInUse):
		return CauseInUse
	case is(os.ErrExist):
		return CauseAlreadyExists
	case is(os.ErrNotExist):
		return CauseNotFound
	case is(syscall.ECONNREFUSED, syscall.ECONNRESET, syscall.ENETUNREACH, syscall.EHOSTUNREACH) || isNetError(err) || platform(CauseNetwork):
		return CauseNetwork
	case exited && exitErr.ExitCode() != 0:
		return CauseExitedNonZero
	}
	return 0
}

func isNetTimeout(err error) bool {
	var timeout interface{ Timeout() bool }
	return errors.As(err, &timeout) && timeout.Timeout()
}

func isNetError(err error) bool {
	var dnsErr *net.DNSError
	var opErr *net.OpError
	return errors.As(err, &dnsErr) || errors.As(err, &opErr)
}
