//go:build !windows

package diskusage

import (
	"io/fs"
	"syscall"
)

func freed(info fs.FileInfo) int64 {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return info.Size()
	}
	if stat.Nlink > 1 && !info.IsDir() {
		return 0
	}
	return stat.Blocks * 512
}
