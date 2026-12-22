//go:build windows

package persistenthost

import (
	"context"
	"os"
	"os/exec"

	"golang.org/x/sys/windows"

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
	cmd := exec.Command(exe, args...) //nolint:forbidigo // detached chat host has specialized lifetime and creation flags
	cmd.Dir = cfg.Workdir
	cmd.Env = cfg.Env
	cmd.SysProcAttr = &windows.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP, HideWindow: true}
	if err := cmd.Start(); err != nil {
		return errors.Errorf("spawn detached chat host: %w", err)
	}
	go func() { exited <- cmd.Wait() }()
	return nil
}
