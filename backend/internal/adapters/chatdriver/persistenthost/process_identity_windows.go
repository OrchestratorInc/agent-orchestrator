//go:build windows

package persistenthost

import (
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
	"golang.org/x/sys/windows"
)

// A PID can refer to a different process after Windows restarts a program.
// A record from an earlier OS boot never names a live host.
func hostProcessAlive(pid int, recordedAt time.Time) bool {
	if recordedBeforeBoot(recordedAt) {
		return false
	}
	if !processalive.Alive(pid) {
		return false
	}
	if !recordedAt.IsZero() {
		handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
		if err == nil {
			defer windows.CloseHandle(handle)
			var creation, exit, kernel, user windows.Filetime
			if windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user) == nil {
				// Allow for small clock differences between the two records.
				return !time.Unix(0, creation.Nanoseconds()).After(recordedAt.Add(time.Second))
			}
		}
	}
	// Protected Windows services can deny access to their creation times.
	// A service host cannot be the AO executable installed as ao.exe.
	executable, err := os.Executable()
	if err == nil && strings.EqualFold(filepath.Base(executable), "ao.exe") {
		return !isWindowsServiceHost(pid)
	}
	return true
}

func isWindowsServiceHost(pid int) bool {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err := windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if int(entry.ProcessID) == pid {
			return strings.EqualFold(windows.UTF16ToString(entry.ExeFile[:]), "svchost.exe")
		}
	}
	return false
}
