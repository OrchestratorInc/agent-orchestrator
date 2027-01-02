//go:build darwin

package procmem

import (
	"unsafe"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"golang.org/x/sys/unix"
)

// PROC_INFO_CALL_PIDRUSAGE (xnu bsd/sys/proc_info_private.h) and RUSAGE_INFO_V0 (<sys/resource.h>).
const (
	procInfoCallPIDRusage = 9
	rusageInfoFlavorV0    = 0
)

// rusageInfoV0 mirrors struct rusage_info_v0 from <sys/resource.h>.
type rusageInfoV0 struct {
	UUID             [16]byte
	UserTime         uint64
	SystemTime       uint64
	PkgIdleWkups     uint64
	InterruptWkups   uint64
	Pageins          uint64
	WiredSize        uint64
	ResidentSize     uint64
	PhysFootprint    uint64
	ProcStartAbstime uint64
	ProcExitAbstime  uint64
}

// Footprint reads the memory the kernel charges to one process, including compressed pages RSS drops.
func Footprint(pid int) (uint64, error) {
	if pid <= 0 {
		return 0, errors.Errorf("procmem: footprint of pid %d: invalid pid", pid)
	}
	var info rusageInfoV0
	// No libproc binding is reachable without cgo, so this makes the raw call proc_pid_rusage makes.
	_, _, errno := unix.Syscall6(unix.SYS_PROC_INFO, //nolint:staticcheck // SA1019: no libSystem wrapper is reachable without cgo.
		procInfoCallPIDRusage, uintptr(pid), rusageInfoFlavorV0, 0,
		uintptr(unsafe.Pointer(&info)), 0) //nolint:gosec // G103: the kernel fills info, which mirrors rusage_info_v0.
	if errno != 0 {
		return 0, errors.Errorf("procmem: footprint of pid %d: %w", pid, errno)
	}
	return info.PhysFootprint, nil
}
