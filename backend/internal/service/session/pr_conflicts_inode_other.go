//go:build !unix

package session

import "io/fs"

// fileIdentity is empty where os.Stat reports no inode; the stamp then relies
// on modification time and size.
func fileIdentity(fs.FileInfo) string { return "" }
