//go:build !windows

package httpd

import (
	"errors"
	"net"
	"os"
	"syscall"
	"testing"
)

func TestCanRetryOnEphemeralPortUnix(t *testing.T) {
	listenErr := func(errno error) error {
		return &net.OpError{Op: "listen", Net: "tcp", Err: os.NewSyscallError("bind", errno)}
	}
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"address in use", listenErr(syscall.EADDRINUSE), true},
		{"access denied", listenErr(syscall.EACCES), false},
		{"address not available", listenErr(syscall.EADDRNOTAVAIL), false},
		{"unrelated", errors.New("boom"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := canRetryOnEphemeralPort(tc.err); got != tc.want {
				t.Fatalf("canRetryOnEphemeralPort(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}
