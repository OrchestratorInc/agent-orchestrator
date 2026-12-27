// Package diskusage measures what deleting a folder gives back.
package diskusage

import (
	"context"
	"io/fs"
	"path/filepath"
)

// Dir is the disk space deleting dir frees: the blocks its files use, which
// for a sparse file is less than its length, without files that have another
// hard link and so stay on disk. Unreadable entries are left out. On Windows it
// is the length of the files.
func Dir(ctx context.Context, dir string) (int64, error) {
	var size int64
	hardlinks := map[any]hardlinkStat{}
	err := filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return nil //nolint:nilerr // an unreadable entry is left out of the size
		}
		if info, err := d.Info(); err == nil {
			if key, nlink, blocks, ok := hardlink(info); ok {
				entry := hardlinks[key]
				entry.nlink = nlink
				entry.blocks = blocks
				entry.seen++
				hardlinks[key] = entry
			} else {
				size += freed(info)
			}
		}
		return nil
	})
	for _, entry := range hardlinks {
		if entry.seen == entry.nlink {
			size += entry.blocks
		}
	}
	return size, err
}

type hardlinkStat struct {
	nlink  uint64
	blocks int64
	seen   uint64
}
