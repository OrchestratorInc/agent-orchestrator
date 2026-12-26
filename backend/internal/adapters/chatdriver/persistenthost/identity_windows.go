//go:build windows

package persistenthost

import (
	"time"

	"golang.org/x/sys/windows"
)

// processIdentitySkew covers only the gap between process creation and the
// descriptor write. GetProcessTimes is exact, so a recycled pid is rejected
// almost immediately.
const processIdentitySkew = time.Second

// processStartedAt returns when pid was created. A handle to the process is
// opened once; a failed open is an unverifiable identity, never a match.
func processStartedAt(pid int) (time.Time, bool) {
	if pid <= 0 {
		return time.Time{}, false
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return time.Time{}, false
	}
	defer windows.CloseHandle(handle)
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		return time.Time{}, false
	}
	return time.Unix(0, creation.Nanoseconds()).UTC(), true
}
