package diskusage

import "io/fs"

func freed(info fs.FileInfo) int64 { return info.Size() }

func hardlink(fs.FileInfo) (any, uint64, int64, bool) { return nil, 0, 0, false }
