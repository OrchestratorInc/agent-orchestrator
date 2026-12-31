// Package strands integrates the Strands CLI terminal interface.
package strands

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Plugin launches the installed Strands CLI without changing its user profile.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
	nativeHomeMu   sync.RWMutex
	nativeHome     string
	versionCheck   func(context.Context, string) error
}

var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentBinaryResolver = (*Plugin)(nil)
var _ ports.AgentBinaryResolutionInvalidator = (*Plugin)(nil)
var _ ports.AgentExitDetector = (*Plugin)(nil)
var _ ports.AgentNativeRestoreCommand = (*Plugin)(nil)
var _ ports.AgentInterfaceHandoffHistoryProbe = (*Plugin)(nil)
var _ ports.StartupInputReadinessSignaler = (*Plugin)(nil)

// New constructs the Strands adapter.
func New() *Plugin { return &Plugin{versionCheck: checkVersion} }

// ExitDetectionMode uses AO's process supervisor: Strands plugins get no session-end callback.
func (*Plugin) ExitDetectionMode() ports.AgentExitDetectionMode {
	return ports.AgentExitDetectionSupervisor
}

// Manifest describes the terminal interface.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{ID: "strands", Name: "Strands", Description: "Run Strands CLI terminal sessions.", Version: "0.0.1", Capabilities: []adapters.Capability{adapters.CapabilityAgent}}
}

// GetConfigSpec exposes the native free-form model flag, not an invented catalog.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	return agentbase.ModelConfigSpec(ctx, "Native provider/model override. Leave empty to preserve the configured model; model modules do not accept this override.")
}

// safeID bounds native Strands session ids, which AO generates as UUIDs.
var safeID = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,127}$`)

// aoSessionID matches the AO session ids `ao hooks` accepts: project prefixes
// keep dots and case (a `next.js` project yields `next.js-1`), but no path
// separator, leading dot or `..` can reach the launches/ file name.
var aoSessionID = regexp.MustCompile(`^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$`)

func validAOSessionID(id string) bool { return len(id) <= 200 && aoSessionID.MatchString(id) }

// GetLaunchCommand starts a distinct durable conversation and records only its
// correlation metadata under AO data. The visible task is separate from the
// provider's additive domain-instruction channel.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !validAOSessionID(cfg.SessionID) {
		return nil, errors.New("strands: invalid AO session id")
	}
	id := cfg.NativeSessionID
	if id == "" {
		id = unusedLaunchID(ctx, cfg)
	}
	if id == "" {
		id = uuid.NewString()
	}
	if !safeID.MatchString(id) {
		return nil, errors.New("strands: invalid native session id")
	}
	cmd, err := p.command(ctx, cfg.DataDir, id, cfg.Permissions, cfg.Config, cfg.SystemPrompt, cfg.SystemPromptFile, cfg.AllowedTools, cfg.DisallowedTools)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(cfg.WorkspacePath) {
		return nil, errors.New("strands: absolute workspace path is required")
	}
	body, err := json.Marshal(sessionLocator{NativeSessionID: id, Workspace: filepath.Clean(cfg.WorkspacePath)})
	if err != nil {
		return nil, err
	}
	path := locatorPath(cfg.DataDir, cfg.SessionID)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if err := hookutil.AtomicWriteFile(path, body, 0o600); err != nil {
		return nil, err
	}
	if cfg.Prompt != "" {
		cmd = append(cmd, "--prompt", cfg.Prompt)
	}
	return cmd, nil
}

// GetRestoreCommand accepts a known launch without saved history. Callers must
// check NativeConversationExists: --session-id silently creates a missing id.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, ok bool, err error) {
	cmd, _, ok, err = p.GetRestoreCommandWithSessionID(ctx, cfg)
	return cmd, ok, err
}

// GetRestoreCommandWithSessionID falls back to the launch record's id, because
// AO learns the id only from activity reports, which can be lost.
func (p *Plugin) GetRestoreCommandWithSessionID(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, id string, ok bool, err error) {
	if err := ctx.Err(); err != nil {
		return nil, "", false, err
	}
	id = cfg.Session.Metadata[ports.MetadataKeyAgentSessionID]
	if id != "" && !safeID.MatchString(id) {
		return nil, "", false, errors.New("strands: exact native session id is required")
	}
	loc, err := readLocator(ctx, cfg.DataDir, cfg.Session.ID)
	if errors.Is(err, os.ErrNotExist) {
		return nil, "", false, nil
	}
	if err != nil {
		return nil, "", false, err
	}
	if id == "" {
		id = loc.NativeSessionID
	}
	if loc.NativeSessionID != id || loc.Workspace != filepath.Clean(cfg.Session.WorkspacePath) {
		return nil, "", false, errors.New("strands: native session or workspace does not match its launch")
	}
	if err := validateCheckpoint(ctx, cfg.DataDir, id); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, "", false, err
	}
	cmd, err = p.command(ctx, cfg.DataDir, id, cfg.Permissions, cfg.Config, cfg.SystemPrompt, cfg.SystemPromptFile, cfg.AllowedTools, cfg.DisallowedTools)
	if err != nil {
		return nil, "", false, err
	}
	if cfg.Prompt != "" {
		cmd = append(cmd, "--prompt", cfg.Prompt)
	}
	return cmd, id, true, nil
}

func (p *Plugin) command(ctx context.Context, dataDir, id string, mode ports.PermissionMode, config ports.AgentConfig, inline, file string, allow, deny []string) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(dataDir) {
		return nil, errors.New("strands: absolute AO data directory is required")
	}
	if len(allow) > 0 || len(deny) > 0 {
		return nil, errors.New("strands: per-launch tool restrictions are unsupported")
	}
	native, home, err := readNativeConfig(ctx)
	if err != nil {
		return nil, err
	}
	if err := native.validate(mode, config.Model); err != nil {
		return nil, err
	}
	if native.Onboarding.Version < 1 {
		return nil, errors.Errorf("strands: native setup is not complete: %w", ports.ErrAgentSetupRequired)
	}
	p.nativeHomeMu.Lock()
	p.nativeHome = home
	p.nativeHomeMu.Unlock()
	prompt := inline
	if prompt == "" && file != "" {
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, errors.Errorf("strands: read private instructions: %w", err)
		}
		prompt = string(data)
	} //nolint:gosec // AO-owned instruction path
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	binary, err := p.ResolveBinary(ctx)
	if err != nil {
		return nil, err
	}
	cmd := []string{binary, "--session", "on", "--session-id", id, "--set", "session.dir=" + sessionDir(dataDir), "--memory", "off"}
	if err := p.GetAgentHooks(ctx, ports.WorkspaceHookConfig{DataDir: dataDir}); err != nil {
		return nil, err
	}
	plugin, err := json.Marshal(map[string]string{"kind": "plugin", "module": hookPath(dataDir)})
	if err != nil {
		return nil, err
	}
	guard, err := json.Marshal(map[string]string{"kind": "plugin", "module": hookPath(dataDir), "export": "shellGuard"})
	if err != nil {
		return nil, err
	}
	plugins := []json.RawMessage{guard, plugin}
	pluginJSON, err := json.Marshal(plugins)
	if err != nil {
		return nil, err
	}
	cmd = append(cmd, "--set", "plugins="+string(pluginJSON), "--set", "agentConfig.backgroundTasks=false")
	// AO supports foreground invocations only: native fire-and-forget tools
	// can outlive AfterInvocation and would falsely mark the session settled.
	agentbase.AppendModelFlag(&cmd, config, "--model")
	// --instructions replaces profile.instructions, but the harness appends the
	// result to its built-in contract. Merge the saved domain string ourselves.
	if prompt != "" {
		if native.Profile.Instructions != "" {
			prompt = native.Profile.Instructions + "\n\n" + prompt
		}
		cmd = append(cmd, "--instructions", prompt)
	}
	return binaryutil.ResolveWindowsShimArgv(cmd, exec.LookPath), nil
}

type sessionLocator struct {
	NativeSessionID string `json:"nativeSessionId"`
	Workspace       string `json:"workspace"`
}

// unusedLaunchID returns the recorded id when no conversation was saved under it,
// so a relaunch that fails to start still matches the session's stored id.
func unusedLaunchID(ctx context.Context, cfg ports.LaunchConfig) string {
	loc, err := readLocator(ctx, cfg.DataDir, cfg.SessionID)
	if err != nil || loc.Workspace != filepath.Clean(cfg.WorkspacePath) {
		return ""
	}
	if err := validateCheckpoint(ctx, cfg.DataDir, loc.NativeSessionID); !errors.Is(err, os.ErrNotExist) {
		return ""
	}
	return loc.NativeSessionID
}

// NativeConversationExists reports whether Strands saved a conversation under id.
func (p *Plugin) NativeConversationExists(ctx context.Context, ref ports.SessionRef, id string, env map[string]string) (bool, error) {
	dataDir := ref.DataDir
	if dataDir == "" {
		dataDir = env["AO_DATA_DIR"]
	}
	if err := validateCheckpoint(ctx, dataDir, id); errors.Is(err, os.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	return true, nil
}

func sessionDir(dataDir string) string {
	return filepath.Join(dataDir, "agents", "strands", "sessions")
}
func locatorPath(dataDir, sessionID string) string {
	return filepath.Join(dataDir, "agents", "strands", "launches", sessionID+".json")
}
func checkpointPath(dataDir, id string) string {
	return filepath.Join(sessionDir(dataDir), id, "scopes", "agent", "agent", "snapshots", "snapshot_latest.json")
}

func readLocator(ctx context.Context, dataDir, sessionID string) (sessionLocator, error) {
	var loc sessionLocator
	if err := ctx.Err(); err != nil {
		return loc, err
	}
	if !filepath.IsAbs(dataDir) || !validAOSessionID(sessionID) {
		return loc, errors.New("strands: invalid session locator")
	}
	data, err := os.ReadFile(locatorPath(dataDir, sessionID))
	if err != nil {
		return loc, errors.Errorf("strands: read launch identity: %w", err)
	} //nolint:gosec // validated AO-owned path
	if err := json.Unmarshal(data, &loc); err != nil {
		return loc, errors.New("strands: malformed launch identity")
	}
	if !safeID.MatchString(loc.NativeSessionID) || !filepath.IsAbs(loc.Workspace) {
		return loc, errors.New("strands: invalid launch identity")
	}
	return loc, nil
}

func validateCheckpoint(ctx context.Context, dataDir, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	if !filepath.IsAbs(dataDir) || !safeID.MatchString(id) {
		return errors.New("strands: invalid native checkpoint path")
	}
	path := checkpointPath(dataDir, id)
	info, err := os.Stat(path)
	if err != nil {
		return errors.Errorf("strands: native history is unavailable: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() > 64<<20 {
		return errors.New("strands: native checkpoint is not a bounded regular file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	} //nolint:gosec // validated AO-owned path
	var checkpoint struct {
		Scope         string `json:"scope"`
		SchemaVersion string `json:"schemaVersion"`
		Data          struct {
			Messages []struct {
				Role    string                       `json:"role"`
				Content []map[string]json.RawMessage `json:"content"`
			} `json:"messages"`
		} `json:"data"`
	}
	if json.Unmarshal(data, &checkpoint) != nil || checkpoint.Scope != "agent" || checkpoint.SchemaVersion != "1.0" || len(checkpoint.Data.Messages) == 0 {
		return errors.New("strands: native checkpoint is malformed or unsupported")
	}
	// Validate the persisted message envelope without reimplementing the SDK's
	// evolving content union. Empty/null history cannot establish continuation.
	for _, message := range checkpoint.Data.Messages {
		if (message.Role != "user" && message.Role != "assistant") || len(message.Content) == 0 {
			return errors.New("strands: native checkpoint has an invalid message envelope")
		}
		for _, block := range message.Content {
			if len(block) == 0 {
				return errors.New("strands: native checkpoint has an empty content block")
			}
			if raw, ok := block["text"]; ok {
				var text string
				if string(raw) == "null" || json.Unmarshal(raw, &text) != nil {
					return errors.New("strands: native checkpoint has invalid text content")
				}
			}
		}
	}
	return nil
}

// SessionInfo publishes identity only after Strands has persisted native history.
func (p *Plugin) SessionInfo(ctx context.Context, ref ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	loc, err := readLocator(ctx, ref.DataDir, ref.ID)
	if errors.Is(err, os.ErrNotExist) {
		return ports.SessionInfo{}, false, nil
	}
	if err != nil {
		return ports.SessionInfo{}, false, err
	}
	if loc.Workspace != filepath.Clean(ref.WorkspacePath) {
		return ports.SessionInfo{}, false, errors.New("strands: workspace does not match native launch")
	}
	if err := validateCheckpoint(ctx, ref.DataDir, loc.NativeSessionID); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ports.SessionInfo{}, false, nil
		}
		return ports.SessionInfo{}, false, err
	}
	return ports.SessionInfo{AgentSessionID: loc.NativeSessionID}, true, nil
}

var binarySpec = binaryutil.BinarySpec{Label: "strands", Names: []string{"strands"}, WinNames: []string{"strands.cmd", "strands.exe", "strands"}, UnixPaths: []string{"/usr/local/bin/strands", "/opt/homebrew/bin/strands"}, UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("strands"), NodeManaged: true, WinPaths: []binaryutil.WinPath{{Base: binaryutil.WinAppData, Parts: []string{"npm", "strands.cmd"}}}}

// ResolveBinary locates the separately installed official Strands CLI and
// checks its version each time, because it can be replaced outside AO.
func (p *Plugin) ResolveBinary(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()
	if p.resolvedBinary != "" {
		if p.versionCheck(ctx, p.resolvedBinary) == nil {
			return p.resolvedBinary, nil
		}
		p.resolvedBinary = ""
	}
	path, err := binaryutil.ResolveBinary(ctx, binarySpec)
	if err != nil {
		return "", err
	}
	if err := p.versionCheck(ctx, path); err != nil {
		return "", err
	}
	p.resolvedBinary = path
	return path, nil
}

// InvalidateBinaryResolution rechecks installation on the next operation.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}

type nativeConfig struct {
	Onboarding struct {
		Version int `json:"version"`
	} `json:"onboarding"`
	AgentProject string `json:"agentProject"`
	Profile      struct {
		Instructions        string                     `json:"instructions"`
		Model               string                     `json:"model"`
		ModelModule         json.RawMessage            `json:"modelModule"`
		MCPServers          map[string]json.RawMessage `json:"mcpServers"`
		Plugins             []json.RawMessage          `json:"plugins"`
		Tools               []json.RawMessage          `json:"tools"`
		Subagents           []json.RawMessage          `json:"subagents"`
		Sandbox             json.RawMessage            `json:"sandbox"`
		BuiltinTools        json.RawMessage            `json:"builtinTools"`
		AgentConfig         json.RawMessage            `json:"agentConfig"`
		AgentConfigModules  json.RawMessage            `json:"agentConfigModules"`
		Interventions       json.RawMessage            `json:"interventions"`
		InterventionModules json.RawMessage            `json:"interventionModules"`
	} `json:"profile"`
	Permissions struct {
		Mode  string   `json:"mode"`
		Allow []string `json:"allow"`
	} `json:"permissions"`
}

func readNativeConfig(ctx context.Context) (nativeConfig, string, error) {
	var cfg nativeConfig
	if err := ctx.Err(); err != nil {
		return cfg, "", err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return cfg, "", err
	}
	data, err := os.ReadFile(filepath.Join(home, ".strands", "cli", "config.json"))
	if errors.Is(err, os.ErrNotExist) {
		return cfg, home, nil
	}
	if err != nil {
		return cfg, "", err
	} //nolint:gosec // native public configuration; never return contents
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, "", errors.New("strands: invalid native CLI configuration")
	}
	return cfg, home, nil
}

func hasNativeEntries(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return true
	}
	switch value := value.(type) {
	case nil:
		return false
	case []any:
		return len(value) > 0
	case map[string]any:
		return len(value) > 0
	default:
		return true
	}
}

func refuseConfig(message string) error { return &ports.AgentConfigRefusedError{Message: message} }

func (cfg nativeConfig) validate(mode ports.PermissionMode, model string) error {
	if len(cfg.Profile.AgentConfig) > 0 && string(cfg.Profile.AgentConfig) != "null" && string(cfg.Profile.AgentConfig) != "{}" || len(cfg.Profile.AgentConfigModules) > 0 && string(cfg.Profile.AgentConfigModules) != "null" && string(cfg.Profile.AgentConfigModules) != "[]" && string(cfg.Profile.AgentConfigModules) != "{}" {
		return refuseConfig("Strands' own settings hold a custom agent configuration, which Orchestrator does not support. Remove it from the Strands profile, then try again.")
	}
	if len(cfg.Profile.MCPServers) > 0 || len(cfg.Profile.Plugins) > 0 || len(cfg.Profile.Tools) > 0 || len(cfg.Profile.Subagents) > 0 || len(cfg.Profile.Sandbox) > 0 && string(cfg.Profile.Sandbox) != "null" {
		return refuseConfig("Strands' own settings hold custom MCP servers, plugins, tools, subagents or a sandbox. Orchestrator cannot stop those safely. Remove them from the Strands profile, then try again.")
	}
	if hasNativeEntries(cfg.Profile.Interventions) || hasNativeEntries(cfg.Profile.InterventionModules) {
		return refuseConfig("Strands' own settings hold custom interventions. Orchestrator cannot stop those safely. Remove them from the Strands profile, then try again.")
	}
	var builtins map[string]json.RawMessage
	if json.Unmarshal(cfg.Profile.BuiltinTools, &builtins) == nil {
		if shell := builtins["shell"]; len(shell) > 0 && string(shell) != "true" && string(shell) != "false" {
			return refuseConfig("Strands' own settings change the built-in shell tool. Orchestrator cannot stop that safely. Remove the shell options from the Strands profile, then try again.")
		}
	}
	if cfg.AgentProject != "" {
		return refuseConfig("Strands is set to run an agent project, which Orchestrator does not support. Clear the agent project in Strands' own settings, then try again.")
	}
	if strings.TrimSpace(model) != "" && len(cfg.Profile.ModelModule) > 0 && string(cfg.Profile.ModelModule) != "null" {
		return refuseConfig("Strands' own settings use a model module, which overrides any model chosen here. Leave the model empty, then try again.")
	}
	switch mode {
	// Strands' native CLI exposes only two permission policies: Ask (its default,
	// which confirms every action) and bypassPermissions (auto-approve all). It
	// has no classifier-driven auto mode and no edits-only auto-approval, so the
	// closest safe equivalent of AO's Auto and Accept Edits is Ask: the agent
	// still confirms each action rather than silently escalating. Mapping them
	// here (instead of rejecting) lets Strands spawn under AO's default launch
	// modes, including the standalone composer's Auto.
	case "", ports.PermissionModeDefault, ports.PermissionModeAuto, ports.PermissionModeAcceptEdits:
		if len(cfg.Permissions.Allow) > 0 {
			return refuseConfig("Strands has always-allowed tools saved for every session, so it would not ask before using them. Run strands in a terminal, remove the saved tools in /permissions, then try again.")
		}
		if cfg.Permissions.Mode != "" && cfg.Permissions.Mode != "default" {
			return refuseConfig("Strands is not in its default permission mode, so it may not ask before using tools. Run strands in a terminal, choose the default mode in /permissions, then try again, or start the session with Bypass permissions.")
		}
	case ports.PermissionModeBypassPermissions:
		if cfg.Permissions.Mode != "bypassPermissions" {
			return refuseConfig("Strands does not allow bypassing permissions yet. Run strands in a terminal, choose bypass in /permissions, then try again, or start the session with another permission mode.")
		}
	default:
		return refuseConfig("Strands does not support this permission mode. Choose another permission mode, then try again.")
	}
	return nil
}
