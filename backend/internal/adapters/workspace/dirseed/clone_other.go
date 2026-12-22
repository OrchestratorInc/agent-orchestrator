//go:build !darwin

package dirseed

import "os"

// CloneTree is unsupported off macOS; callers copy instead.
func CloneTree(string, string) error { return ErrCloneUnsupported }

func CloneFile(*os.File, *os.Root, string) bool { return false }
