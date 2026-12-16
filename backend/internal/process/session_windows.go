//go:build windows

package process

// LeadsSession is false on Windows, which has no terminal sessions.
func LeadsSession(int) bool { return false }
