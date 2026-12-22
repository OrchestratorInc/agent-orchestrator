package stakpak

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func (p *Plugin) PreLaunch(ctx context.Context, cfg ports.LaunchConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := cfg.Prepare("stakpak"); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.WorkspacePath) != "" {
		if err := applyPermissionMode(cfg.WorkspacePath, cfg.Permissions); err != nil {
			return err
		}
	}
	p.rememberDataDir(cfg.DataDir)
	p.rememberLaunchEnv(cfg.SessionID, cfg.Env)
	return nil
}

func applyPermissionMode(workspace string, mode ports.PermissionMode) error {
	if err := mode.ValidateFor("stakpak"); err != nil {
		return err
	}
	for _, name := range []string{".stakpak", "session", "auto_approve.json"} {
		workspace = filepath.Join(workspace, name)
		info, err := os.Lstat(workspace)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if !info.IsDir() || name == "auto_approve.json" {
			return errors.New("stakpak: review and remove the workspace auto-approval override or linked configuration before launch")
		}
	}
	return nil
}
