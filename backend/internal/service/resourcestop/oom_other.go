//go:build !linux

package resourcestop

// oomKills has nothing to read: only Linux counts the processes it killed for memory.
func oomKills() (uint64, bool) { return 0, false }
