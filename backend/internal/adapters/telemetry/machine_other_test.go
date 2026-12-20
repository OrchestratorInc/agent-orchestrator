//go:build !darwin && !windows

package telemetry

import (
	"errors"
	"testing"
)

func TestInSystemdContainer(t *testing.T) {
	cases := map[string]struct {
		content string
		err     error
		want    bool
	}{
		"absent": {err: errors.New("missing")},
		"lxc":    {content: "lxc\n", want: true},
		"nspawn": {content: "systemd-nspawn\n", want: true},
		"wsl":    {content: "wsl\n"},
		"empty":  {content: "\n"},
	}
	for name, tc := range cases {
		read := func(string) ([]byte, error) { return []byte(tc.content), tc.err }
		if got := inSystemdContainer(read); got != tc.want {
			t.Errorf("%s: got %v, want %v", name, got, tc.want)
		}
	}
}
