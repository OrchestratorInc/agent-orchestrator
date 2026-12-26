//go:build !windows

package process

// EndDescendantsWithSelf does nothing here: the terminal's process group and
// hangup signal already reach an agent whose supervisor is killed.
func EndDescendantsWithSelf() (release func(), err error) { return func() {}, nil }
