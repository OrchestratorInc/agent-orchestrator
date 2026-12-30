// Package freebuff integrates the Freebuff terminal coding agent (https://freebuff.com, npm package "freebuff").
package freebuff

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/browsertool"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const adapterID = "freebuff"

var freebuffBinarySpec = binaryutil.BinarySpec{
	Label:         "freebuff",
	Names:         []string{"freebuff"},
	WinNames:      []string{"freebuff.cmd", "freebuff.exe", "freebuff"},
	UnixPaths:     []string{"/usr/local/bin/freebuff", "/opt/homebrew/bin/freebuff"},
	UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("freebuff"),
	NodeManaged:   true,
	WinPaths: []binaryutil.WinPath{
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "freebuff.cmd"}},
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "freebuff.exe"}},
	},
}

// Plugin is the Freebuff TUI adapter.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
	startupMu      sync.Mutex
	startupOwners  map[string]*startupOwner
}

// New returns a ready-to-register Freebuff adapter.
func New() *Plugin { return &Plugin{} }

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentAfterStartPromptBuilder = (*Plugin)(nil)
var _ ports.AgentExitDetector = (*Plugin)(nil)
var _ ports.AgentStartupInitializer = (*Plugin)(nil)
var _ ports.AgentStartupGuard = (*Plugin)(nil)

// Manifest returns the adapter's static self-description.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:           adapterID,
		Name:         "Freebuff",
		Description:  "Run Freebuff terminal coding sessions.",
		Version:      "0.1.0",
		Capabilities: []adapters.Capability{adapters.CapabilityAgent},
	}
}

// ExitDetectionMode opts Freebuff into AO's process supervisor.
func (*Plugin) ExitDetectionMode() ports.AgentExitDetectionMode {
	return ports.AgentExitDetectionSupervisor
}

// GetConfigSpec reports the model and reasoning-effort choices AO applies via Freebuff's native picker after launch.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelEffortConfigSpec(ctx,
		"Freebuff model id, selected in the running session's native picker.",
		"Reasoning effort selected in the chosen model's native picker.")
}

// GetLaunchCommand builds `freebuff --cwd <workspace>`.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := refuseStandingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return nil, err
	}
	workspace, err := validateWorkspace(ctx, cfg.WorkspacePath)
	if err != nil {
		return nil, err
	}
	binary, err := p.freebuffBinary(ctx)
	if err != nil {
		return nil, err
	}
	return []string{binary, "--cwd", workspace}, nil
}

// GetPromptDeliveryStrategy keeps task text out of argv.
func (p *Plugin) GetPromptDeliveryStrategy(ctx context.Context, cfg ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := refuseStandingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return "", err
	}
	return ports.PromptDeliveryAfterStart, nil
}

// BuildAfterStartPrompt returns only the task.
func (p *Plugin) BuildAfterStartPrompt(ctx context.Context, cfg ports.LaunchConfig) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := refuseStandingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return "", err
	}
	return strings.TrimSpace(cfg.Prompt), nil
}

// RefuseTerminalStart refuses every AO session before anything is created for it, because each one carries standing instructions.
func (p *Plugin) RefuseTerminalStart() error {
	return errors.Errorf("freebuff: %w", ports.ErrStandingInstructionsUnsupported)
}

// refuseStandingInstructions fails a session that carries AO's private standing instructions.
func refuseStandingInstructions(systemPrompt, systemPromptFile string) error {
	if strings.TrimSpace(systemPrompt) != "" || strings.TrimSpace(systemPromptFile) != "" {
		return errors.Errorf("freebuff: %w", ports.ErrStandingInstructionsUnsupported)
	}
	return nil
}

// Freebuff has no hook system, but reads project MCP servers from .agents.
func (p *Plugin) GetAgentHooks(ctx context.Context, cfg ports.WorkspaceHookConfig) error {
	if err := ctx.Err(); err != nil || cfg.WorkspacePath == "" {
		return err
	}
	server := browsertool.ProjectServer{Stdio: browsertool.Server(cfg.BrowserRunCommand)}
	return server.Install(filepath.Join(cfg.WorkspacePath, ".agents"))
}

// GetRestoreCommand continues the session's exact Freebuff chat.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if err := refuseStandingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return nil, false, err
	}
	workspace, err := validateWorkspace(ctx, cfg.Session.WorkspacePath)
	if err != nil {
		return nil, false, err
	}
	dir := configDir(cfg.Env)
	chatID := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	switch {
	case chatID != "":
		if !chatExists(ctx, dir, workspace, chatID) {
			if err := ctx.Err(); err != nil {
				return nil, false, err
			}
			return nil, false, errors.Errorf("freebuff: recorded chat %q is not in this workspace's Freebuff history, so it cannot be resumed without attaching a different conversation", chatID)
		}
	default:
		chatID, err = soleChatID(ctx, dir, workspace)
		if err != nil {
			return nil, false, err
		}
		if chatID == "" {
			return nil, false, nil
		}
	}
	binary, err := p.freebuffBinary(ctx)
	if err != nil {
		return nil, false, err
	}
	return []string{binary, "--cwd", workspace, "--continue", chatID}, true, nil
}

// SessionInfo reports the Freebuff chat id AO recorded for this session.
func (p *Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

// ResolveBinary resolves the executable path for the plugin.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	return p.freebuffBinary(ctx)
}

// InvalidateBinaryResolution forgets the cached executable path, so the next launch resolves it again: after AO installs a managed copy, for example.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}

func (p *Plugin) freebuffBinary(ctx context.Context) (string, error) {
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}
	binary, err := binaryutil.ResolveBinary(ctx, freebuffBinarySpec)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

func validateWorkspace(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !filepath.IsAbs(path) || strings.ContainsAny(path, "\x00\r\n") {
		return "", errors.New("freebuff: workspace must be an absolute directory path")
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", errors.Errorf("freebuff: workspace unavailable: %w", err)
	}
	if !info.IsDir() {
		return "", errors.New("freebuff: workspace must be a directory")
	}
	return path, nil
}
