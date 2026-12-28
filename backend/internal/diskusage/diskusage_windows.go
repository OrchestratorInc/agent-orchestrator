package diskusage

import "io/fs"

type fileKey struct{}

func hardLink(fs.FileInfo) (fileKey, int64, uint64, bool) { return fileKey{}, 0, 0, false }

func freed(info fs.FileInfo) int64 { return info.Size() }
