//go:build windows

package process

import (
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// EndDescendantsWithSelf makes Windows terminate every process this one starts
// from now on, and their descendants, when this process is killed. Call release
// before a normal exit to leave them running.
func EndDescendantsWithSelf() (release func(), err error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, errors.Errorf("create job: %w", err)
	}
	if err := setKillOnClose(job, windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE); err != nil {
		_ = windows.CloseHandle(job)
		return nil, errors.Errorf("set job limit: %w", err)
	}
	if err := windows.AssignProcessToJobObject(job, windows.CurrentProcess()); err != nil {
		_ = windows.CloseHandle(job)
		return nil, errors.Errorf("join job: %w", err)
	}
	return func() {
		if setKillOnClose(job, 0) == nil {
			_ = windows.CloseHandle(job)
		}
	}, nil
}

func setKillOnClose(job windows.Handle, flags uint32) error {
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = flags
	_, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits)))
	return err
}
