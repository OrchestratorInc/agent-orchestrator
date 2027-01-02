package fspath

import (
	"os"

	"golang.org/x/sys/unix"
)

// RenameNoReplace renames source to target in one step, and fails when target exists.
func RenameNoReplace(source, target string) error {
	return unix.Renameat2(unix.AT_FDCWD, source, unix.AT_FDCWD, target, unix.RENAME_NOREPLACE)
}

// RenameNoReplaceAt moves a single basename between open directories without overwriting it.
func RenameNoReplaceAt(from, to *os.File, name string) error {
	return unix.Renameat2(int(from.Fd()), name, int(to.Fd()), name, unix.RENAME_NOREPLACE)
}
