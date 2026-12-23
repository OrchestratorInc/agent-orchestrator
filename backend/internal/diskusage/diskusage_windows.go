package diskusage

import "io/fs"

func freed(info fs.FileInfo) int64 { return info.Size() }
