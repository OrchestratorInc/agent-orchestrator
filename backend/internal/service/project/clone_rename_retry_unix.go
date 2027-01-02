//go:build !windows

package project

func isCloneRenameRetryable(error) bool { return false }
