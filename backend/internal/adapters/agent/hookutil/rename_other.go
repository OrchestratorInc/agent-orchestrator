//go:build !windows

package hookutil

import "os"

func renameWhenFree(from, to string) error { return os.Rename(from, to) }
