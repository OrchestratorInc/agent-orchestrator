package fspath

import "golang.org/x/sys/unix"

// RenameNoReplace renames source to target in one step, and fails when target exists.
func RenameNoReplace(source, target string) error {
	return unix.Renameat2(unix.AT_FDCWD, source, unix.AT_FDCWD, target, unix.RENAME_NOREPLACE)
}
