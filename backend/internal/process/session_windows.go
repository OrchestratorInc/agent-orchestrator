//go:build windows

package process

func LeadsSession(int) bool { return false }
