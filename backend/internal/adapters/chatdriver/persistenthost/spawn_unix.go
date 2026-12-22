//go:build !windows

package persistenthost

import (
	"context"
	"os"
	"os/exec"
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func spawnDetached(ctx context.Context, cfg Config, exited chan<- error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	exe, args, err := hostExecutable(exe, hostArgs(cfg))
	if err != nil {
		return err
	}
	cmd := exec.Command(exe, args...) //nolint:forbidigo // detached chat host has specialized lifetime and session ownership
	cmd.Dir = cfg.Workdir
	cmd.Env = cfg.Env
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return errors.Errorf("spawn detached chat host: %w", err)
	}
	// Setsid detaches the host from our session, but it remains our child until
	// Wait reaps it. Release alone leaves a zombie after each hibernation.
	go func() { exited <- cmd.Wait() }()
	return nil
}
