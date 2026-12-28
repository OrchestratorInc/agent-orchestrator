package fspath

import "golang.org/x/sys/windows"

// RenameNoReplace renames source to target in one step, and fails when target exists.
func RenameNoReplace(source, target string) error {
	from, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	// No MOVEFILE_REPLACE_EXISTING: an unrelated target must never be replaced.
	return windows.MoveFileEx(from, to, 0)
}
