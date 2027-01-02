// Package codex implements the Codex agent adapter: launching new sessions,
// resuming hook-tracked sessions, installing workspace-local hooks, and reading
// hook-derived session info.
//
// AO-managed sessions derive native session identity and display
// metadata from Codex hooks instead of transcript/cache scans.
package codex

import (
	"context"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/pelletier/go-toml/v2"
	"golang.org/x/sync/singleflight"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/authprobe"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentruntime"
)

// Plugin is the Codex agent adapter. It is safe for concurrent use; overlapping
// binary lookups share one result, and a found path is cached under binaryMu.
type Plugin struct {
	agentbase.Base
	binaryMu         sync.Mutex
	resolvedBinary   string
	binaryGeneration int
	binaryLookups    singleflight.Group
}

// New returns a ready-to-register Codex adapter.
func New() *Plugin {
	return &Plugin{}
}

// EmitsSubmitActivity signals Codex fires a user-prompt-submit hook under AO's
// launch. See ports.SubmitActivitySignaler.
func (p *Plugin) EmitsSubmitActivity() bool { return true }

// InterruptKey uses Ctrl+C to cancel work without closing Codex.
func (*Plugin) InterruptKey() string { return "\x03" }

// EmitsSemanticMessageAcceptance reports that the Codex prompt hook includes
// the accepted prompt, allowing AO delivery ids to be correlated semantically.
func (p *Plugin) EmitsSemanticMessageAcceptance() bool { return true }

// EmitsBlockedActivity is false: codex reports permission prompts as
// waiting_input — it installs no post-tool-use hook, so a blocked state could
// never be cleared mid-turn. confirmActive must not nudge it (an Enter could
// answer a pending decision it cannot report as blocked). See
// ports.BlockedActivitySignaler.
func (p *Plugin) EmitsBlockedActivity() bool { return false }

// ExitDetectionMode opts Codex into AO's process supervisor. Codex hooks
// expose turn boundaries but no reliable session-end event.
func (p *Plugin) ExitDetectionMode() ports.AgentExitDetectionMode {
	return ports.AgentExitDetectionSupervisor
}

// SteersActiveTurn is true: submitting input to the codex TUI mid-turn steers
// the running turn rather than being swallowed or queued, so AO may write an
// unsolicited coordination message into an active codex session. See
// ports.ActiveTurnSteerer.
func (p *Plugin) SteersActiveTurn() bool { return true }

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)
var _ ports.ActiveTurnSteerer = (*Plugin)(nil)
var _ ports.AgentAuthChecker = (*Plugin)(nil)
var _ ports.AgentInterfaceHandoff = (*Plugin)(nil)
var _ ports.AgentInterfaceHandoffHistoryProbe = (*Plugin)(nil)
var _ ports.TerminalActivityDetector = (*Plugin)(nil)
var _ ports.EmptyComposerDetector = (*Plugin)(nil)
var _ ports.TerminalSurfaceInspector = (*Plugin)(nil)
var _ ports.AgentBinaryResolutionInvalidator = (*Plugin)(nil)

// ComposerIsEmpty recognizes Codex's blank composer or its dim placeholder.
// Normal text after the prompt marker is treated as a human draft and causes
// optional semantic handoff collection to fail closed.
func (p *Plugin) ComposerIsEmpty(output string) bool {
	return p.InspectTerminalSurface(output).Composer == ports.TerminalComposerEmpty
}

// Manifest returns the adapter's static self-description.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:          "codex",
		Name:        "Codex",
		Description: "Run Codex worker sessions.",
		Version:     "0.0.1",
		Capabilities: []adapters.Capability{
			adapters.CapabilityAgent,
		},
	}
}

// GetConfigSpec reports the per-project agent config keys Codex understands:
// a model override and a reasoning-effort override (forwarded as
// `-c model_reasoning_effort=<effort>`; empty defers to the model default).
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelEffortConfigSpec(ctx,
		"Model override passed to `codex --model`.",
		"Reasoning effort override passed to `codex -c model_reasoning_effort`.")
}

// GetLaunchCommand builds the argv to start a new Codex session, applying the
// no-update-check, hook-trust bypass, and approval flags, AO's session-flag
// activity hooks, the workspace trust override, optional system-prompt
// instructions, and the initial prompt (passed after `--` so a leading "-" is
// not read as a flag).
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) (cmd []string, err error) {
	binary, err := p.codexBinary(ctx)
	if err != nil {
		return nil, err
	}

	var providerArgs []string
	if err := appendSessionHookFlags(&providerArgs); err != nil {
		return nil, err
	}
	appendTerminalCompatibilityFlags(&providerArgs)
	appendReasoningEffortFlag(&providerArgs, cfg.Config.Effort)
	appendFastTierFlag(&providerArgs, cfg.Config.Launch)
	if err := appendEndpointFlags(&providerArgs, cfg.Env, cfg.DataDir); err != nil {
		return nil, err
	}
	return agentruntime.BuildLaunchCommand(agentruntime.LaunchConfig{
		Harness:          agentruntime.HarnessCodex,
		Binary:           binary,
		WorkspacePath:    cfg.WorkspacePath,
		Model:            cfg.Config.Model,
		Prompt:           cfg.Prompt,
		SystemPrompt:     cfg.SystemPrompt,
		SystemPromptFile: cfg.SystemPromptFile,
		Permission:       agentruntime.PermissionPolicy(cfg.Permissions),
		ProviderArgs:     providerArgs,
	})
}

// GetRestoreCommand rebuilds the argv that continues an existing Codex
// session: `codex resume <agentSessionId>`. ok is false when the hook-derived
// native session id has not landed yet, so callers can fall back to fresh
// launch behavior.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, ok bool, err error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if _, ok := agentruntime.RestoreIdentity(
		agentruntime.HarnessCodex,
		cfg.Session.ID,
		cfg.Session.Metadata,
	); !ok {
		return nil, false, nil
	}
	binary, err := p.codexBinary(ctx)
	if err != nil {
		return nil, false, err
	}

	var providerArgs []string
	if err := appendSessionHookFlags(&providerArgs); err != nil {
		return nil, false, err
	}
	appendTerminalCompatibilityFlags(&providerArgs)
	appendReasoningEffortFlag(&providerArgs, cfg.Config.Effort)
	appendFastTierFlag(&providerArgs, cfg.Config.Launch)
	if err := appendEndpointFlags(&providerArgs, cfg.Env, cfg.DataDir); err != nil {
		return nil, false, err
	}
	return agentruntime.BuildRestoreCommand(agentruntime.RestoreConfig{
		Harness:          agentruntime.HarnessCodex,
		Binary:           binary,
		SessionID:        cfg.Session.ID,
		Metadata:         cfg.Session.Metadata,
		WorkspacePath:    cfg.Session.WorkspacePath,
		Model:            cfg.Config.Model,
		Prompt:           cfg.Prompt,
		SystemPrompt:     cfg.SystemPrompt,
		SystemPromptFile: cfg.SystemPromptFile,
		Permission:       agentruntime.PermissionPolicy(cfg.Permissions),
		ProviderArgs:     providerArgs,
	})
}

// appendFastTierFlag starts Codex on its faster service tier. "priority" is the
// tier's id in Codex's own model list and session records.
func appendFastTierFlag(args *[]string, launch domain.AgentLaunchOptions) {
	switch {
	case launch.FastMode:
		*args = append(*args, "-c", "service_tier="+codexTOMLConfigString("priority"))
	case launch.FastModeOff:
		*args = append(*args, "-c", "service_tier="+codexTOMLConfigString("default"))
	}
}

func appendReasoningEffortFlag(args *[]string, effort string) {
	if effort = strings.TrimSpace(effort); effort != "" {
		*args = append(*args, "-c", "model_reasoning_effort="+codexTOMLConfigString(effort))
	}
}

// SessionInfo surfaces Codex hook-derived metadata. Metadata is intentionally
// nil for Codex: callers get the normalized fields directly.
func (p *Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

// NativeConversationID bridges Codex's terminal resume id and app-server thread
// id. Codex uses the same native thread UUID on both surfaces; a TUI source must
// have reported it through its hook before it can switch without losing context.
func (p *Plugin) NativeConversationID(
	ctx context.Context,
	session ports.SessionRef,
	currentMode domain.SessionMode,
	providerConversationID string,
) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if currentMode == domain.SessionModeChat {
		id := strings.TrimSpace(providerConversationID)
		return id, id != "", nil
	}
	id := strings.TrimSpace(session.Metadata[ports.MetadataKeyAgentSessionID])
	return id, id != "", nil
}

// NativeConversationExists distinguishes a Codex thread UUID from a thread
// that app-server can actually resume. Codex returns the UUID from thread/start
// before the first user message materializes a rollout; thread/resume rejects
// that reserved-only UUID with "no rollout found for thread id".
//
// Active rollouts live below CODEX_HOME/sessions. Archived rollouts are
// deliberately excluded because Codex also rejects them from thread/resume.
// We only establish that a non-empty rollout exists; Codex remains responsible
// for parsing its own provider state.
func (p *Plugin) NativeConversationExists(
	ctx context.Context,
	_ ports.SessionRef,
	nativeConversationID string,
	env map[string]string,
) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	id, valid := canonicalCodexThreadID(nativeConversationID)
	if !valid {
		return false, nil
	}
	codexHome := strings.TrimSpace(env["CODEX_HOME"])
	if codexHome == "" {
		codexHome = strings.TrimSpace(os.Getenv("CODEX_HOME"))
	}
	if codexHome == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return false, errors.Errorf("codex: resolve rollout root: %w", err)
		}
		codexHome = filepath.Join(home, ".codex")
	}

	found := false
	sessionsDir := filepath.Join(codexHome, "sessions")
	// An account home links its sessions to the computer's own; WalkDir does
	// not descend into a root that is itself a link.
	if resolved, err := filepath.EvalSymlinks(sessionsDir); err == nil {
		sessionsDir = resolved
	}
	err := filepath.WalkDir(sessionsDir, func(_ string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.IsDir() || !codexRolloutNameMatches(entry.Name(), id) {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() && info.Size() > 0 {
			found = true
			return fs.SkipAll
		}
		return nil
	})
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("codex: inspect rollout root %s: %w", sessionsDir, err)
	}
	return found, nil
}

func canonicalCodexThreadID(value string) (string, bool) {
	parsed, err := uuid.Parse(strings.TrimSpace(value))
	if err != nil {
		return "", false
	}
	return parsed.String(), true
}

func codexRolloutNameMatches(name, nativeConversationID string) bool {
	if !strings.HasPrefix(name, "rollout-") {
		return false
	}
	suffix := "-" + nativeConversationID + ".jsonl"
	return strings.HasSuffix(name, suffix) || strings.HasSuffix(name, suffix+".zst")
}

// AuthStatus checks Codex's local login state without making a model call.
func (p *Plugin) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	binary, err := p.codexBinary(ctx)
	if err != nil {
		return ports.AgentAuthStatusUnknown, err
	}
	if provider, ok := customModelProvider(); ok {
		// `codex login status` only covers the OpenAI login, which this provider does not use.
		if provider.EnvKey != "" && authprobe.CredentialEnvironment(ctx, domain.AgentAccountMethodAPIKey, provider.EnvKey) != "" {
			return ports.AgentAuthStatusConfigured, nil
		}
		return ports.AgentAuthStatusUnknown, nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	started := time.Now()
	cmd := aoprocess.CommandContext(probeCtx, binary, "login", "status")
	// The probe sees what Codex sessions see, without a key AO holds back.
	cmd.Env = authprobe.Environ(ctx, agentlaunch.ProcessEnvForLaunchBinary(probeCtx, binary))
	out, err := cmd.CombinedOutput()
	status, recognized := codexAuthStatusFromOutput(out)
	if !recognized {
		status = ports.AgentAuthStatusUnknown
	}
	ports.RecordAuthDiagnostic(ctx, authprobe.CommandStep(binary, []string{"login", "status"}, status, err, probeCtx.Err(), started))
	if probeCtx.Err() != nil {
		return ports.AgentAuthStatusUnknown, probeCtx.Err()
	}
	if recognized {
		if status == ports.AgentAuthStatusAuthorized {
			evidence := domain.CommandSource(binary, "login", "status").WithMethod(codexLoginMethod(out))
			if evidence.Method == domain.AgentAccountMethodAccount {
				evidence.Email, evidence.Name = codexLoginIdentity(ctx)
			}
			ports.RecordAuthEvidence(ctx, evidence)
		}
		return status, nil
	}
	// The probe is advisory. Version skew, transient startup failures, and
	// unfamiliar output are not proof that credentials are invalid; the actual
	// launch remains the authoritative check.
	return ports.AgentAuthStatusUnknown, nil
}

// codexLoginIdentity reads who a ChatGPT login belongs to from the id_token
// Codex stores in CODEX_HOME/auth.json.
func codexLoginIdentity(ctx context.Context) (email, name string) {
	home := codexHomeDir()
	if home == "" {
		return "", ""
	}
	return authprobe.CodexAuthFileIdentity(ctx, filepath.Join(home, "auth.json"))
}

// codexHomeDir is CODEX_HOME, or ~/.codex when it is unset.
func codexHomeDir() string {
	if home := strings.TrimSpace(os.Getenv("CODEX_HOME")); home != "" {
		return home
	}
	userHome, err := os.UserHomeDir()
	if err != nil || userHome == "" {
		return ""
	}
	return filepath.Join(userHome, ".codex")
}

type codexModelProvider struct {
	EnvKey             string `toml:"env_key"`
	RequiresOpenAIAuth bool   `toml:"requires_openai_auth"`
}

// UsesCustomModelProvider reports whether config.toml points Codex at a model
// provider other than OpenAI, such as a LiteLLM proxy. Codex's own login and
// AO's Codex accounts do not apply to that provider.
func UsesCustomModelProvider() bool {
	_, ok := customModelProvider()
	return ok
}

func customModelProvider() (codexModelProvider, bool) {
	home := codexHomeDir()
	if home == "" {
		return codexModelProvider{}, false
	}
	data, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if err != nil {
		return codexModelProvider{}, false
	}
	var config struct {
		ModelProvider string `toml:"model_provider"`
		Profile       string `toml:"profile"`
		Profiles      map[string]struct {
			ModelProvider string `toml:"model_provider"`
		} `toml:"profiles"`
		ModelProviders map[string]codexModelProvider `toml:"model_providers"`
	}
	if toml.Unmarshal(data, &config) != nil {
		return codexModelProvider{}, false
	}
	name := config.ModelProvider
	if profile := config.Profiles[config.Profile].ModelProvider; profile != "" {
		name = profile
	}
	provider := config.ModelProviders[name]
	if name == "" || name == "openai" || provider.RequiresOpenAIAuth {
		return codexModelProvider{}, false
	}
	return provider, true
}

// codexLoginMethod reads how `codex login status` says it is signed in. Only
// the method is kept; the output can include a key fragment.
func codexLoginMethod(out []byte) domain.AgentAccountMethod {
	text := strings.ToLower(string(out))
	switch {
	case strings.Contains(text, "api key"):
		return domain.AgentAccountMethodAPIKey
	case strings.Contains(text, "chatgpt"):
		return domain.AgentAccountMethodAccount
	default:
		return ""
	}
}

func codexAuthStatusFromOutput(out []byte) (ports.AgentAuthStatus, bool) {
	text := strings.ToLower(string(out))
	if strings.Contains(text, "not logged in") || strings.Contains(text, "logged out") {
		return ports.AgentAuthStatusUnauthorized, true
	}
	if strings.Contains(text, "logged in") {
		return ports.AgentAuthStatusAuthorized, true
	}
	return ports.AgentAuthStatusUnknown, false
}

// ResolveCodexBinary returns the path to the codex binary on this machine,
// searching platform-specific well-known install locations and PATH.
func ResolveCodexBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if managed, ok := binaryutil.ManagedBinary("codex"); ok {
		return resolveNativeWindowsCodex(managed, runtime.GOOS), nil
	}

	if runtime.GOOS == "windows" {
		candidates := []string{}
		if appData := os.Getenv("APPDATA"); appData != "" {
			shim := filepath.Join(appData, "npm", "codex.cmd")
			candidates = append(candidates, windowsNativeCodexCandidatesForShim(shim)...)
			candidates = append(candidates,
				filepath.Join(appData, "npm", "codex.exe"),
				shim,
			)
		}
		if home, err := os.UserHomeDir(); err == nil {
			candidates = append(candidates, filepath.Join(home, ".cargo", "bin", "codex.exe"))
		}
		candidates = append(candidates, binaryutil.WindowsPackageManagerBinCandidates("codex")...)
		for _, candidate := range candidates {
			if fileExists(candidate) {
				return resolveNativeWindowsCodex(candidate, runtime.GOOS), nil
			}
			if err := ctx.Err(); err != nil {
				return "", err
			}
		}

		for _, name := range []string{"codex.cmd", "codex", "codex.exe"} {
			path, err := exec.LookPath(name)
			if err == nil && path != "" {
				if isWindowsAppsCodexExecutable(path) {
					continue
				}
				return resolveNativeWindowsCodex(path, runtime.GOOS), nil
			}
			if err := ctx.Err(); err != nil {
				return "", err
			}
		}

		return "", errors.Errorf("codex: %w", ports.ErrAgentBinaryNotFound)
	}

	if path, err := exec.LookPath("codex"); err == nil && path != "" {
		return path, nil
	}

	candidates := []string{
		"/usr/local/bin/codex",
		"/opt/homebrew/bin/codex",
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates,
			filepath.Join(home, ".npm-global", "bin", "codex"),
			filepath.Join(home, ".npm", "bin", "codex"),
			filepath.Join(home, ".local", "bin", "codex"),
			filepath.Join(home, ".cargo", "bin", "codex"),
		)
		candidates = append(candidates, binaryutil.UnixPackageManagerBinCandidates(home, "codex")...)
		nodeManagerCandidates, err := binaryutil.UnixNodeManagerBinCandidates(ctx, home, "codex")
		if err != nil {
			return "", err
		}
		candidates = append(candidates, nodeManagerCandidates...)
	}

	for _, candidate := range candidates {
		if fileExists(candidate) {
			return candidate, nil
		}
		if err := ctx.Err(); err != nil {
			return "", err
		}
	}

	if path, err := lookupCodexInLoginShell(ctx); err != nil {
		return "", err
	} else if path != "" {
		return path, nil
	}

	return "", errors.Errorf("codex: %w", ports.ErrAgentBinaryNotFound)
}

const (
	codexLookupMarker = "AO_CODEX_PATH="
	nodeLookupMarker  = "AO_NODE_PATH="
	// exec skips the profile's exit hooks, so their output cannot follow the result.
	codexLookupScript = `exec /bin/sh -c 'printf "\n` + codexLookupMarker + `%s\n` + nodeLookupMarker + `%s\n" "$1" "$2"' sh "$(command -v codex)" "$(command -v node)"`
)

var loginShellLookupTimeout = 1250 * time.Millisecond

func lookupCodexInLoginShell(ctx context.Context) (string, error) {
	shell := strings.TrimSpace(os.Getenv("SHELL"))
	if !filepath.IsAbs(shell) {
		return "", nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, loginShellLookupTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(probeCtx, shell, "-l", "-c", codexLookupScript)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = 250 * time.Millisecond
	out, runErr := cmd.Output()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if runErr != nil && !errors.Is(runErr, exec.ErrWaitDelay) {
		return "", nil
	}
	candidate, node := "", ""
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if answer, ok := strings.CutPrefix(line, codexLookupMarker); ok {
			candidate = strings.TrimSpace(answer)
		}
		if answer, ok := strings.CutPrefix(line, nodeLookupMarker); ok {
			node = strings.TrimSpace(answer)
		}
	}
	if !filepath.IsAbs(candidate) {
		return "", nil
	}
	info, err := os.Stat(candidate)
	if err != nil || info.IsDir() || info.Mode().Perm()&0o111 == 0 {
		return "", nil
	}
	if filepath.IsAbs(node) {
		agentlaunch.RememberLauncherNode(candidate, node)
	}
	return candidate, nil
}

// resolveNativeWindowsCodex unwraps an npm command shim, including AO's managed
// launcher, to the native executable it starts. The Chat driver starts Codex
// directly, which needs the executable rather than a batch file.
func resolveNativeWindowsCodex(path, goos string) string {
	if goos != "windows" || !strings.EqualFold(filepath.Ext(path), ".cmd") {
		return path
	}
	for _, candidate := range windowsNativeCodexCandidatesForShim(path) {
		if fileExists(candidate) {
			return candidate
		}
	}
	return path
}

func windowsNativeCodexCandidatesForShim(shim string) []string {
	candidates := windowsNativeCodexCandidatesInPrefix(filepath.Dir(shim))
	// AO's managed launcher lives apart from the npm prefix it starts; the
	// native executable is in the current managed release, reached through
	// current so a later update is picked up without resolving again.
	if current, ok := binaryutil.ManagedCurrentDir(shim, "codex"); ok {
		candidates = append(windowsNativeCodexCandidatesInPrefix(current), candidates...)
	}
	return candidates
}

func windowsNativeCodexCandidatesInPrefix(dir string) []string {
	return []string{
		filepath.Join(dir, "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
		filepath.Join(dir, "node_modules", "@openai", "codex", "bin", "codex.exe"),
	}
}

func isWindowsAppsCodexExecutable(path string) bool {
	if runtime.GOOS != "windows" {
		return false
	}
	clean := strings.ToLower(filepath.Clean(path))
	base := filepath.Base(clean)
	return (base == "codex.exe" || base == "codex") &&
		strings.Contains(clean, string(filepath.Separator)+"windowsapps"+string(filepath.Separator)+"openai.codex_")
}

func (p *Plugin) codexBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.binaryMu.Lock()
	resolved, generation := p.resolvedBinary, p.binaryGeneration
	p.binaryMu.Unlock()
	if resolved != "" {
		return resolved, nil
	}

	lookup := p.binaryLookups.DoChan(strconv.Itoa(generation), func() (any, error) {
		binary, err := ResolveCodexBinary(context.WithoutCancel(ctx))
		if err != nil {
			return "", err
		}
		p.binaryMu.Lock()
		defer p.binaryMu.Unlock()
		if p.binaryGeneration == generation {
			p.resolvedBinary = binary
		}
		return binary, nil
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case result := <-lookup:
		binary, _ := result.Val.(string)
		return binary, result.Err
	}
}

// InvalidateBinaryResolution makes the next operation resolve Codex again.
// Installers can replace a CLI in place or make a different compatible
// installation visible on PATH while the daemon remains running.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryGeneration++
	p.binaryMu.Unlock()
}

// DoctorLaunchProbes returns argv tails `ao doctor` runs against the installed
// codex binary to smoke-test the launch surface AO's hook delivery depends on.
// Probe 1 confirms --dangerously-bypass-hook-trust still exists (clap rejects
// unknown flags with a non-zero exit even alongside --version). Probe 2 loads
// codex's config with AO's `-c` session-flag overrides through the offline
// `features list` subcommand, so an override-parse regression surfaces as a
// non-zero exit or warning output. Both are built from the same flag builders
// the launch command uses, so the probes cannot drift from the real spawn argv.
func DoctorLaunchProbes() [][]string {
	flagProbe := make([]string, 0, 2)
	appendHookTrustBypassFlag(&flagProbe)
	flagProbe = append(flagProbe, "--version")

	overrideProbe := []string{"features", "list"}
	appendNoUpdateCheckFlag(&overrideProbe)
	appendHideRateLimitNudgeFlag(&overrideProbe)
	if err := appendSessionHookFlags(&overrideProbe); err != nil {
		// The probe only asks Codex to parse the hook config; a bare fallback
		// keeps that diagnostic available if the current executable cannot be
		// resolved, while real session launches fail closed above.
		appendSessionHookFlagsForExecutable(&overrideProbe, "ao")
	}
	appendWorkspaceTrustFlag(&overrideProbe, os.TempDir())
	return [][]string{flagProbe, overrideProbe}
}

func appendNoUpdateCheckFlag(cmd *[]string) {
	*cmd = append(*cmd, "-c", "check_for_update_on_startup=false")
}

func appendHideRateLimitNudgeFlag(cmd *[]string) {
	// When the account nears its rate limit, the Codex TUI interposes an
	// interactive "switch to a cheaper model?" dialog before the first turn.
	// In a headless AO pane that dialog hangs the session invisibly and
	// swallows the auto-submitted spawn prompt, so suppress it.
	*cmd = append(*cmd, "-c", "notice.hide_rate_limit_model_nudge=true")
}

func appendHookTrustBypassFlag(cmd *[]string) {
	// AO's activity hooks ride the launch command as session-flag config (see
	// appendSessionHookFlags) and carry no persisted trust hash in the user's
	// `[hooks.state]`. Without this flag Codex would hold them for an
	// interactive hooks review, leaving AO without activity signals.
	*cmd = append(*cmd, "--dangerously-bypass-hook-trust")
}

func appendTerminalCompatibilityFlags(cmd *[]string) {
	if runtime.GOOS == "windows" {
		*cmd = append(*cmd, "--no-alt-screen")
	}
}

// fileExists is a package var so tests can stub it to scope candidate probing.
var fileExists = func(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

// SupportsTerminalVersionRefresh opts into exact-conversation idle restarts.
// The restore command re-applies session options and explicitly selects the
// captured native conversation rather than selecting the latest session.
func (*Plugin) SupportsTerminalVersionRefresh() bool { return true }

var _ ports.AgentTerminalVersionRefresher = (*Plugin)(nil)
