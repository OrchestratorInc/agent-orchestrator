//go:build windows

package process

// Inspect is not supported on Windows, which has no public call for another process's environment.
func Inspect(int) (args, environ []string, ok bool) { return nil, nil, false }
