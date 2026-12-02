package errid

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
)

func TestForCause(t *testing.T) {
	place := Causes{0: "1999000100", CauseTimeout: "1999000101", 20: "1999000120"}
	for cause, want := range map[Cause]ID{0: "1999000100", CauseTimeout: "1999000101", 20: "1999000120", CauseDiskFull: "1999000100", 21: "1999000100"} {
		if got := ForCause(place, cause); got != want {
			t.Errorf("ForCause(%d) = %s, want %s", cause, got, want)
		}
	}
}

func TestSharedCause(t *testing.T) {
	pathErr := func(errno error) error { return &fs.PathError{Op: "open", Path: "/x", Err: errno} }
	_, notFound := os.Stat(filepath.Join(t.TempDir(), "missing"))
	existing := t.TempDir()
	existsErr := os.Mkdir(existing, 0o700)
	_, lookErr := exec.LookPath("ao-errid-test-no-such-binary")
	for name, tc := range map[string]struct {
		err  error
		want Cause
	}{
		"nil":                       {nil, 0},
		"plain text":                {errors.New("no space left on device"), 0},
		"cancelled":                 {fmt.Errorf("start: %w", context.Canceled), CauseCancelled},
		"deadline":                  {fmt.Errorf("start: %w", context.DeadlineExceeded), CauseTimeout},
		"cancel beats disk":         {errors.Join(context.Canceled, pathErr(syscall.ENOSPC)), CauseCancelled},
		"os deadline":               {os.ErrDeadlineExceeded, CauseTimeout},
		"net timeout":               {&net.OpError{Op: "dial", Err: &timeoutErr{}}, CauseTimeout},
		"disk full":                 {pathErr(syscall.ENOSPC), CauseDiskFull},
		"quota":                     {pathErr(syscall.EDQUOT), CauseDiskFull},
		"read only":                 {pathErr(syscall.EROFS), CauseReadOnly},
		"permission":                {pathErr(syscall.EACCES), CausePermissionDenied},
		"not permitted":             {pathErr(syscall.EPERM), CausePermissionDenied},
		"path too long":             {pathErr(syscall.ENAMETOOLONG), CausePathTooLong},
		"binary missing":            {lookErr, CauseBinaryMissing},
		"busy":                      {pathErr(syscall.EBUSY), CauseInUse},
		"port in use":               {&net.OpError{Op: "listen", Err: os.NewSyscallError("bind", syscall.EADDRINUSE)}, CauseInUse},
		"exists":                    {existsErr, CauseAlreadyExists},
		"not found":                 {notFound, CauseNotFound},
		"connection refused":        {&net.OpError{Op: "dial", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}, CauseNetwork},
		"dns":                       {&net.DNSError{Err: "no such host", Name: "x.invalid"}, CauseNetwork},
		"binary before not found":   {errors.Join(lookErr, notFound), CauseBinaryMissing},
		"exit error with no state":  {&exec.ExitError{}, 0},
		"would block is no timeout": {pathErr(syscall.EAGAIN), 0},
		"nested dns timeout":        {&net.OpError{Op: "dial", Err: fmt.Errorf("lookup: %w", &net.DNSError{Err: "timeout", IsTimeout: true})}, CauseTimeout},
	} {
		if got := SharedCause(tc.err); got != tc.want {
			t.Errorf("%s: SharedCause(%v) = %d, want %d", name, tc.err, got, tc.want)
		}
	}
}

func TestSharedCauseOfChildProcesses(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses sh")
	}
	exitErr := exec.Command("sh", "-c", "exit 3").Run()
	if got := SharedCause(fmt.Errorf("git: %w", exitErr)); got != CauseExitedNonZero {
		t.Errorf("exit 3: SharedCause = %d, want %d", got, CauseExitedNonZero)
	}
	killErr := exec.Command("sh", "-c", "kill -9 $$").Run()
	if got := SharedCause(killErr); got != CauseKilled {
		t.Errorf("kill -9: SharedCause(%v) = %d, want %d", killErr, got, CauseKilled)
	}
}

type timeoutErr struct{}

func (*timeoutErr) Error() string { return "i/o timeout" }
func (*timeoutErr) Timeout() bool { return true }
