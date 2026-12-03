package errid

import "syscall"

// Windows error codes that the syscall package does not map to the errno
// values SharedCause checks. Values from winerror.h.
const (
	errorWriteProtect       syscall.Errno = 19
	errorSharingViolation   syscall.Errno = 32
	errorLockViolation      syscall.Errno = 33
	errorHandleDiskFull     syscall.Errno = 39
	errorDiskFull           syscall.Errno = 112
	errorFilenameExcedRange syscall.Errno = 206
	errorSemTimeout         syscall.Errno = 121
	wsaENetUnreach          syscall.Errno = 10051
	wsaEConnReset           syscall.Errno = 10054
	wsaETimedOut            syscall.Errno = 10060
	wsaEConnRefused         syscall.Errno = 10061
	wsaEHostUnreach         syscall.Errno = 10065
	wsaEAddrInUse           syscall.Errno = 10048
)

// platformCause names the shared cause of a Windows error code, or 0.
func platformCause(errno syscall.Errno) Cause {
	switch errno {
	case errorSemTimeout, wsaETimedOut:
		return CauseTimeout
	case errorDiskFull, errorHandleDiskFull:
		return CauseDiskFull
	case errorWriteProtect:
		return CauseReadOnly
	case errorFilenameExcedRange:
		return CausePathTooLong
	case errorLockViolation:
		return CauseLocked
	case errorSharingViolation, wsaEAddrInUse:
		return CauseInUse
	case wsaENetUnreach, wsaEConnReset, wsaEConnRefused, wsaEHostUnreach:
		return CauseNetwork
	}
	return 0
}
