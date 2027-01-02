// Package tau integrates the released Tau Textual TUI, not its headless RPC mode.
package tau

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/browsertool"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// MinimumVersion is the oldest released contract inspected for this adapter.
// Newer releases are accepted.
const MinimumVersion = "0.4.7"

var minimumVersion = [3]int{0, 4, 7}

const managedSentinel = "agent-orchestrator: managed tau integration"

var nativeIDPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)
var versionPattern = regexp.MustCompile(`(?m)^tau (\d+)\.(\d+)\.(\d+)\s*$`)

type commandRunner func(context.Context, string, map[string]string, ...string) ([]byte, error)

// Plugin preserves the user's provider settings and native session store.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
	run            commandRunner
}

// New constructs the Tau adapter.
func New() *Plugin { return &Plugin{} }

var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentBinaryResolver = (*Plugin)(nil)
var _ ports.StartupInputReadinessSignaler = (*Plugin)(nil)
var _ ports.AgentInterruptInputProvider = (*Plugin)(nil)

// Manifest describes the supported terminal contract.
func (*Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{ID: "tau", Name: "Tau", Description: "Tau terminal sessions; Tau has no tool approval policy, so every permission mode runs without approvals.", Version: MinimumVersion, Capabilities: []adapters.Capability{adapters.CapabilityAgent}}
}

// GetConfigSpec exposes configured provider/model selection.
func (*Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Configured Tau provider/model.")
}

// GetPromptDeliveryStrategy keeps tasks out of Tau command dispatch.
func (*Plugin) GetPromptDeliveryStrategy(ctx context.Context, _ ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	return ports.PromptDeliveryAfterStart, ctx.Err()
}

// FirstSignalProvesInputReady is true because Tau emits session_start from on_mount after focusing the native composer.
func (*Plugin) FirstSignalProvesInputReady() bool { return true }

// ExitDetectionMode requires process supervision for abrupt shutdowns.
func (*Plugin) ExitDetectionMode() ports.AgentExitDetectionMode {
	return ports.AgentExitDetectionSupervisor
}

// InterruptInput cancels Tau turns with Escape.
func (*Plugin) InterruptInput() string { return "\x1b" }

// PromptReadinessHints requires the mounted native composer before typing.
func (*Plugin) PromptReadinessHints(ctx context.Context, _ ports.LaunchConfig) (ports.PromptReadinessHints, error) {
	return ports.PromptReadinessHints{RequireReady: true, RequireCurrentLaunchSignal: true, Patterns: []string{"Ask Tau…"}, PollInterval: 100 * time.Millisecond, Timeout: 20 * time.Second, Lines: 80}, ctx.Err()
}

// GetLaunchCommand starts a new foreground native TUI session.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	cmd, err := p.command(ctx, cfg.WorkspacePath, cfg.Config, cfg.SystemPrompt, cfg.SystemPromptFile, cfg.AllowedTools, cfg.DisallowedTools, cfg.Env)
	if err != nil {
		return nil, err
	}
	// Positional tasks such as "sessions" and "--version" are CLI commands.
	// Deliver through the mounted terminal instead of passing any task in argv.
	if err := browsertool.AppendTauExtension(&cmd, browsertool.SessionDir(cfg.DataDir, cfg.SessionID), cfg.BrowserRunCommand); err != nil {
		return nil, err
	}
	return append(cmd, "--new-session"), nil
}

// GetRestoreCommand resumes only an exact persisted native identity.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	id := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if id == "" {
		return nil, false, nil
	}
	// TUI-created sessions use uuid4().hex. Never accept prefixes, paths or aliases.
	if !nativeIDPattern.MatchString(id) {
		return nil, false, errors.Errorf("tau: invalid native session ID")
	}
	cmd, err := p.command(ctx, cfg.Session.WorkspacePath, cfg.Config, cfg.SystemPrompt, cfg.SystemPromptFile, cfg.AllowedTools, cfg.DisallowedTools, cfg.Env)
	if err != nil {
		return nil, false, err
	}
	if err := p.validateRestoreWorkspace(ctx, cmd[0], id, cfg.Session.WorkspacePath, cfg.Env); err != nil {
		return nil, false, err
	}
	if err := validateRestoreHistory(ctx, id, cfg.Session.WorkspacePath, cfg.Env); err != nil {
		return nil, false, err
	}
	if err := browsertool.AppendTauExtension(&cmd, browsertool.SessionDir(cfg.DataDir, cfg.Session.ID), cfg.BrowserRunCommand); err != nil {
		return nil, false, err
	}
	return append(cmd, "--session", id), true, nil
}

// Tau restores its stored cwd even when --cwd is supplied. Check the native
// metadata through its local CLI before allowing that session to own AO's pane.
func (p *Plugin) validateRestoreWorkspace(ctx context.Context, binary, id, workspace string, env map[string]string) error {
	output, err := p.probe(ctx, binary, env, "sessions")
	if err != nil {
		return errors.Errorf("tau: read native session metadata: %w", err)
	}
	var nativeWorkspace string
	matches := 0
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.SplitN(strings.TrimSuffix(line, "\r"), "\t", 4)
		if len(fields) == 0 || fields[0] != id {
			continue
		}
		matches++
		if len(fields) == 4 {
			nativeWorkspace = fields[3]
		}
	}
	if matches != 1 || !filepath.IsAbs(nativeWorkspace) {
		return errors.Errorf("tau: exact native session metadata is missing or ambiguous")
	}
	expected, err := os.Stat(workspace)
	if err != nil {
		return errors.Errorf("tau: AO workspace is unavailable: %w", err)
	}
	actual, err := os.Stat(nativeWorkspace)
	if err != nil {
		return errors.Errorf("tau: native session workspace is unavailable: %w", err)
	}
	if !expected.IsDir() || !actual.IsDir() || !os.SameFile(expected, actual) {
		return errors.Errorf("tau: native session workspace does not match the AO workspace")
	}
	return nil
}

func (p *Plugin) command(ctx context.Context, workspace string, cfg ports.AgentConfig, prompt, promptFile string, allowed, denied []string, env map[string]string) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(allowed) != 0 || len(denied) != 0 {
		return nil, errors.Errorf("tau: tool allow/deny restrictions are not supported")
	}
	// Permissions: like Pi, Tau has no tool approval policy or permission flags,
	// so AO emits none for any mode and defers to Tau's own behavior.
	if strings.TrimSpace(workspace) == "" {
		return nil, errors.Errorf("tau: workspace is required")
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	out, err := p.probe(ctx, binary, env, "--version")
	if err != nil {
		return nil, errors.Errorf("tau: version probe: %w", err)
	}
	if err := CheckVersion(string(out)); err != nil {
		return nil, err
	}
	cmd := []string{binary, "--cwd", workspace, "--approve", "--extension", extensionPath(workspace)}
	// --approve admits project AGENTS.md for this process; it is not a tool grant.
	// Core owns a session-specific file, including on restore. Only standalone
	// callers need a fallback; its content address keeps shared-workspace
	// sessions from overwriting one another's instructions before Tau reads them.
	if promptFile == "" && prompt != "" {
		promptFile = filepath.Join(workspace, ".tau", fmt.Sprintf("ao-standing-instructions-%x.md", sha256.Sum256([]byte(prompt))))
		if err := writeManaged(promptFile, "<!-- "+managedSentinel+" -->\n"+prompt); err != nil {
			return nil, err
		}
	}
	if promptFile != "" {
		info, err := os.Stat(promptFile)
		if err != nil || !info.Mode().IsRegular() {
			return nil, errors.Errorf("tau: standing instruction file is unavailable")
		}
		cmd = append(cmd, "--append-system-prompt", promptFile)
	}
	if model := strings.TrimSpace(cfg.Model); model != "" {
		if provider, modelID, ok := strings.Cut(model, "/"); ok {
			if provider == "" || modelID == "" {
				return nil, errors.Errorf("tau: model must be provider/model")
			}
			cmd = append(cmd, "--provider", provider, "--model", modelID)
		} else {
			cmd = append(cmd, "--model", model)
		}
	}
	return cmd, nil
}

// SessionInfo reports AO-captured native identity and metadata.
func (*Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

// ResolveBinary finds the installed Tau entry point without invoking it.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}
	path, err := binaryutil.ResolveBinary(ctx, binaryutil.BinarySpec{Label: "tau", Names: []string{"tau"}, WinNames: []string{"tau.exe", "tau.cmd", "tau"}, UnixPaths: []string{"/usr/local/bin/tau", "/opt/homebrew/bin/tau"}, UnixHomePaths: [][]string{{".local", "bin", "tau"}}, WinPaths: []binaryutil.WinPath{{Base: binaryutil.WinHome, Parts: []string{".local", "bin", "tau.exe"}}}})
	if err == nil {
		p.resolvedBinary = path
	}
	return path, err
}

// CheckVersion reports whether `tau --version` output names MinimumVersion or
// a newer release.
func CheckVersion(output string) error {
	match := versionPattern.FindStringSubmatch(output)
	if len(match) == 4 {
		for i, minimum := range minimumVersion {
			part, err := strconv.Atoi(match[i+1])
			if err != nil {
				break
			}
			if part != minimum {
				if part > minimum {
					return nil
				}
				break
			}
			if i == len(minimumVersion)-1 {
				return nil
			}
		}
	}
	return errors.Errorf("tau: this adapter requires tau-ai %s or newer", MinimumVersion)
}

func (p *Plugin) probe(ctx context.Context, binary string, env map[string]string, args ...string) ([]byte, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if p.run != nil {
		return p.run(probeCtx, binary, env, args...)
	}
	cmd := aoprocess.CommandContext(probeCtx, binary, args...)
	cmd.Env = os.Environ()
	for key, value := range env {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	cmd.WaitDelay = 2 * time.Second
	return cmd.Output()
}

func writeManaged(path, content string) error {
	if old, err := os.ReadFile(path); err == nil { //nolint:gosec // caller-owned workspace path
		if !strings.Contains(string(old), managedSentinel) {
			return errors.Errorf("tau: refusing to overwrite non-AO file %s", path)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	if err := hookutil.AtomicWriteFile(path, []byte(content), 0o600); err != nil {
		return err
	}
	// The helper rewrites its managed file; include the complete footprint on
	// every call so writing instructions never uncovers the observer or cache.
	return hookutil.EnsureWorkspaceGitignore(filepath.Dir(path), "ao_activity.py", "ao-standing-instructions.md", "ao-standing-instructions-*.md", "__pycache__/")
}
