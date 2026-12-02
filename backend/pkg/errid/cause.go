package errid

import (
	"context"
	"errors"
	"io/fs"
	"net"
	"net/url"
	"os"
	"os/exec"
	"reflect"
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
// PathTooLong, BinaryMissing, DataCorrupt, Locked, InUse, AlreadyExists,
// NotFound, NotSignedIn, RateLimited, Network, ExitedNonZero
// (docs/error-ids.md). A SQLite driver error counts by its result code.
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
	is := func(targets ...error) bool {
		for _, target := range targets {
			if errors.Is(err, target) {
				return true
			}
		}
		return false
	}
	// Every Windows code in the tree counts, not only the first errors.As finds.
	platform := func(c Cause) bool {
		return anyInTree(err, func(e error) bool {
			errno, ok := e.(syscall.Errno) //nolint:errorlint // one tree node; anyInTree walks the tree
			return ok && platformCause(errno) == c
		})
	}
	store := sqliteResult(err)
	switch {
	case is(context.Canceled):
		return CauseCancelled
	case is(context.DeadlineExceeded, os.ErrDeadlineExceeded, syscall.ETIMEDOUT) || isNetTimeout(err) || platform(CauseTimeout):
		return CauseTimeout
	case exited && !exitErr.Exited():
		return CauseKilled
	case is(syscall.ENOSPC, syscall.EDQUOT) || platform(CauseDiskFull) || store == sqliteFull:
		return CauseDiskFull
	case is(syscall.EROFS) || platform(CauseReadOnly) || store == sqliteReadOnly:
		return CauseReadOnly
	case is(os.ErrPermission) || store == sqlitePerm || store == sqliteAuth:
		return CausePermissionDenied
	case is(syscall.ENAMETOOLONG) || platform(CausePathTooLong):
		return CausePathTooLong
	case is(exec.ErrNotFound):
		return CauseBinaryMissing
	case store == sqliteCorrupt || store == sqliteNotADB:
		return CauseDataCorrupt
	case platform(CauseLocked) || store == sqliteBusy || store == sqliteLocked:
		return CauseLocked
	case is(syscall.EBUSY, syscall.EADDRINUSE) || platform(CauseInUse):
		return CauseInUse
	case is(os.ErrExist):
		return CauseAlreadyExists
	case is(os.ErrNotExist) || store == sqliteCantOpen:
		return CauseNotFound
	case is(syscall.ECONNREFUSED, syscall.ECONNRESET, syscall.ENETUNREACH, syscall.EHOSTUNREACH) || isNetError(err) || platform(CauseNetwork):
		return CauseNetwork
	case exited && exitErr.ExitCode() != 0:
		return CauseExitedNonZero
	}
	return 0
}

// isNetTimeout reports a node anywhere in the tree that says it timed out. A
// raw errno (EAGAIN reports Timeout too) and wrappers that only forward their
// inner error's answer are skipped: their inner error is checked on its own.
func isNetTimeout(err error) bool {
	return anyInTree(err, func(e error) bool {
		switch e.(type) { //nolint:errorlint // one tree node; anyInTree walks the tree
		case syscall.Errno, *fs.PathError, *os.SyscallError, *os.LinkError, *net.OpError, *url.Error:
			return false
		}
		timeout, ok := e.(interface{ Timeout() bool }) //nolint:errorlint // one tree node
		return ok && timeout.Timeout()
	})
}

// anyInTree reports whether match holds for err or any error it wraps, through
// both single and multiple (errors.Join, several %w) wrapping.
func anyInTree(err error, match func(error) bool) bool {
	if err == nil {
		return false
	}
	if match(err) {
		return true
	}
	switch parent := err.(type) { //nolint:errorlint // walking the tree by hand is the point
	case interface{ Unwrap() error }:
		return anyInTree(parent.Unwrap(), match)
	case interface{ Unwrap() []error }:
		for _, child := range parent.Unwrap() {
			if anyInTree(child, match) {
				return true
			}
		}
	}
	return false
}

// SQLite primary result codes (sqlite.org/rescode.html). Extended codes carry
// one of these in their low byte.
const (
	sqlitePerm     = 3
	sqliteBusy     = 5
	sqliteLocked   = 6
	sqliteReadOnly = 8
	sqliteCorrupt  = 11
	sqliteFull     = 13
	sqliteCantOpen = 14
	sqliteAuth     = 23
	sqliteNotADB   = 26
)

// sqliteResult is the primary result code of a SQLite driver error in err's
// tree, or 0. The driver's error carries no errno, so its code is the only
// fact. It is matched by type name and its Code method, so this public package
// does not import the driver.
func sqliteResult(err error) int {
	code := 0
	anyInTree(err, func(e error) bool {
		coder, ok := e.(interface{ Code() int }) //nolint:errorlint // one tree node; anyInTree walks the tree
		if !ok || reflect.TypeOf(e).String() != "*sqlite.Error" {
			return false
		}
		code = coder.Code() & 0xff
		return true
	})
	return code
}

func isNetError(err error) bool {
	var dnsErr *net.DNSError
	var opErr *net.OpError
	return errors.As(err, &dnsErr) || errors.As(err, &opErr)
}
