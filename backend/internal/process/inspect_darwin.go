//go:build darwin

package process

import "golang.org/x/sys/unix"

// Inspect returns the arguments and environment a running process was started with.
func Inspect(pid int) (args, environ []string, ok bool) {
	data, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return nil, nil, false
	}
	return ParseProcArgs(data)
}
