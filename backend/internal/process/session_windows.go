//go:build windows

package process

// LeadsSession is always false on Windows.
func LeadsSession(int) bool { return false }
