// Package minimaxcode adapts the MiniMax Code TUI (0.6.5 or newer).
// MiniMax Code is distinct from the Xiaomi MiMo Code harness.
package minimaxcode

import (
	"context"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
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

const adapterID = "minimax-code"

var aoIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$`)
var launchIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
var nativeIDPattern = regexp.MustCompile(`^mvs_[a-f0-9]{32}$`)

// Plugin implements MiniMax Code's terminal-only worker contract.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
	resolutionErr  error
}

// New constructs the MiniMax Code TUI adapter.
func New() *Plugin { return &Plugin{} }

var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentRuntimeLaunchEnv = (*Plugin)(nil)
var _ ports.AgentAuthChecker = (*Plugin)(nil)
var _ ports.ContinuousTerminalActivityDetector = (*Plugin)(nil)
var _ ports.TerminalActivityOptionsProvider = (*Plugin)(nil)
var _ ports.EmptyComposerDetector = (*Plugin)(nil)

// Manifest identifies the terminal-only MiniMax harness.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{ID: adapterID, Name: "MiniMax Code", Description: "MiniMax Code terminal worker sessions.", Version: "0.0.1", Capabilities: []adapters.Capability{adapters.CapabilityAgent}}
}

// GetConfigSpec exposes the configured provider/model selector.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Configured MiniMax provider/model ID for this session.")
}

// GetLaunchCommand builds a fresh native conversation's argv. PrepareRuntimeLaunch
// clears the identity pin so the new conversation's SessionStart can claim it.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	if err := validateLaunch(ctx, cfg.Permissions, cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return nil, err
	}
	if _, err := profilePath(cfg.DataDir, cfg.SessionID); err != nil {
		return nil, err
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	return launchArgs(binary, cfg.Config.Model, "", cfg.Prompt), nil
}

// GetRestoreCommand validates and restores the exact recorded conversation.
// It must stay free of side effects: the update-when-idle gate also calls it as
// a read-only probe on live sessions. PrepareRuntimeLaunch pins the identity.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	if err := validateLaunch(ctx, cfg.Permissions, cfg.SystemPrompt, cfg.SystemPromptFile); err != nil {
		return nil, false, err
	}
	nativeID := cfg.Session.Metadata[ports.MetadataKeyAgentSessionID]
	if !nativeIDPattern.MatchString(nativeID) {
		return nil, false, errors.New("MiniMax restore requires an exact native mvs_ session ID")
	}
	profile, err := profilePath(cfg.DataDir, cfg.Session.ID)
	if err != nil {
		return nil, false, err
	}
	if err := validateNativeHistory(ctx, profile, nativeID, cfg.Session.WorkspacePath); err != nil {
		return nil, false, errors.Errorf("MiniMax restore refused: %w", err)
	}
	if err := requireStandingTransport(profile); err != nil {
		return nil, false, err
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, false, err
	}
	return launchArgs(binary, cfg.Config.Model, nativeID, cfg.Prompt), true, nil
}
func validateLaunch(ctx context.Context, mode ports.PermissionMode, prompt, file string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	switch mode {
	case "", ports.PermissionModeDefault, ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
	default:
		return errors.New("MiniMax TUI supports only default, auto, and bypassPermissions")
	}
	if prompt != "" && file == "" {
		return errors.New("MiniMax standing instructions require an AO-owned prompt file")
	}
	return nil
}
func launchArgs(binary, model, nativeID, prompt string) []string {
	args := []string{binary}
	if strings.TrimSpace(model) != "" {
		args = append(args, "--model", strings.TrimSpace(model))
	}
	if nativeID != "" {
		args = append(args, "--session", nativeID)
	}
	if prompt != "" {
		args = append(args, "--", prompt)
	}
	return args
}
func profilePath(dataDir, sessionID string) (string, error) {
	if !filepath.IsAbs(dataDir) || !aoIDPattern.MatchString(sessionID) {
		return "", errors.New("MiniMax requires an absolute AO data directory and valid session ID")
	}
	return filepath.Join(dataDir, "agents", adapterID, sessionID), nil
}

// AugmentRuntimeLaunchEnv selects the private profile without changing tool temp paths.
func (p *Plugin) AugmentRuntimeLaunchEnv(env map[string]string, dataDir string, id domain.SessionID, launchID string) {
	profile, err := profilePath(dataDir, string(id))
	if err != nil {
		return
	}
	env["MINIMAX_DATA_DIR"] = profile
	env["MAVIS_DATA_DIR"] = profile
}

// SessionInfo returns the persisted native session metadata.
func (p *Plugin) SessionInfo(ctx context.Context, s ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(s)
	return info, ok, nil
}

// EmitsSemanticMessageAcceptance reports the native prompt-submission hook.
func (p *Plugin) EmitsSemanticMessageAcceptance() bool { return true }

// EmitsSubmitActivity reports activity when MiniMax accepts a prompt.
func (p *Plugin) EmitsSubmitActivity() bool { return true }

// EmitsBlockedActivity reports native permission requests.
func (p *Plugin) EmitsBlockedActivity() bool { return true }

var binarySpec = binaryutil.BinarySpec{Label: "mcode", Names: []string{"mcode"}, WinNames: []string{"mcode.cmd", "mcode.exe", "mcode"}, UnixPaths: []string{"/usr/local/bin/mcode", "/opt/homebrew/bin/mcode"}, UnixHomePaths: append([][]string{{".minimax-code", "bin", "mcode"}}, binaryutil.NodeManagedUnixHomePaths("mcode")...), NodeManaged: true, WinPaths: []binaryutil.WinPath{{Base: binaryutil.WinHome, Parts: []string{".minimax-code", "mcode.cmd"}}, {Base: binaryutil.WinAppData, Parts: []string{"npm", "mcode.cmd"}}}}

var runVersionProbe = func(ctx context.Context, binary string) ([]byte, error) {
	return aoprocess.CommandContext(ctx, binary, "--version").Output()
}

// minimumVersion is the oldest MiniMax release whose native history and hooks
// AO was qualified against. The official installers always install
// npm latest, so newer releases are accepted.
const minimumVersion = "0.6.5"

// SupportsVersion reports whether a MiniMax Code release is minimumVersion or newer.
func SupportsVersion(version string) bool { return versionAtLeast(version, minimumVersion) }

func versionAtLeast(version, minimum string) bool {
	got, ok := parseVersion(version)
	if !ok {
		return false
	}
	want, _ := parseVersion(minimum)
	for i := range got {
		if got[i] != want[i] {
			return got[i] > want[i]
		}
	}
	return true
}

func parseVersion(version string) ([3]int, bool) {
	var out [3]int
	fields := strings.Split(strings.TrimPrefix(strings.TrimSpace(version), "v"), ".")
	if len(fields) != 3 {
		return out, false
	}
	for i, field := range fields {
		n, err := strconv.Atoi(field)
		if err != nil || n < 0 {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

func versionError(output string) error {
	installed := strings.TrimSpace(output)
	if _, ok := parseVersion(installed); !ok {
		return errors.Errorf("MiniMax Code reported no recognized version; %s or newer is required", minimumVersion)
	}
	return errors.WithStack(&ports.AgentVersionUnsupportedError{Harness: domain.HarnessMiniMaxCode, Installed: installed, Minimum: minimumVersion})
}

// removeAPIKeyVersion is the first release that takes removeAPIKeyArgs.
const removeAPIKeyVersion = "0.6.12"

// CheckLogout reports an installed MiniMax Code too old for the logout command
// argv, whose key would stay in use.
func CheckLogout(ctx context.Context, argv []string) error {
	if !slices.Equal(argv[1:], removeAPIKeyArgs) {
		return nil
	}
	probe, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	version, err := runVersionProbe(probe, argv[0])
	installed := strings.TrimSpace(string(version))
	if _, known := parseVersion(installed); err != nil || !known || versionAtLeast(installed, removeAPIKeyVersion) {
		return nil //nolint:nilerr // The command itself reports a CLI that cannot run.
	}
	return errors.WithStack(&ports.AgentVersionUnsupportedError{Harness: domain.HarnessMiniMaxCode, Installed: installed, Minimum: removeAPIKeyVersion})
}

// ResolveBinary requires a qualified MiniMax release.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if p.resolvedBinary != "" || p.resolutionErr != nil {
		return p.resolvedBinary, p.resolutionErr
	}
	b, err := binaryutil.ResolveBinary(ctx, binarySpec)
	if err == nil {
		probe, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		version, versionErr := runVersionProbe(probe, b)
		if err := probe.Err(); err != nil {
			return "", err
		}
		if versionErr != nil {
			return "", errors.Errorf("MiniMax Code version probe failed: %w", versionErr)
		}
		if !SupportsVersion(string(version)) {
			// A confirmed mismatch stays unavailable until an explicit harness refresh.
			// Probe failures and caller cancellation remain retryable above.
			p.resolutionErr = versionError(string(version))
			return "", p.resolutionErr
		}
		p.resolvedBinary = b
	}
	return b, err
}

// InvalidateBinaryResolution clears the cached executable or version mismatch after installation changes.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.resolutionErr = nil
	p.binaryMu.Unlock()
}
