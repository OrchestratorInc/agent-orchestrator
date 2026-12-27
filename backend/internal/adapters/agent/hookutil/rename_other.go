//go:build !windows

package hookutil

func renameHeldFile(_, _ string) (bool, error) { return false, nil }
