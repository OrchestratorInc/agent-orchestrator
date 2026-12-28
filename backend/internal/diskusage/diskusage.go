// Package diskusage measures what deleting a folder gives back.
package diskusage

import (
	"context"
	"io/fs"
	"path/filepath"
)

// Dir is the disk space deleting dir frees: the blocks its files use, which
// for a sparse file is less than its length, without files that have another
// hard link outside the directory and so stay on disk. Unreadable entries are
// left out. On Windows it is the length of the files.
func Dir(ctx context.Context, dir string) (int64, error) {
	var size int64
	links := map[fileKey]*linkGroup{}
	err := filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return nil //nolint:nilerr // an unreadable entry is left out of the size
		}
		info, err := d.Info()
		if err != nil {
			return nil //nolint:nilerr // an unreadable entry is left out of the size
		}
		key, blocks, count, ok := hardLink(info)
		if !ok {
			size += freed(info)
			return nil
		}
		group := links[key]
		if group == nil {
			group = &linkGroup{blocks: blocks, total: count}
			links[key] = group
		}
		group.seen++
		return nil
	})
	// A file with every link inside dir frees its blocks when dir goes.
	for _, group := range links {
		if group.seen == group.total {
			size += group.blocks
		}
	}
	return size, err
}

type linkGroup struct {
	blocks int64
	total  uint64
	seen   uint64
}
