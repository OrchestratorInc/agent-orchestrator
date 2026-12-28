//go:build !windows

package diskusage

import (
	"io/fs"
	"syscall"
)

type fileKey struct {
	dev uint64
	ino uint64
}

func hardLink(info fs.FileInfo) (fileKey, int64, uint64, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || info.IsDir() || stat.Nlink < 2 {
		return fileKey{}, 0, 0, false
	}
	return fileKey{dev: uint64(stat.Dev), ino: stat.Ino}, stat.Blocks * 512, uint64(stat.Nlink), true
}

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
