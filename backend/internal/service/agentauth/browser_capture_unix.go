//go:build !windows

package agentauth

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

const captureBrowserScript = `#!/bin/sh
for link; do :; done
[ -p "${0%/*}/link" ] && printf '%s\n' "$link" > "${0%/*}/link"
`

// captureBrowser returns a BROWSER command that hands the link it is given to
// publish through a pipe, so the link never reaches the disk, and a function
// that ends the capture.
func captureBrowser(ctx context.Context, workspace string, publish func(string)) (command string, stop func(), err error) {
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	dir, err := os.MkdirTemp(workspace, "browser-")
	if err != nil {
		return "", nil, err
	}
	command = filepath.Join(dir, "open")
	pipe := filepath.Join(dir, "link")
	// CLIs split BROWSER on spaces and colons.
	if strings.ContainsAny(command, " \t\n:%") {
		_ = os.RemoveAll(dir)
		return "", nil, os.ErrInvalid
	}
	if err = os.WriteFile(command, []byte(captureBrowserScript), 0o700); err == nil { //nolint:gosec // The CLI runs this script.
		err = unix.Mkfifo(pipe, 0o600)
	}
	var link *os.File
	if err == nil {
		link, err = os.OpenFile(pipe, os.O_RDWR, 0) //nolint:gosec // AO made this pipe above.
	}
	if err != nil {
		_ = os.RemoveAll(dir)
		return "", nil, err
	}
	var stopped atomic.Bool
	go func() {
		defer func() { _ = link.Close() }()
		lines := bufio.NewScanner(link)
		for lines.Scan() && !stopped.Load() {
			publish(lines.Text())
		}
	}()
	return command, func() {
		_ = os.RemoveAll(dir)
		stopped.Store(true)
		// macOS cannot interrupt a pipe read by closing it, so wake it instead.
		_, _ = link.WriteString("\n")
	}, nil
}
