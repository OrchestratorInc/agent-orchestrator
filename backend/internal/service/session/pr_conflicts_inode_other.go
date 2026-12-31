//go:build !unix && !windows

package session

import "io/fs"

// fileIdentity has no inode or file index to read here, so refStamp reports
// the layout unreadable and nothing is reused.
func fileIdentity(string, fs.FileInfo) (string, bool) { return "", false }
