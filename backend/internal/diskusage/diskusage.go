// Package diskusage measures what deleting a folder gives back.
package diskusage

import (
	"context"
	"io/fs"
	"path/filepath"
)

// Dir is the disk space deleting dir frees: the blocks its files use, which
// for a sparse file is less than its length, without files that have a hard
// link outside dir and so stay on disk. Unreadable entries are left out. On
// Windows it is the length of the files.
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
				recordHardlink(hardlinks, key, nlink, blocks)
			} else {
				size += freed(info)
			}
		}
		return nil
	})
	size += sumHardlinkBlocks(hardlinks)
	return size, err
}

type hardlinkStat struct {
	nlink    uint64
	blocks   int64
	seen     uint64
	unstable bool
}

func recordHardlink(hardlinks map[any]hardlinkStat, key any, nlink uint64, blocks int64) {
	entry := hardlinks[key]
	if entry.seen == 0 {
		entry.nlink = nlink
	} else if entry.nlink != nlink {
		entry.unstable = true
	}
	entry.blocks = blocks
	entry.seen++
	hardlinks[key] = entry
}

func sumHardlinkBlocks(hardlinks map[any]hardlinkStat) int64 {
	var size int64
	for _, entry := range hardlinks {
		if !entry.unstable && entry.seen == entry.nlink {
			size += entry.blocks
		}
	}
	return size
}
