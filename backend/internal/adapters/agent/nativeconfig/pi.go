package nativeconfig

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// PiBackgroundDir seeds a private Pi profile in the disposable task workspace.
func PiBackgroundDir(ctx context.Context, workspace string, env map[string]string) (string, error) {
	host, err := Resolve(env, "PI_CODING_AGENT_DIR", filepath.Join(".pi", "agent"))
	if err != nil {
		return "", err
	}
	if host == "~" || strings.HasPrefix(host, "~"+string(filepath.Separator)) {
		host, err = homeDefault(env, host[1:])
		if err != nil {
			return "", err
		}
	}
	if !filepath.IsAbs(host) {
		return "", errors.New("background Pi agent directory must be absolute")
	}
	dir, err := os.MkdirTemp(workspace, ".pi-agent-")
	if err != nil {
		return "", errors.Errorf("create background Pi agent directory: %w", err)
	}
	return dir, seedPiConfig(ctx, host, dir)
}

// KimchiBackgroundHome also isolates versions that derive the Pi directory from HOME.
func KimchiBackgroundHome(ctx context.Context, workspace, host string) (string, error) {
	home, err := os.MkdirTemp(workspace, ".kimchi-home-")
	if err != nil {
		return "", errors.Errorf("create background Kimchi home: %w", err)
	}
	config := filepath.Join(home, ".config", "kimchi")
	dir := filepath.Join(config, "harness")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", errors.Errorf("create background Kimchi agent directory: %w", err)
	}
	if err := copyPiFile(filepath.Dir(host), config, "config.json"); err != nil {
		return "", err
	}
	return home, seedPiConfig(ctx, host, dir)
}

func seedPiConfig(ctx context.Context, host, dir string) error {
	for _, name := range []string{"settings.json", "auth.json", "models.json", "models-store.json"} {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := copyPiFile(host, dir, name); err != nil {
			return err
		}
	}
	return nil
}

func copyPiFile(host, dir, name string) error {
	data, err := os.ReadFile(filepath.Join(host, name))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return errors.Errorf("read Pi %s: %w", name, err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
		return errors.Errorf("seed background Pi %s: %w", name, err)
	}
	return nil
}
