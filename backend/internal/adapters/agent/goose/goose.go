// Package goose implements the Goose (Block) agent adapter: launching new
// interactive sessions, resuming hook-tracked sessions, installing
// workspace-local lifecycle hooks, and reading hook-derived session info.
//
// Goose (binary "goose") is launched as `goose session`, and AO injects
// prompted tasks after startup. `goose run -t "<text>"` exits after the prompt
// completes, and with --interactive it sends the text, even empty, to the model
// first. Goose has a native
// Claude-Code-style lifecycle hook system (released 2026-05): a plugin directory
// under <workspace>/.agents/plugins/<name>/hooks/hooks.json is auto-discovered
// at startup and its commands run on SessionStart / UserPromptSubmit / Stop /
// etc. AO installs its hooks there, so AO derives native session identity and
// activity from Goose hooks (Tier A), the same way the Codex adapter does.
//
// Permission/approval is controlled by the GOOSE_MODE environment variable
// (auto / approve / chat / smart_approve), not a CLI flag, so non-default modes
// are delivered as an `env GOOSE_MODE=<mode>` argv prefix (the same technique
// the opencode adapter uses for OPENCODE_PERMISSION). The default mode emits no
// prefix so Goose defers to the user's own config.
//
// Note: the AO repo also vendors pressly/goose as its SQLite migration tool,
// but that is a different Go import path; this package's name `goose` only
// collides at the import-alias level, which central wiring resolves.
package goose

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	adapterID = "goose"

	// gooseModeEnvVar is the only permission-control surface Goose honors: the
	// approval mode is read from this process env var, not from any CLI flag.
	gooseModeEnvVar = "GOOSE_MODE"

	// Goose identity probes use a native exec.Cmd. WaitDelay bounds the small
	// pipe-drain window left when a misbehaving candidate leaves stdout/stderr
	// open after its direct process exits; broader process supervision belongs
	// outside this issue.
	gooseIdentityWaitDelay = 100 * time.Millisecond
)

// gooseIdentityProbeTimeout allows a freshly installed binary to finish its
// first launch while macOS assesses it. ResolveBinary's caller can impose a
// shorter deadline, including the readiness coordinator's two-second check.
var gooseIdentityProbeTimeout = time.Minute

// gooseIdentityCommand is kept injectable so identity tests never need to
// launch a real CLI. Production uses direct native execution; in particular,
// it does not wrap Windows candidates in cmd.exe.
var gooseIdentityCommand = runGooseIdentityCommand

func runGooseIdentityCommand(ctx context.Context, binary string, args ...string) ([]byte, error) {
	cmd := aoprocess.CommandContext(ctx, binary, args...) //nolint:gosec // binary is resolved by binaryutil; args are static
	cmd.WaitDelay = gooseIdentityWaitDelay
	return cmd.CombinedOutput()
}

// Plugin is the Goose agent adapter. It is safe for concurrent use; ordinary
// launch and presence calls reuse the binary path cached under binaryMu, while
// explicit resolution refreshes it.
type Plugin struct {
	agentbase.Base
	binaryMu           sync.Mutex
	resolvedBinary     string
	resolvedBinaryInfo os.FileInfo
}

// New returns a ready-to-register Goose adapter.
func New() *Plugin {
	return &Plugin{}
}

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)

// Manifest returns the adapter's static self-description.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:          adapterID,
		Name:        "Goose",
		Description: "Run Goose worker sessions.",
		Version:     "0.0.1",
		Capabilities: []adapters.Capability{
			adapters.CapabilityAgent,
		},
	}
}

// GetConfigSpec reports the per-project agent config keys Goose understands.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	if err := ctx.Err(); err != nil {
		return ports.ConfigSpec{}, err
	}
	return ports.ConfigSpec{
		Fields: []ports.ConfigField{
			{
				Key:         "model",
				Type:        ports.ConfigFieldString,
				Description: "Model override passed to `goose session --model`.",
			},
		},
	}, nil
}

// GetLaunchCommand builds the argv to start a new interactive Goose session:
//
//	[env GOOSE_MODE=<mode>] goose session [--system <text>] [--model <model>]
//
// `goose session` gained --model in 1.46 and --system in 1.49. A Goose not
// known to have a needed flag keeps `goose run ... -t "" --interactive`.
//
// Prompted tasks are delivered after startup by the session manager rather than
// via `-t <prompt>`, because that mode exits when the prompt completes. A
// non-default permission mode is rendered as an `env GOOSE_MODE=<mode>` prefix
// because Goose reads its approval mode from the environment, not from a flag.
// System instructions, when present, are passed via `--system`.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) (cmd []string, err error) {
	binary, err := p.gooseBinary(ctx)
	if err != nil {
		return nil, err
	}

	systemPrompt, err := systemPromptText(cfg)
	if err != nil {
		return nil, err
	}
	var flags []string
	if systemPrompt != "" {
		flags = append(flags, "--system", systemPrompt)
	}
	appendModelFlag(&flags, cfg.Config)

	cmd = append(gooseModeEnvPrefix(cfg.Permissions), binary)
	if gooseSessionLacksFlag(ctx, binary, flags) {
		return append(append(append(cmd, "run"), flags...), "-t", "", "--interactive"), nil
	}
	return append(append(cmd, "session"), flags...), nil
}

// gooseSessionLacksFlag reports whether binary's `session --help` fails to
// confirm the options in flags, a list of name and value pairs.
func gooseSessionLacksFlag(ctx context.Context, binary string, flags []string) bool {
	if len(flags) == 0 {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	help, err := gooseIdentityCommand(probeCtx, binary, "session", "--help")
	if err != nil {
		return true
	}
	listed := strings.Fields(string(help))
	for i := 0; i < len(flags); i += 2 {
		if !slices.Contains(listed, flags[i]) {
			return true
		}
	}
	return false
}

// GetPromptDeliveryStrategy reports that AO should inject prompted Goose tasks
// into the interactive terminal after startup. Goose's `-t <prompt>` mode exits
// after the single prompt completes.
func (p *Plugin) GetPromptDeliveryStrategy(ctx context.Context, _ ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return ports.PromptDeliveryAfterStart, nil
}

// PromptReadinessHints waits for Goose's composer: until it opens, the Enter
// after a typed task becomes a new line and the task is never sent. A first run
// asks about usage data before that, and a typed task would answer the question;
// Goose draws it with ◆, or * without a UTF-8 locale, only until it is answered.
func (p *Plugin) PromptReadinessHints(ctx context.Context, _ ports.LaunchConfig) (ports.PromptReadinessHints, error) {
	if err := ctx.Err(); err != nil {
		return ports.PromptReadinessHints{}, err
	}
	return ports.PromptReadinessHints{
		Patterns:         []string{"Enter to send"},
		PollInterval:     200 * time.Millisecond,
		Timeout:          20 * time.Second,
		Lines:            80,
		RenderedScreen:   true,
		BlockingPatterns: []string{"◆ Share anonymous usage data", "* Share anonymous usage data"},
	}, nil
}

// GetRestoreCommand resumes the exact saved conversation in Goose's
// interactive session command. Unlike run, this stays ready for new input.
// --system is supported by session as well as run (verified session --help).
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, ok bool, err error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	agentSessionID := strings.TrimSpace(cfg.Session.Metadata[ports.MetadataKeyAgentSessionID])
	if agentSessionID == "" {
		return nil, false, nil
	}

	binary, err := p.gooseBinary(ctx)
	if err != nil {
		return nil, false, err
	}

	cmd = append(gooseModeEnvPrefix(cfg.Permissions), binary, "session")
	systemPrompt, err := restoreSystemPromptText(cfg)
	if err != nil {
		return nil, false, err
	}
	if systemPrompt != "" {
		cmd = append(cmd, "--system", systemPrompt)
	}
	appendModelFlag(&cmd, cfg.Config)
	cmd = append(cmd, "--resume", "--session-id", agentSessionID)
	return cmd, true, nil
}

// SessionInfo surfaces Goose hook-derived metadata. Metadata is intentionally
// nil for Goose: callers get the normalized fields directly.
func (p *Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

// systemPromptText returns the system instructions to inject. Goose's `--system`
// flag takes inline text only (no file variant), so a system-prompt file is read
// from disk only when inline instructions are unavailable.
func systemPromptText(cfg ports.LaunchConfig) (string, error) {
	return systemPromptTextFrom(cfg.SystemPrompt, cfg.SystemPromptFile)
}

func restoreSystemPromptText(cfg ports.RestoreConfig) (string, error) {
	return systemPromptTextFrom(cfg.SystemPrompt, cfg.SystemPromptFile)
}

func systemPromptTextFrom(inline, file string) (string, error) {
	if inline != "" {
		return inline, nil
	}
	if file == "" {
		return "", nil
	}
	data, err := os.ReadFile(file) //nolint:gosec // path is AO-owned launch config
	if err != nil {
		return "", errors.Errorf("read %s: %w", file, err)
	}
	if text := strings.TrimSpace(string(data)); text != "" {
		return text, nil
	}
	return "", nil
}

// appendModelFlag appends a trimmed --model flag when a model override is
// configured. Goose pairs a model with a --provider; a bare --model overrides
// the model within the configured provider, which matches AO's single-string
// agentConfig.model contract.
func appendModelFlag(cmd *[]string, cfg ports.AgentConfig) {
	if model := strings.TrimSpace(cfg.Model); model != "" {
		*cmd = append(*cmd, "--model", model)
	}
}

// gooseModeEnvPrefix renders mode as an `env GOOSE_MODE=<mode>` argv prefix, or
// nil for the default mode.
//
// The var must reach Goose as a process env var, not an argv flag. The runtime
// runs the argv through a shell, which execs `env`, which sets the var and execs
// goose. A bare `GOOSE_MODE=...` argv element would not work: the runtime
// shell-quotes every element, and a quoted token is run as a command rather than
// read as an assignment — hence the explicit `env` wrapper. POSIX-only, which
// matches the runtime.
func gooseModeEnvPrefix(mode ports.PermissionMode) []string {
	value := gooseMode(mode)
	if value == "" {
		return nil
	}
	return []string{"env", gooseModeEnvVar + "=" + value}
}

// gooseMode maps an AO permission mode onto Goose's GOOSE_MODE value.
//
//   - default            → "": no env; Goose's own config decides approvals.
//   - accept-edits       → smart_approve: auto-approves safe edits, asks on risk.
//   - auto               → auto: fully autonomous, no approval prompts.
//   - bypass-permissions → auto: Goose's fully-autonomous mode is the nearest
//     equivalent to bypass.
func gooseMode(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits:
		return "smart_approve"
	case ports.PermissionModeAuto:
		return "auto"
	case ports.PermissionModeBypassPermissions:
		return "auto"
	default:
		return ""
	}
}

// gooseBinarySpec locates the goose binary: PATH first, then the install
// script's ~/.local/bin, Homebrew, Cargo, and npm global locations.
var gooseBinarySpec = binaryutil.BinarySpec{
	Label:         "goose",
	Names:         []string{"goose"},
	WinNames:      []string{"goose.exe"},
	UnixPaths:     []string{"/usr/local/bin/goose", "/opt/homebrew/bin/goose"},
	UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("goose", []string{".cargo", "bin", "goose"}),
	NodeManaged:   true,
	WinPaths: []binaryutil.WinPath{
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "goose.exe"}},
		{Base: binaryutil.WinLocalAppData, Parts: []string{"Programs", "goose", "goose.exe"}},
		{Base: binaryutil.WinHome, Parts: []string{".cargo", "bin", "goose.exe"}},
	},
	ValidateIdentity: isOfficialGooseBinary,
}

// ResolveGooseBinary returns the path to the official Block Goose binary, or a
// wrapped ports.ErrAgentBinaryNotFound when no candidate passes identity
// validation.
func ResolveGooseBinary(ctx context.Context) (string, error) {
	return binaryutil.ResolveBinary(ctx, gooseBinarySpec)
}

func isOfficialGooseBinary(ctx context.Context, binary string) bool {
	if err := ctx.Err(); err != nil || binary == "" {
		return false
	}
	if runtime.GOOS == "windows" && !isNativelyLaunchableWindowsGoose(binary) {
		return false
	}

	probeCtx, cancel := context.WithTimeout(ctx, gooseIdentityProbeTimeout)
	defer cancel()
	out, err := gooseIdentityCommand(probeCtx, binary, "--help")
	if probeCtx.Err() != nil || err != nil {
		return false
	}
	return hasGooseHelpCommand(out, "session") && hasGooseHelpCommand(out, "recipe")
}

// hasGooseHelpCommand checks the command list in Goose's help output. Requiring
// both stable Block commands avoids accepting Pressly's migration CLI, whose
// similarly named binary advertises a different command set.
func hasGooseHelpCommand(output []byte, command string) bool {
	command = strings.ToLower(command)
	for _, line := range strings.Split(strings.ToLower(string(output)), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		token := strings.Trim(fields[0], "`'\"")
		if strings.HasPrefix(token, "-") {
			continue
		}
		token = strings.TrimSuffix(token, ":")
		if token == command {
			return true
		}
	}
	return false
}

// isNativelyLaunchableWindowsGoose keeps the identity path native-only. A
// .cmd/.bat shim needs shell-specific launch semantics and is tracked
// separately under #3409; this adapter deliberately does not introduce them.
func isNativelyLaunchableWindowsGoose(path string) bool {
	return strings.EqualFold(filepath.Ext(path), ".exe")
}

func (p *Plugin) gooseBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}

	if cached := p.cachedGooseBinary(); cached != "" {
		return cached, nil
	}

	binary, err := ResolveGooseBinary(ctx)
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}

	p.cacheGooseBinary(binary)
	return binary, nil
}
