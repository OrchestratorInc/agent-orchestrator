// Package bridgeacp gives Chat to harnesses whose CLI has a headless one-shot mode but no Agent Client Protocol server of its own.
package bridgeacp

import (
	"context"
	"log/slog"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver/nativeacp"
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
	var options func(ports.ChatTurnSettings) []acpdriver.SessionOption
	if recipe.Models != nil {
		options = sessionOptions
	}
	var closeWait time.Duration
	if recipe.Stop != nil {
		closeWait = providerInterruptGrace + outputGrace + providerStopTimeout
	}
	return nativeacp.New(bridgePlugin{provider: plugin, executable: executable}, nativeacp.Config{
		Harness: recipe.Harness,
		Capabilities: ports.ChatCapabilities{
			// Headless modes cannot ask for approval, so AO's admission floor (ports.MissingCapabilitiesForPermissions)
			// opens bridged Chats only in bypass-permissions, as for Pi, or also in auto when the recipe auto-approves there.
			ports.ChatCapabilityApprovals:    false,
			ports.ChatCapabilityAutoApproves: recipe.AutoApproves,
		},
		Preflight: func(ctx context.Context) error {
			_, err := plugin.ResolveBinary(ctx)
			return err
		},
		Configure: func(ctx context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
			return configure(ctx, recipe, plugin, cfg)
		},
		VersionProbe: func(ctx context.Context, _ string) error {
			return checkVersion(ctx, recipe, plugin)
		},
		SessionMode:        SessionModeID,
		SessionOptions:     options,
		SessionPreamble:    acpdriver.StandingPreamble,
		SessionCloseWait:   closeWait,
		PromptErrorFailure: promptErrorFailure(recipe),
		// LoadSession replays each saved prompt as one chunk.
		HistoryUserChunkIsMessage: true,
	}, log)
}

func promptErrorFailure(recipe Recipe) func(error, bool) error {
	if recipe.RestateError == nil {
		return nil
	}
	return func(err error, _ bool) error {
		if message := recipe.RestateError(promptErrorText(err)); message != "" {
			return ports.NewChatProviderFailure(message, "", err)
		}
		return nil
	}
}

func promptErrorText(err error) string {
	var requestErr *acpsdk.RequestError
	if !errors.As(err, &requestErr) {
		return ""
	}
	data, _ := requestErr.Data.(map[string]any)
	if provider, ok := data["providerData"].(map[string]any); ok {
		data = provider
	}
	text, _ := data["error"].(string)
	return text
}

// sessionOptions leaves the effort optional: a model or mode without that level keeps its own.
func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	return []acpdriver.SessionOption{
		{ID: modelOptionID, Value: strings.TrimSpace(settings.Model)},
		{ID: effortOptionID, Value: strings.TrimSpace(settings.Effort), Optional: true},
	}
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

var versionPattern = regexp.MustCompile(`(\d+)\.(\d+)\.(\d+)`)

// checkVersion refuses a provider older than the recipe's MinVersion. Output it cannot read is let through: the turn itself reports a real failure.
func checkVersion(ctx context.Context, recipe Recipe, plugin nativeacp.Plugin) error {
	if recipe.MinVersion == "" {
		return nil
	}
	provider, err := plugin.ResolveBinary(ctx)
	if err != nil {
		return err
	}
	out, runErr := aoprocess.CommandContext(ctx, provider, "--version").Output()
	found, ok := parseVersion(string(out))
	minimum, _ := parseVersion(recipe.MinVersion)
	if runErr == nil && ok && versionLess(found, minimum) {
		return errors.Errorf("%s Chat requires %s %s or newer (found %d.%d.%d); upgrade it", recipe.Harness, filepath.Base(provider), recipe.MinVersion, found[0], found[1], found[2])
	}
	return nil
}

func parseVersion(text string) ([3]int, bool) {
	match := versionPattern.FindStringSubmatch(text)
	if match == nil {
		return [3]int{}, false
	}
	var v [3]int
	for i := range v {
		v[i], _ = strconv.Atoi(match[i+1])
	}
	return v, true
}

func versionLess(a, b [3]int) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}
