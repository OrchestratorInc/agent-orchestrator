// Package bridgeacp gives Chat to harnesses whose CLI has a headless one-shot mode but no Agent Client Protocol server of its own.
package bridgeacp

import (
	"context"
	"log/slog"
	"path/filepath"
	"strings"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Command is the hidden `ao` subcommand that serves the bridge.
const Command = "chat-bridge"

type runtimeEnvAugmenter interface {
	AugmentRuntimeEnv(env map[string]string, dataDir string)
}

// bridgePlugin presents AO's own executable as the ACP binary while auth and runtime environment policy still come from the provider's agent plugin.
type bridgePlugin struct {
	provider   nativeacp.Plugin
	executable func() (string, error)
}

func (b bridgePlugin) ResolveBinary(context.Context) (string, error) {
	return b.executable()
}

func (b bridgePlugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	return b.provider.AuthStatus(ctx)
}

func (b bridgePlugin) AugmentRuntimeEnv(env map[string]string, dataDir string) {
	if augmenter, ok := b.provider.(runtimeEnvAugmenter); ok {
		augmenter.AugmentRuntimeEnv(env, dataDir)
	}
}

// New builds the Chat driver for a recipe harness over its agent plugin.
func New(recipe Recipe, plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return newDriver(recipe, plugin, agentlaunch.Executable, log)
}

func newDriver(recipe Recipe, plugin nativeacp.Plugin, executable func() (string, error), log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(bridgePlugin{provider: plugin, executable: executable}, nativeacp.Config{
		Harness: recipe.Harness,
		Capabilities: ports.ChatCapabilities{
			// Headless modes cannot ask for approval, so AO's admission floor (ports.MissingCapabilitiesForPermissions)
			// opens bridged Chats only in bypass-permissions, as for Pi; bypass selects each CLI's auto-approve flag.
			ports.ChatCapabilityApprovals: false,
		},
		Preflight: func(ctx context.Context) error {
			_, err := plugin.ResolveBinary(ctx)
			return err
		},
		Configure: func(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
			return configure(ctx, recipe, plugin, cfg)
		},
		SessionMode:     SessionModeID,
		SessionPreamble: acpdriver.StandingPreamble,
	}, log)
}

// configure resolves the provider executable and builds the bridge argv.
func configure(ctx context.Context, recipe Recipe, plugin nativeacp.Plugin, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	provider, err := plugin.ResolveBinary(ctx)
	if err != nil {
		return nil, nil, errors.Errorf("%w: %w", ports.ErrChatDriverUnavailable, err)
	}
	if cfg.DisableTools {
		// Headless CLIs have no verified way to run without their native tools, so text-only background calls are refused.
		return nil, nil, errors.Errorf("%w: the %s Chat bridge cannot disable native tools", ports.ErrChatCapabilityUnavailable, recipe.Harness)
	}
	if strings.TrimSpace(cfg.DataDir) == "" {
		return nil, nil, errors.Errorf("%s Chat bridge requires AO data directory", recipe.Harness)
	}
	args := []string{
		Command,
		"--harness", string(recipe.Harness),
		"--provider", provider,
		"--state-dir", StateDir(cfg.DataDir, recipe),
		"--mode", string(ports.NormalizePermissionMode(cfg.Permissions)),
	}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		args = append(args, "--model", model)
	}
	return args, nil, nil
}

// StateDir is where a harness's bridge keeps transcripts and private provider state.
func StateDir(dataDir string, recipe Recipe) string {
	return filepath.Join(dataDir, "chat-bridge", string(recipe.Harness))
}
