//go:build !windows

package persistenthost

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"syscall"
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
	cmd := exec.Command(exe, args...) //nolint:forbidigo // detached chat host has specialized lifetime and session ownership
	cmd.Dir = cfg.Workdir
	cmd.Env = cfg.Env
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("spawn detached chat host: %w", err)
	}
	// Setsid detaches the host from our session, but it remains our child until
	// Wait reaps it. Release alone leaves a zombie after each hibernation.
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	return exited, nil
}
