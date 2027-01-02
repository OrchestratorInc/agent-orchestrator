// Package cline implements the Cline CLI agent adapter: launching terminal
// sessions, resuming sessions by native session id, installing workspace-local
// Cline hooks, and reading hook-derived session info.
//
// Cline is an autonomous coding agent that runs in the terminal (binary
// "cline", installed via `npm i -g cline`). AO opens Cline's normal terminal UI
// and delivers prompted worker tasks after startup so dashboard terminal
// attachments stay readable and Cline's startup command parser is bypassed.
//
// AO-managed sessions prefer native session identity from Cline hooks (the
// workspace-local `.clinerules/hooks/` executable scripts AO installs). Interactive
// hooks carry root session IDs, but shared hubs can reuse the starting session's
// AO environment for other sessions, misattributing identity and activity (#7478).
// Restore therefore retains history recovery scoped to the session's unique
// worktree; hooks alone do not reliably bind interactive TUI sessions.
package cline

import (
	"context"
	"encoding/json"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Plugin is the Cline agent adapter. It is safe for concurrent use; the binary
// path is resolved once and cached under binaryMu.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
}

// New returns a ready-to-register Cline adapter.
func New() *Plugin {
	return &Plugin{}
}

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentNativeRestoreCommand = (*Plugin)(nil)
var _ ports.ContinuousTerminalActivityDetector = (*Plugin)(nil)
var _ ports.AgentRuntimeLaunchEnv = (*Plugin)(nil)

// Manifest returns the adapter's static self-description.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:          "cline",
		Name:        "Cline",
		Description: "Run Cline worker sessions.",
		Version:     "0.0.1",
		Capabilities: []adapters.Capability{
			adapters.CapabilityAgent,
		},
	}
}

// GetConfigSpec reports the per-project agent config keys Cline understands.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	if err := ctx.Err(); err != nil {
		return ports.ConfigSpec{}, err
	}
	return ports.ConfigSpec{
		Fields: []ports.ConfigField{
			{
				Key:         "model",
				Type:        ports.ConfigFieldString,
				Description: "Model override passed to `cline --model`.",
			},
		},
	}, nil
}

// GetLaunchCommand builds the argv to start a new interactive Cline session.
// Prompted worker tasks are injected after startup; passing them in argv makes
// Cline's startup parser reject short prompts such as "hi" as unknown commands.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) (cmd []string, err error) {
	binary, err := p.clineBinary(ctx)
	if err != nil {
		return nil, err
	}

	cmd = []string{binary}
	appendApprovalFlags(&cmd, cfg.Permissions)
	appendModelFlag(&cmd, cfg.Config)

	if cfg.SystemPrompt != "" {
		cmd = append(cmd, "-s", cfg.SystemPrompt)
	}

	return cmd, nil
}

// GetPromptDeliveryStrategy reports that AO should inject prompted Cline tasks
// into the interactive terminal after startup.
func (p *Plugin) GetPromptDeliveryStrategy(ctx context.Context, _ ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return ports.PromptDeliveryAfterStart, nil
}

// PromptReadinessHints waits briefly for Cline's interactive prompt before AO
// injects the worker's first task.
func (p *Plugin) PromptReadinessHints(ctx context.Context, _ ports.LaunchConfig) (ports.PromptReadinessHints, error) {
	if err := ctx.Err(); err != nil {
		return ports.PromptReadinessHints{}, err
	}
	return ports.PromptReadinessHints{
		InitialDelay: 750 * time.Millisecond,
		Patterns: []string{
			"What can I do for you?",
			"Ask anything...",
			"Plan something...",
		},
		PollInterval:   200 * time.Millisecond,
		Timeout:        30 * time.Second,
		Lines:          80,
		RenderedScreen: true,
	}, nil
}

// AugmentRuntimeLaunchEnv skips the folder-trust question, asked for every new worktree, and the promo notices: both consume the first task.
func (p *Plugin) AugmentRuntimeLaunchEnv(env map[string]string, _ string, _ domain.SessionID, _ string) {
	env["CLINE_TRUST_WORKSPACE"] = "1"
	env["CLINE_DISABLE_CLINE_PASS_NOTICE"] = "1"
}

// GetRestoreCommand rebuilds the argv that continues an existing Cline session:
// `cline [approval flags] --id <agentSessionId>`. Resumes are interactive
// because no prompt is supplied here. History validates the stored native id
// and recovers missing or stale ids by this session's unique worktree.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, ok bool, err error) {
	cmd, _, ok, err = p.GetRestoreCommandWithSessionID(ctx, cfg)
	return cmd, ok, err
}

// GetRestoreCommandWithSessionID returns the native identity selected by the
// command so the manager validates recovered history rather than stale metadata.
func (p *Plugin) GetRestoreCommandWithSessionID(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, agentSessionID string, ok bool, err error) {
	if cfg.Session.Metadata[ports.MetadataKeyImportSourceNativeID] != "" {
		return p.importedRestoreCommand(ctx, cfg)
	}
	if err := ctx.Err(); err != nil {
		return nil, "", false, err
	}
	binary, err := p.clineBinary(ctx)
	if err != nil {
		return nil, "", false, err
	}

	agentSessionID = strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if strings.TrimSpace(cfg.Session.WorkspacePath) != "" {
		var savedHistory bool
		if agentSessionID != "" {
			// Valid stored conversations need no global scan and may be older
			// than the bounded recovery window.
			savedHistory, _ = p.NativeConversationExists(ctx, cfg.Session, agentSessionID, nil)
		}
		if !savedHistory {
			recoveredID, historyErr := clineHistorySessionID(ctx, binary, cfg.Session.WorkspacePath, agentSessionID)
			if historyErr == nil {
				agentSessionID = recoveredID
			} else if ctx.Err() != nil {
				return nil, "", false, ctx.Err()
			} else {
				// Recovery is best effort: retain a stored ID when available,
				// otherwise let the manager choose its normal fresh-launch fallback.
				slog.Default().WarnContext(ctx, "cline: history lookup failed; skipping recovery",
					"sessionID", cfg.Session.ID, "error", historyErr)
			}
		}
	}
	if agentSessionID == "" {
		return nil, "", false, nil
	}

	cmd = make([]string, 0, 8)
	cmd = append(cmd, binary)
	appendApprovalFlags(&cmd, cfg.Permissions)
	appendModelFlag(&cmd, cfg.Config)
	if cfg.SystemPrompt != "" {
		cmd = append(cmd, "-s", cfg.SystemPrompt)
	}
	cmd = append(cmd, "--id", agentSessionID)
	return cmd, agentSessionID, true, nil
}

// clineHistorySessionID prefers a stored native id present in the workspace's
// recent history, falling back to its newest entry when the id is missing or
// stale. Cline history is global; the bounded recovery window avoids scanning
// every project. AO gives each session its own worktree, so history from another
// cwd must never be used to recover its conversation.
func clineHistorySessionID(ctx context.Context, binary, workspacePath, storedID string) (string, error) {
	// Stored native history is checked directly before this recovery lookup.
	// Missing hook IDs can only be recovered from the 100 most recent entries.
	cmd := aoprocess.CommandContext(ctx, binary, "history", "--json", "--limit", "100") //nolint:gosec // binary is adapter-resolved; args are static
	cmd.Dir = workspacePath
	out, err := cmd.Output()
	if err != nil {
		return "", errors.Errorf("cline: read session history: %w", err)
	}

	var history []struct {
		SessionID string `json:"sessionId"`
		CWD       string `json:"cwd"`
	}
	if err := json.Unmarshal(out, &history); err != nil {
		return "", errors.Errorf("cline: parse session history: %w", err)
	}
	want := filepath.Clean(workspacePath)
	var newestID string
	for _, entry := range history {
		id := strings.TrimSpace(entry.SessionID)
		if filepath.Clean(strings.TrimSpace(entry.CWD)) == want && id != "" && len(id) <= maxHookSessionIDLen {
			if id == storedID {
				return id, nil
			}
			if newestID == "" {
				newestID = id
			}
		}
	}
	return newestID, nil
}

// SessionInfo surfaces Cline hook-derived metadata. Metadata is intentionally
// nil for Cline: callers get the normalized fields directly.
func (p *Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

var clineBinarySpec = binaryutil.BinarySpec{
	Label:         "cline",
	Names:         []string{"cline"},
	WinNames:      []string{"cline.cmd", "cline.exe", "cline"},
	UnixPaths:     []string{"/usr/local/bin/cline", "/opt/homebrew/bin/cline"},
	UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("cline"),
	NodeManaged:   true,
	WinPaths: []binaryutil.WinPath{
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "cline.cmd"}},
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "cline.exe"}},
	},
}

// ResolveClineBinary returns the path to the cline binary on this machine,
// searching PATH then a handful of well-known install locations (Homebrew, npm
// global). It returns a wrapped ports.ErrAgentBinaryNotFound when cline is absent.
func ResolveClineBinary(ctx context.Context) (string, error) {
	return binaryutil.ResolveBinary(ctx, clineBinarySpec)
}

func (p *Plugin) clineBinary(ctx context.Context) (string, error) {
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()

	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}

	binary, err := ResolveClineBinary(ctx)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

func appendModelFlag(cmd *[]string, cfg ports.AgentConfig) {
	if model := strings.TrimSpace(cfg.Model); model != "" {
		*cmd = append(*cmd, "--model", model)
	}
}

func appendApprovalFlags(cmd *[]string, permissions ports.PermissionMode) {
	switch ports.NormalizePermissionMode(permissions) {
	case ports.PermissionModeDefault:
		// No flag: defer to the user's Cline config/default behavior.
	case ports.PermissionModeAcceptEdits:
		// Edit-accepting mode: turn on Cline's auto-approval so edits are
		// applied without prompting, matching the AcceptEdits semantics every
		// other adapter uses (the more-permissive, edit-accepting mode).
		*cmd = append(*cmd, "--auto-approve", "true")
	case ports.PermissionModeAuto:
		// Auto-approve every tool for unattended runs.
		*cmd = append(*cmd, "--auto-approve", "true")
	case ports.PermissionModeBypassPermissions:
		// Bypass maps onto --auto-approve, not --yolo: Cline's --yolo forces
		// headless plain-text output (exit-when-complete), which contradicts
		// this adapter's TUI assumptions (readiness hints, terminal activity
		// detection, and after-start prompt injection). See #4944.
		*cmd = append(*cmd, "--auto-approve", "true")
	}
}

// InvalidateBinaryResolution forgets the cached executable path, so the next
// launch resolves it again: after AO installs a managed copy, for example.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}
