//go:build !windows

package hookutil

// isTransientRenameError is false everywhere but Windows: POSIX rename
// replaces a target regardless of open handles.
func isTransientRenameError(error) bool { return false }
