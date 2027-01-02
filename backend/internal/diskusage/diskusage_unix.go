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
	return stat.Blocks * 512
}

func hardlink(info fs.FileInfo) (any, uint64, int64, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || info.IsDir() {
		return nil, 0, 0, false
	}
	return struct{ dev, ino uint64 }{uint64(stat.Dev), stat.Ino}, uint64(stat.Nlink), stat.Blocks * 512, true //nolint:unconvert // Nlink is not uint64 on every system
}
