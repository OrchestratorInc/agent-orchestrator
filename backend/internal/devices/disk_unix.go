//go:build !windows

package devices

import "syscall"

func volumeSpace(path string) (free, total int64, err error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return 0, 0, err
	}
	block := int64(stat.Bsize)                                         //nolint:unconvert // its type differs between systems
	return int64(stat.Bavail) * block, int64(stat.Blocks) * block, nil //nolint:gosec // block counts are far below the limit
}
