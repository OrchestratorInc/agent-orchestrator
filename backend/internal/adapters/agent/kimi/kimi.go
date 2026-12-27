// Package kimi implements the Kimi CLI (Moonshot AI) agent adapter: launching
// new interactive sessions and resuming sessions when a native Kimi session id
// is known.
//
// Kimi CLI (binary "kimi") is Moonshot AI's terminal-native agentic coding
// agent. AO launches Kimi sessions interactively as `kimi [--auto|-y]` and
// delivers prompted worker tasks after startup through the runtime pane. Kimi's
// `-p/--prompt` mode is intentionally avoided for AO workers because it is
// non-interactive and streams transcript output without opening the TUI.
// Sessions are resumed by id with `kimi --session <id>`.
//
// Kimi exposes no system-prompt launch flag, so AO injects standing
// instructions through Kimi's documented project instruction file
// (.kimi/AGENTS.md) in the per-session worktree. AO also installs Kimi
// lifecycle hooks into Kimi's config so native session metadata and activity can
// flow back through `ao hooks`.
package kimi

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	adapterID       = "kimi"
	kimiCodeHomeEnv = "KIMI_CODE_HOME"
	kimiDataDirName = "kimi"
)

// Plugin is the Kimi CLI agent adapter. It is safe for concurrent use; the
// binary path is resolved once and cached under binaryMu.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
}

// New returns a ready-to-register Kimi adapter.
func New() *Plugin {
	return &Plugin{}
}

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)

func kimiCodeHomeDir(dataDir string) string {
	return filepath.Join(dataDir, kimiDataDirName)
}

// AugmentRuntimeEnv points Kimi at AO's isolated Kimi home so session hooks and
// other managed state stay under AO_DATA_DIR instead of the user's profile.
func (p *Plugin) AugmentRuntimeEnv(env map[string]string, dataDir string) {
	if strings.TrimSpace(dataDir) == "" {
		return
	}
	imported := IsImportedHome(env[kimiCodeHomeEnv], dataDir)
	env[kimiCodeHomeEnv] = kimiCodeHomeDir(dataDir)
	if imported {
		dropSavedKimiAPIKey(env)
		return
	}
	useSavedKimiAPIKey(env)
}

// Manifest returns the adapter's static self-description.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:          adapterID,
		Name:        "Kimi",
		Description: "Run Kimi CLI (Moonshot AI) worker sessions.",
		Version:     "0.0.1",
		Capabilities: []adapters.Capability{
			adapters.CapabilityAgent,
		},
	}
}

// GetConfigSpec reports the per-project agent config keys Kimi understands.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	if err := ctx.Err(); err != nil {
		return ports.ConfigSpec{}, err
	}
	return ports.ConfigSpec{
		Fields: []ports.ConfigField{
			{
				Key:         "model",
				Type:        ports.ConfigFieldString,
				Description: "Model override passed to `kimi --model`.",
			},
		},
	}, nil
}

// GetLaunchCommand builds the argv to start a new Kimi session:
//
//	kimi [--auto|-y]                            (interactive)
//
// Prompted tasks are delivered after startup by the session manager rather than
// via `-p`, so the dashboard keeps the interactive Kimi TUI instead of a plain
// transcript stream. Kimi has no documented system-prompt flag, so standing
// instructions are installed by GetAgentHooks as a project instruction file
// instead of being passed in argv.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) (cmd []string, err error) {
	binary, err := p.kimiBinary(ctx)
	if err != nil {
		return nil, err
	}

	cmd = make([]string, 0, 6)
	cmd = append(cmd, binary)
	appendApprovalFlags(&cmd, cfg.Permissions)
	appendModelFlag(&cmd, cfg.Config)
	return cmd, nil
}

// GetPromptDeliveryStrategy reports that AO should inject prompted Kimi tasks
// into the interactive terminal after startup. Kimi's `-p/--prompt` mode is
// non-interactive and does not open the TUI.
func (p *Plugin) GetPromptDeliveryStrategy(ctx context.Context, _ ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return ports.PromptDeliveryAfterStart, nil
}

// PromptReadinessHints waits for Kimi's interactive prompt before AO injects
// the worker's first task.
func (p *Plugin) PromptReadinessHints(ctx context.Context, _ ports.LaunchConfig) (ports.PromptReadinessHints, error) {
	if err := ctx.Err(); err != nil {
		return ports.PromptReadinessHints{}, err
	}
	return ports.PromptReadinessHints{
		InitialDelay: 750 * time.Millisecond,
		Patterns:     []string{"│ >"},
		PollInterval: 200 * time.Millisecond,
		Timeout:      90 * time.Second,
		Lines:        80,
	}, nil
}

// GetRestoreCommand rebuilds the argv that continues an existing Kimi session
// when a native Kimi session id is known:
//
//	kimi --session <agentSessionId>
//
// ok is false when no native session id has been captured, so callers fall back
// to fresh launch behavior. Model and approval flags reapply the saved AO
// configuration using the verified Kimi Code 2.2 CLI contract.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, ok bool, err error) {
	if IsImportedHome(cfg.Env[kimiCodeHomeEnv], cfg.DataDir) {
		return nil, false, errors.New("kimi: imported conversations require Chat mode")
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	agentSessionID := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if agentSessionID == "" {
		return nil, false, nil
	}

	binary, err := p.kimiBinary(ctx)
	if err != nil {
		return nil, false, err
	}
	cmd = make([]string, 0, 6)
	cmd = append(cmd, binary)
	appendApprovalFlags(&cmd, cfg.Permissions)
	appendModelFlag(&cmd, cfg.Config)
	cmd = append(cmd, "--session", agentSessionID)
	return cmd, true, nil
}

// appendApprovalFlags reapplies the pinned policy. Kimi Code 2.2's CLI
// accepts --auto/--yolo and --model alongside --session (verified --help).
// The strict native history probe rejects older incompatible CLI contracts
// before an automatic refresh can stop the existing process.
func appendApprovalFlags(cmd *[]string, permissions ports.PermissionMode) {
	switch normalizePermissionMode(permissions) {
	case ports.PermissionModeDefault:
		// No flag: defer to the user's Kimi config/default behavior.
	case ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
		*cmd = append(*cmd, "--auto")
	case ports.PermissionModeBypassPermissions:
		*cmd = append(*cmd, "-y")
	}
}

// appendModelFlag appends `--model <model>` when a role-specific model
// override is configured. A blank/whitespace-only value means no override was
// configured, so the flag is omitted and Kimi's own default model applies.
func appendModelFlag(cmd *[]string, cfg ports.AgentConfig) {
	if model := strings.TrimSpace(cfg.Model); model != "" {
		*cmd = append(*cmd, "--model", model)
	}
}

func normalizePermissionMode(mode ports.PermissionMode) ports.PermissionMode {
	switch mode {
	case ports.PermissionModeDefault,
		ports.PermissionModeAcceptEdits,
		ports.PermissionModeAuto,
		ports.PermissionModeBypassPermissions:
		return mode
	default:
		return ports.PermissionModeDefault
	}
}

var kimiBinarySpec = binaryutil.BinarySpec{
	Label:         "kimi",
	Names:         []string{"kimi"},
	WinNames:      []string{"kimi.cmd", "kimi.exe", "kimi"},
	UnixPaths:     []string{"/usr/local/bin/kimi", "/opt/homebrew/bin/kimi"},
	UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("kimi", []string{".kimi-code", "bin", "kimi"}, []string{".cargo", "bin", "kimi"}),
	NodeManaged:   true,
	WinPaths: []binaryutil.WinPath{
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "kimi.cmd"}},
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "kimi.exe"}},
		{Base: binaryutil.WinHome, Parts: []string{".local", "bin", "kimi.exe"}},
	},
}

// ResolveKimiBinary finds the `kimi` binary, searching PATH then common install
// locations (npm global dirs, ~/.local/bin, Homebrew, and ~/.cargo/bin).
func ResolveKimiBinary(ctx context.Context) (string, error) {
	return binaryutil.ResolveBinary(ctx, kimiBinarySpec)
}

func (p *Plugin) kimiBinary(ctx context.Context) (string, error) {
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()

	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}

	binary, err := ResolveKimiBinary(ctx)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

// InvalidateBinaryResolution forgets the cached executable path, so the next
// launch resolves it again: after AO installs a managed copy, for example.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}
