//go:build windows

package process

import (
	"context"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Descendants returns rootPID followed by all live descendant PIDs in its
// process tree, sorted and deduplicated. Returns nil if rootPID is invalid,
// ctx is canceled, or rootPID is not present in the current process table.
func Descendants(ctx context.Context, rootPID int) []int {
	if rootPID <= 0 || ctx.Err() != nil {
		return nil
	}
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer func() { _ = windows.CloseHandle(snapshot) }()

	children := make(map[int][]int)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		pid := int(entry.ProcessID)
		ppid := int(entry.ParentProcessID)
		if pid <= 0 {
			continue
		}
		children[ppid] = append(children[ppid], pid)
		if _, ok := children[pid]; !ok {
			children[pid] = nil
		}
	}
	createdAt := make(map[int]uint64)
	createdKnown := make(map[int]bool)
	lookupCreated := func(pid int) (uint64, bool) {
		if known, cached := createdKnown[pid]; cached {
			return createdAt[pid], known
		}
		ts, ok := processCreationTime(pid)
		createdKnown[pid] = ok
		if ok {
			createdAt[pid] = ts
		}
		return ts, ok
	}
	return collectDescendantsWithGuard(rootPID, children, func(parent, child int) bool {
		if ctx.Err() != nil {
			return false
		}
		parentTS, parentOK := lookupCreated(parent)
		childTS, childOK := lookupCreated(child)
		if parentOK && childOK && childTS < parentTS {
			return false
		}
		return true
	})
}

func processCreationTime(pid int) (uint64, bool) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return 0, false
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		return 0, false
	}
	return uint64(creation.HighDateTime)<<32 | uint64(creation.LowDateTime), true
}
