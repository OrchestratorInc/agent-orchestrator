// Package freehand integrates the Freehand terminal agent harness.
package freehand

import (
	"context"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	adapterID         = "freehand"
	composerReadyText = "Ask anything"
	workingFooterText = "enter queues a message"
	idleFooterText    = "? for shortcuts"
)

var nativeIDPattern = regexp.MustCompile(`^\d{8}-\d{6}-[0-9a-f]{6}$`)

// Plugin adapts the Freehand CLI to AO's terminal-agent contract.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
}

// New constructs a Freehand adapter.
func New() *Plugin { return &Plugin{} }

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentAuthChecker = (*Plugin)(nil)
var _ ports.AgentBinaryResolver = (*Plugin)(nil)
var _ ports.AgentBinaryResolutionInvalidator = (*Plugin)(nil)
var _ ports.AgentAfterStartPromptBuilder = (*Plugin)(nil)
var _ ports.AgentPromptReadinessProvider = (*Plugin)(nil)
var _ ports.AgentInterruptInputProvider = (*Plugin)(nil)
var _ ports.ContinuousTerminalActivityDetector = (*Plugin)(nil)

// Manifest describes the Freehand adapter.
func (*Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID: adapterID, Name: "Freehand", Version: "0.0.1",
		Description:  "Freehand terminal sessions; Freehand has no tool approval policy, so every permission mode runs without approvals.",
		Capabilities: []adapters.Capability{adapters.CapabilityAgent},
	}
}

// GetConfigSpec exposes Freehand's model override.
func (*Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Model override passed to `freehand --model`.")
}

// GetPromptDeliveryStrategy types the first task into the composer: the
// interactive CLI takes no task argument.
func (*Plugin) GetPromptDeliveryStrategy(ctx context.Context, _ ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	return ports.PromptDeliveryAfterStart, ctx.Err()
}

// BuildAfterStartPrompt sends AO's standing instructions with the first task
// because Freehand has no per-session system-prompt flag.
func (*Plugin) BuildAfterStartPrompt(ctx context.Context, cfg ports.LaunchConfig) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	instructions, err := standingInstructions(cfg.SystemPrompt, cfg.SystemPromptFile)
	if err != nil {
		return "", err
	}
	task := strings.TrimSpace(cfg.Prompt)
	if instructions == "" {
		return task, nil
	}
	return "## Orchestrator Standing Instructions\n\n" + instructions + "\n\n## Orchestrator Task\n\n" + task, nil
}

// PromptReadinessHints waits for this launch's session-start hook and the
// empty composer before typing.
func (*Plugin) PromptReadinessHints(ctx context.Context, _ ports.LaunchConfig) (ports.PromptReadinessHints, error) {
	return ports.PromptReadinessHints{
		RequireReady: true, RequireCurrentLaunchSignal: true, Patterns: []string{composerReadyText},
		PollInterval: 100 * time.Millisecond, Timeout: 30 * time.Second, Lines: 40,
	}, ctx.Err()
}

// InterruptInput cancels a Freehand turn with Escape.
func (*Plugin) InterruptInput() string { return "\x1b" }

// DetectTerminalActivity reads the footer under Freehand's composer: it names
// the queue key while a turn runs and the shortcuts key when idle. Transcript
// text above the composer is never consulted.
func (*Plugin) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	lines := strings.Split(strings.ReplaceAll(output, "\r", "\n"), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		footer := strings.TrimSpace(terminalui.PlainTerminalText(lines[i]))
		if footer == "" {
			continue
		}
		switch {
		case strings.HasSuffix(footer, workingFooterText):
			return domain.ActivityActive, true
		case strings.HasSuffix(footer, idleFooterText):
			return domain.ActivityIdle, true
		}
		return "", false
	}
	return "", false
}

// ContinuouslyDetectTerminalActivity samples the footer while idle too:
// Freehand has no hook for the start of a turn.
func (*Plugin) ContinuouslyDetectTerminalActivity() bool { return true }

// TerminalActivityOptions reads the rendered screen: prompt_toolkit redraws the
// footer with cursor moves, so the raw output's last line is not the footer.
func (*Plugin) TerminalActivityOptions() ports.TerminalActivityOptions {
	return ports.TerminalActivityOptions{PreferStyledOutput: true}
}

// GetLaunchCommand starts a new interactive Freehand session.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	return p.command(ctx, cfg.Config, cfg.AllowedTools, cfg.DisallowedTools)
}

// GetRestoreCommand resumes the exact native session captured by AO's hooks.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	id := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if id == "" {
		return nil, false, nil
	}
	if !nativeIDPattern.MatchString(id) {
		return nil, false, errors.Errorf("freehand: invalid native session ID")
	}
	cmd, err := p.command(ctx, cfg.Config, cfg.AllowedTools, cfg.DisallowedTools)
	if err != nil {
		return nil, false, err
	}
	return append(cmd, "--resume", id), true, nil
}

func (p *Plugin) command(ctx context.Context, cfg ports.AgentConfig, allowed, denied []string) ([]string, error) {
	if len(allowed) != 0 || len(denied) != 0 {
		return nil, errors.Errorf("freehand: tool allow/deny restrictions are not supported")
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	cmd := []string{binary}
	agentbase.AppendModelFlag(&cmd, cfg, "--model")
	return cmd, nil
}

// SessionInfo reports the native identity captured by AO's hooks.
func (*Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

var freehandBinarySpec = binaryutil.BinarySpec{
	Label:         "freehand",
	Names:         []string{"freehand"},
	WinNames:      []string{"freehand.exe", "freehand"},
	UnixPaths:     []string{"/usr/local/bin/freehand", "/opt/homebrew/bin/freehand"},
	UnixHomePaths: [][]string{{".local", "bin", "freehand"}},
	WinPaths:      []binaryutil.WinPath{{Base: binaryutil.WinHome, Parts: []string{".local", "bin", "freehand.exe"}}},
}

// ResolveBinary locates and caches the Freehand executable.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}
	binary, err := binaryutil.ResolveBinary(ctx, freehandBinarySpec)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

// InvalidateBinaryResolution clears the cached Freehand executable path.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}
