//go:build windows

package process

import (
	"slices"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Descendants returns rootPID followed by all live descendant PIDs in its
// process tree, sorted and deduplicated. Returns nil if rootPID is invalid or
// not present in the current process table.
func Descendants(rootPID int) []int {
	if rootPID <= 0 {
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
	return collectDescendants(rootPID, children)
}

func collectDescendants(rootPID int, children map[int][]int) []int {
	if _, exists := children[rootPID]; !exists {
		return nil
	}
	seen := map[int]struct{}{rootPID: {}}
	queue := []int{rootPID}
	result := []int{rootPID}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, child := range children[cur] {
			if _, ok := seen[child]; ok {
				continue
			}
			seen[child] = struct{}{}
			result = append(result, child)
			queue = append(queue, child)
		}
	}
	slices.Sort(result)
	return result
}
