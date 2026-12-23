//go:build !windows

package mobilebridge

import "os"

// replaceFile moves oldPath over newPath. An open file does not block the move
// on this system, so one rename is enough.
func replaceFile(oldPath, newPath string) error {
	return os.Rename(oldPath, newPath)
}
