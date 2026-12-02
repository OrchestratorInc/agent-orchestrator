//go:build windows

package persistenthost

import (
	"context"
	"fmt"
	"os"
	"os/exec"

	"golang.org/x/sys/windows"
)

// spawnDetached launches the chat host. The returned channel receives the
// host's Wait result once it exits, so a start that never becomes reachable
// can tell a host that died from one still starting.
func spawnDetached(ctx context.Context, cfg Config) (<-chan error, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	exe, args, err := hostExecutable(exe, hostArgs(cfg))
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(exe, args...) //nolint:forbidigo // detached chat host has specialized lifetime and creation flags
	cmd.Dir = cfg.Workdir
	cmd.Env = cfg.Env
	cmd.SysProcAttr = &windows.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP, HideWindow: true}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("spawn detached chat host: %w", err)
	}
	// Waiting, rather than releasing the handle, keeps the exit status; Wait
	// closes the handle when the host exits.
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	return exited, nil
}
