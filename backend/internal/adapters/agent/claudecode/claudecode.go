// Package claudecode implements the Claude Code agent adapter.
//
// It builds the argv to launch `claude` as an interactive session inside a
// session's worktree, installs worktree-local hooks that report normalized
// session metadata (native id, title, summary) back into AO's store,
// and supports resume: GetLaunchCommand pins either AO's requested native UUID
// or a stable AO-session-derived fallback so GetRestoreCommand can rebuild
// `claude --resume <uuid>`. SessionInfo reads the
// hook-captured metadata from the store — it does not parse transcripts.
// GetConfigSpec remains a no-op (no agent-specific config keys yet).
//
// Claude Code starts an interactive session by default (no -p/--print), which
// is exactly what AO wants: a live agent the user can attach to in the
// terminal. The initial task prompt is passed
// as the positional argument; the orchestrator system prompt (if any) is
// appended to Claude's default system prompt so its built-in coding
// instructions are preserved.
package claudecode

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agentbase"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentruntime"
)

const (
	// adapterID is the registry id and the value users pass to
	// `ao spawn --agent`.
	adapterID = "claude-code"
)

// Plugin is the Claude Code agent adapter. It is safe for concurrent use; the
// binary path is resolved once and cached under binaryMu.
type Plugin struct {
	agentbase.Base
	binaryMu       sync.Mutex
	resolvedBinary string
}

// New returns a ready-to-register Claude Code adapter.
func New() *Plugin {
	return &Plugin{}
}

// EmitsSubmitActivity signals that Claude Code fires a user-prompt-submit hook
// under AO's launch, so Activity.State can flip to active after a prompt is
// accepted. See ports.SubmitActivitySignaler.
func (p *Plugin) EmitsSubmitActivity() bool { return true }

// InterruptKey uses Ctrl+C to cancel work without closing Claude Code.
func (*Plugin) InterruptKey() string { return "\x03" }

// EmitsSemanticMessageAcceptance reports that UserPromptSubmit includes the
// accepted prompt, allowing AO delivery ids to be correlated semantically.
func (p *Plugin) EmitsSemanticMessageAcceptance() bool { return true }

// EmitsBlockedActivity signals that Claude Code fires both pre- and post-tool
// hooks, so Activity.State can flip to blocked mid-turn on a permission dialog
// and the guarded send loop can clear it once the tool completes. Only
// claude-code (and its hook-delegators) carry this trio; see
// ports.BlockedActivitySignaler.
func (p *Plugin) EmitsBlockedActivity() bool { return true }

var _ adapters.Adapter = (*Plugin)(nil)
var _ ports.Agent = (*Plugin)(nil)
var _ ports.AgentAuthChecker = (*Plugin)(nil)
var _ ports.AgentAuthDiagnosticsChecker = (*Plugin)(nil)
var _ ports.EmptyComposerDetector = (*Plugin)(nil)
var _ ports.AgentInterfaceHandoff = (*Plugin)(nil)
var _ ports.AgentInterfaceHandoffHistoryProbe = (*Plugin)(nil)
var _ ports.TerminalSurfaceInspector = (*Plugin)(nil)

// ComposerIsEmpty recognizes Claude Code's blank composer or its dim
// placeholder. Claude renders normal, non-dim status chrome below a bordered
// composer, so inspect that bounded region before using the footer-free fallback.
// A permission-menu selection and normal typed text are rejected.
func (p *Plugin) ComposerIsEmpty(output string) bool {
	return p.InspectTerminalSurface(output).Composer == ports.TerminalComposerEmpty
}

// Manifest returns the adapter's static self-description.
func (p *Plugin) Manifest() adapters.Manifest {
	return adapters.Manifest{
		ID:          adapterID,
		Name:        "Claude Code",
		Description: "Run Claude Code worker sessions.",
		Version:     "0.0.1",
		Capabilities: []adapters.Capability{
			adapters.CapabilityAgent,
		},
	}
}

// permissionConfigEnum lists the permission modes the "permissions" config key
// accepts. It mirrors the ports.PermissionMode constants so a project's stored
// config validates against the same vocabulary the launch command maps.
var permissionConfigEnum = []string{
	string(ports.PermissionModeDefault),
	string(ports.PermissionModeAcceptEdits),
	string(ports.PermissionModeAuto),
	string(ports.PermissionModeBypassPermissions),
}

// GetConfigSpec reports the per-project agent config keys Claude Code
// understands: a model override and a starting permission mode.
func (p *Plugin) GetConfigSpec(ctx context.Context) (ports.ConfigSpec, error) {
	if err := ctx.Err(); err != nil {
		return ports.ConfigSpec{}, err
	}
	return ports.ConfigSpec{
		Fields: []ports.ConfigField{
			{
				Key:         "model",
				Type:        ports.ConfigFieldString,
				Description: "Model override passed to `claude --model` (e.g. claude-opus-4-5).",
			},
			{
				Key:  "effort",
				Type: ports.ConfigFieldString,
				Description: "Reasoning level passed to `claude --effort`. Valid levels are " +
					"per-model and come from the provider's own catalog, so this is not a fixed enum.",
			},
			{
				Key:         "permissions",
				Type:        ports.ConfigFieldEnum,
				Description: "Starting permission mode.",
				Enum:        permissionConfigEnum,
			},
		},
	}, nil
}

// GetLaunchCommand builds the argv to start an interactive Claude Code
// session. Shape:
//
//	claude [--session-id <uuid>] \
//	       [--permission-mode <mode> --settings <defaultMode: mode>] \
//	       [--append-system-prompt-file <path> | --append-system-prompt <text>] \
//	       [-- <prompt>]
//
// --session-id pins Claude's native session UUID to LaunchConfig.NativeSessionID
// when AO requests a distinct provider conversation, otherwise to a value
// derived from the AO session id for the legacy one-conversation path. This
// makes the session resumable later (see
// GetRestoreCommand) and its transcript is locatable (see SessionInfo) without
// a separate capture step.
//
// <mode> is acceptEdits, auto, or bypassPermissions. AO's "default"
// mode emits no --permission-mode flag, so Claude's TUI resolves the starting
// mode from ~/.claude/settings.json exactly as a normal launch. An explicit
// mode is repeated as the flag-settings defaultMode only to keep Claude's
// auto-mode default dialog out of the session (see autoDefaultNudgeGuardArgs).
//
// The prompt is passed after `--` so a prompt beginning with "-" is not
// mistaken for a flag.
func (p *Plugin) GetLaunchCommand(ctx context.Context, cfg ports.LaunchConfig) (cmd []string, err error) {
	// Defense-in-depth: the project service validates on write, but re-check
	// here so a config written by any other path can't launch a bad command.
	if err := cfg.Config.Validate(); err != nil {
		return nil, errors.Errorf("claude-code: %w", err)
	}

	binary, err := p.claudeBinary(ctx)
	if err != nil {
		return nil, err
	}

	// A project's configured permissions drive the starting mode; the explicit
	// LaunchConfig.Permissions wins when set so a per-spawn override still takes
	// precedence over the stored project default.
	permissions := cfg.Permissions
	if permissions == "" {
		permissions = cfg.Config.Permissions
	}
	permissions, notice := terminalPermissions(permissions, cfg.Env, cfg.WorkspacePath)
	nativeSessionID, err := p.freshLaunchNativeSessionID(ctx, cfg)
	if err != nil {
		return nil, err
	}
	return agentruntime.BuildLaunchCommand(agentruntime.LaunchConfig{
		Harness:          agentruntime.HarnessClaudeCode,
		Binary:           binary,
		SessionID:        cfg.SessionID,
		NativeSessionID:  nativeSessionID,
		ProviderArgs:     claudeLaunchSettingsArgs(cfg.Config.Launch, agentruntime.PermissionPolicy(permissions), notice),
		Model:            cfg.Config.Model,
		Effort:           cfg.Config.Effort,
		Prompt:           cfg.Prompt,
		SystemPrompt:     cfg.SystemPrompt,
		SystemPromptFile: cfg.SystemPromptFile,
		Permission:       agentruntime.PermissionPolicy(permissions),
		AllowedTools:     cfg.AllowedTools,
		DisallowedTools:  cfg.DisallowedTools,
	})
}

var geteuid = os.Geteuid

const rootPermissionNotice = "Full access is unavailable because Claude Code refuses it as root. This session uses accept edits instead."

func rootFullAccess(permissions ports.PermissionMode) bool {
	return ports.NormalizePermissionMode(permissions) == ports.PermissionModeBypassPermissions && geteuid() == 0
}

func launchEnvValue(env map[string]string, key string) string {
	if value, ok := env[key]; ok {
		return value
	}
	return os.Getenv(key)
}

// RootPermissionNotice explains why a chat cannot use Full access, or is empty when it can: the ACP
// adapter refuses it as root unless the process env (env over AO's own) has IS_SANDBOX=1.
func RootPermissionNotice(permissions ports.PermissionMode, env map[string]string) string {
	if !rootFullAccess(permissions) || launchEnvValue(env, "IS_SANDBOX") == "1" {
		return ""
	}
	return rootPermissionNotice
}

// terminalPermissions downgrades Full access to accept-edits, with a notice, where the CLI would refuse to start.
// Unlike the ACP adapter, the CLI applies the user settings' env over the process env and honors CLAUDE_CODE_BUBBLEWRAP.
func terminalPermissions(permissions ports.PermissionMode, env map[string]string, workDir string) (mode ports.PermissionMode, notice string) {
	if !rootFullAccess(permissions) {
		return permissions, ""
	}
	settingsEnv := userSettingsEnv(env, workDir)
	value := func(key string) string {
		if set, ok := settingsEnv[key]; ok {
			return fmt.Sprint(set)
		}
		return launchEnvValue(env, key)
	}
	if value("IS_SANDBOX") == "1" {
		return permissions, ""
	}
	switch strings.ToLower(strings.TrimSpace(value("CLAUDE_CODE_BUBBLEWRAP"))) {
	case "1", "true", "yes", "on":
		return permissions, ""
	}
	slog.Warn(rootPermissionNotice)
	return ports.PermissionModeAcceptEdits, rootPermissionNotice
}

func userSettingsEnv(env map[string]string, workDir string) map[string]any {
	path, _, err := claudeLaunchConfigPaths(env, workDir)
	if err != nil {
		slog.Warn("claude-code: locate user settings", "err", err)
		return nil
	}
	data, err := os.ReadFile(path) //nolint:gosec // the user's own Claude settings path
	if err != nil {
		if !os.IsNotExist(err) {
			slog.Warn("claude-code: read user settings", "err", err)
		}
		return nil
	}
	var settings struct {
		Env map[string]any `json:"env"`
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		slog.Warn("claude-code: parse user settings", "err", err)
		return nil
	}
	return settings.Env
}

// EffectivePermissions downgrades a chat's Full access to accept-edits where the ACP adapter would refuse it.
func EffectivePermissions(permissions ports.PermissionMode, env map[string]string) ports.PermissionMode {
	notice := RootPermissionNotice(permissions, env)
	if notice == "" {
		return permissions
	}
	slog.Warn(notice)
	return ports.PermissionModeAcceptEdits
}

// claudeLaunchSettingsArgs passes a session's launch choices to Claude Code as
// settings: Ultracode, and the token count at which it compacts on its own.
// They share one --settings flag with the auto-mode dialog guard (see
// autoDefaultNudgeGuardArgs) and the bypass-permissions dialog guard.
func claudeLaunchSettingsArgs(options domain.AgentLaunchOptions, policy agentruntime.PermissionPolicy, notice string) []string {
	settings := autoDefaultNudgeGuardSettings(policy)
	if settings == nil {
		settings = map[string]any{}
	}
	if notice != "" {
		settings["companyAnnouncements"] = []string{notice}
	}
	if agentruntime.NormalizePermissionPolicy(policy) == agentruntime.PermissionBypassPermissions {
		// Claude Code asks once before entering bypass-permissions mode. No one
		// answers that dialog in an AO terminal, so the session would sit on it
		// with its prompt unread while AO showed it idle (#6484). The mode was
		// chosen in AO, so it counts as accepted.
		settings["skipDangerousModePermissionPrompt"] = true
	}
	if options.Ultracode {
		settings["ultracode"] = true
	}
	if tokens := domain.AutoCompactTokens[options.AutoCompactWindow]; tokens > 0 {
		settings["autoCompactEnabled"] = true
		settings["autoCompactWindow"] = tokens
	}
	if len(settings) == 0 {
		return nil
	}
	encoded, _ := json.Marshal(settings)
	return []string{"--settings", string(encoded)}
}

// freshLaunchNativeSessionID keeps a fresh launch from adopting someone else's
// conversation. The legacy id is derived from the AO session id alone, while
// Claude's transcripts live in one global config dir, so a reused AO id (a
// wiped or second data dir) maps onto an old transcript that --session-id would
// then continue. A fresh launch has no prior conversation of its own, so when
// the derived id already has a transcript a new id is used instead; hooks
// capture whichever id Claude ends up with.
func (p *Plugin) freshLaunchNativeSessionID(ctx context.Context, cfg ports.LaunchConfig) (string, error) {
	if cfg.NativeSessionID != "" || cfg.SessionID == "" {
		return cfg.NativeSessionID, nil
	}
	taken, err := p.NativeConversationExists(ctx, ports.SessionRef{}, claudeSessionUUID(cfg.SessionID), nil)
	if err != nil {
		return "", err
	}
	if taken {
		return p.NewNativeSessionID(), nil
	}
	return "", nil
}

// PreLaunch is an optional capability the spawn engine invokes (via type
// assertion) immediately before creating the session. Claude Code shows a
// blocking "do you trust this folder?" dialog the first time it runs in any
// directory. Every AO worktree is a fresh path, so without this the
// agent would hang at that prompt with no one to answer it.
//
// An AO worktree is derived from the repo the user is already running
// AO in, so it is inherently trusted. PreLaunch records that trust in the
// global config the launched Claude reads (~/.claude.json by default, see
// claudeLaunchConfigPaths) before launch, additively and atomically, so it
// cannot clobber a concurrently-running Claude instance's config. For a launch
// in AO's default permission mode it also marks the auto-mode default dialog
// seen there, only when the user's settings would make Claude offer it (see
// autoDefaultNudgeGuardArgs); explicit modes are covered per session instead.
func (p *Plugin) PreLaunch(ctx context.Context, cfg ports.LaunchConfig) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if cfg.WorkspacePath == "" {
		return nil
	}
	settingsPath, cfgPath, err := claudeLaunchConfigPaths(cfg.Env, cfg.WorkspacePath)
	if err != nil {
		return err
	}
	permissions := cfg.Permissions
	if permissions == "" {
		permissions = cfg.Config.Permissions
	}
	markNudgeSeen := len(autoDefaultNudgeGuardArgs(agentruntime.PermissionPolicy(permissions))) == 0 &&
		userSettingsOfferAutoDefaultNudge(settingsPath)
	return ensureClaudeLaunchConfigForOS(cfgPath, cfg.WorkspacePath, markNudgeSeen, runtime.GOOS)
}

// claudeLaunchConfigPaths returns the user settings file and the global config
// file a Claude launched with env reads, both resolved from the same
// directory. A CLAUDE_CONFIG_DIR the launch environment sets (the session's
// project env) wins over the daemon's own, as in NativeSessionConfigDir. With
// one set, settings live in that directory and the global config is its
// .claude.json; without, they are ~/.claude/settings.json and ~/.claude.json.
// Claude prefers a non-empty legacy .config.json in the config directory over
// either global config path, so that file is used when present. A relative
// CLAUDE_CONFIG_DIR is resolved against workDir, the directory Claude runs in,
// as Claude itself resolves it.
func claudeLaunchConfigPaths(env map[string]string, workDir string) (settingsPath, globalConfigPath string, err error) {
	configDir, ok := env[claudeConfigDirEnv]
	if !ok {
		configDir = os.Getenv(claudeConfigDirEnv)
	}
	configDir = strings.TrimSpace(configDir)
	var globalDir string
	if configDir != "" {
		if !filepath.IsAbs(configDir) && workDir != "" {
			configDir = filepath.Join(workDir, configDir)
		}
		configDir = filepath.Clean(configDir)
		globalDir = configDir
	} else {
		home := strings.TrimSpace(env["HOME"])
		if home == "" {
			if home, err = os.UserHomeDir(); err != nil {
				return "", "", errors.Errorf("claude-code: resolve home directory: %w", err)
			}
		}
		configDir, globalDir = filepath.Join(home, ".claude"), home
	}
	globalConfigPath = filepath.Join(globalDir, ".claude.json")
	legacy := filepath.Join(configDir, ".config.json")
	if info, statErr := os.Stat(legacy); statErr == nil && info.Mode().IsRegular() && info.Size() > 0 {
		globalConfigPath = legacy
	}
	return filepath.Join(configDir, "settings.json"), globalConfigPath, nil
}

const claudeInChromeEnv = "CLAUDE_CODE_ENABLE_CFC"

type claudeInChromeFileCacheEntry struct {
	exists  bool
	modTime int64
	size    int64
	enabled bool
}

var (
	claudeInChromeCacheMu sync.Mutex
	claudeInChromeCache   = map[string]claudeInChromeFileCacheEntry{}
)

func readClaudeInChromeDefaultEnabled(path string) bool {
	info, err := os.Stat(path)
	var cur claudeInChromeFileCacheEntry
	if err == nil {
		cur = claudeInChromeFileCacheEntry{
			exists:  true,
			modTime: info.ModTime().UnixNano(),
			size:    info.Size(),
		}
	} else if !os.IsNotExist(err) {
		return false
	}
	claudeInChromeCacheMu.Lock()
	if cached, ok := claudeInChromeCache[path]; ok &&
		cached.exists == cur.exists &&
		cached.modTime == cur.modTime &&
		cached.size == cur.size {
		claudeInChromeCacheMu.Unlock()
		return cached.enabled
	}
	claudeInChromeCacheMu.Unlock()
	if !cur.exists {
		claudeInChromeCacheMu.Lock()
		if len(claudeInChromeCache) >= 64 {
			clear(claudeInChromeCache)
		}
		claudeInChromeCache[path] = cur
		claudeInChromeCacheMu.Unlock()
		return false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var config struct {
		ClaudeInChromeDefaultEnabled bool `json:"claudeInChromeDefaultEnabled"`
	}
	cur.enabled = json.Unmarshal(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")), &config) == nil && config.ClaudeInChromeDefaultEnabled
	claudeInChromeCacheMu.Lock()
	if len(claudeInChromeCache) >= 64 {
		clear(claudeInChromeCache)
	}
	claudeInChromeCache[path] = cur
	claudeInChromeCacheMu.Unlock()
	return cur.enabled
}

// ClaudeInChromeArgs returns the extra CLI args that apply Claude in Chrome's
// "Enabled by default" setting, which SDK sessions ignore, for a Claude
// launched with env in workDir. A non-blank CLAUDE_CODE_ENABLE_CFC is the
// user's explicit choice and Claude applies it.
func ClaudeInChromeArgs(env map[string]string, workDir string) map[string]any {
	if strings.TrimSpace(claudeInChromeSwitch(env)) != "" {
		return nil
	}
	_, path, err := claudeLaunchConfigPaths(env, workDir)
	if err != nil {
		return nil
	}
	if !readClaudeInChromeDefaultEnabled(path) {
		return nil
	}
	return map[string]any{"chrome": nil}
}

// ClaudeInChromeEnabled reports whether a Claude launched with env in workDir
// gets Claude in Chrome: its own switch decides when set, otherwise its
// setting.
func ClaudeInChromeEnabled(env map[string]string, workDir string) bool {
	if value := strings.TrimSpace(claudeInChromeSwitch(env)); value != "" {
		switch strings.ToLower(value) {
		case "1", "true", "yes", "on":
			return true
		default:
			return false
		}
	}
	return ClaudeInChromeArgs(env, workDir) != nil
}

// ApplyClaudeInChrome sets Claude's own Claude in Chrome switch on a launch
// when the app overrides Claude's setting. A switch the project env sets wins.
func (p *Plugin) ApplyClaudeInChrome(env map[string]string, mode domain.ClaudeInChromeMode) {
	applyClaudeInChrome(env, mode, runtime.GOOS)
}

func applyClaudeInChrome(env map[string]string, mode domain.ClaudeInChromeMode, goos string) {
	value := map[domain.ClaudeInChromeMode]string{domain.ClaudeInChromeOn: "1", domain.ClaudeInChromeOff: "0"}[mode]
	if current, _ := claudeInChromeEnvValue(env, goos); value == "" || strings.TrimSpace(current) != "" {
		return
	}
	if goos == "windows" {
		// A blank entry in another case would otherwise replace this one when
		// the process environment is merged case-insensitively.
		for key := range env {
			if strings.EqualFold(key, claudeInChromeEnv) {
				delete(env, key)
			}
		}
	}
	env[claudeInChromeEnv] = value
}

// claudeInChromeSwitch is the CLAUDE_CODE_ENABLE_CFC value a Claude launched
// with env receives: the launch environment's whenever it sets the name, even
// blank, since it replaces the daemon's, otherwise the daemon's own.
func claudeInChromeSwitch(env map[string]string) string {
	if value, set := claudeInChromeEnvValue(env, runtime.GOOS); set {
		return value
	}
	return os.Getenv(claudeInChromeEnv)
}

// ClaudeInChromeEnvValue reads CLAUDE_CODE_ENABLE_CFC from env as a launch on goos does.
func ClaudeInChromeEnvValue(env map[string]string, goos string) (string, bool) {
	return claudeInChromeEnvValue(env, goos)
}

// claudeInChromeEnvValue is the CLAUDE_CODE_ENABLE_CFC value env sets and
// whether it sets one. Windows names are case-insensitive and the process
// environment keeps the entry whose name sorts last.
func claudeInChromeEnvValue(env map[string]string, goos string) (string, bool) {
	if goos != "windows" {
		value, set := env[claudeInChromeEnv]
		return value, set
	}
	name, value, set := "", "", false
	for key, v := range env {
		if strings.EqualFold(key, claudeInChromeEnv) && key >= name {
			name, value, set = key, v, true
		}
	}
	return value, set
}

// Claude Code (verified in 2.1.287 through 2.1.302; the gate that enables it
// defaults on from about 2.1.285) shows a one-time "Make auto mode your default
// permission mode?" dialog once the session is idle, when the global config has
// completed onboarding without hasSeenAutoDefaultNudge, user settings set a
// permissions.defaultMode other than "auto", and no project, local, flag, or
// policy settings set a defaultMode. The dialog takes the keyboard: text AO
// pastes into the pane is swallowed and its Enter picks the focused "Yes",
// which switches the running session to auto mode and rewrites the user's
// settings.json defaultMode to "auto".
//
// autoDefaultNudgeGuardArgs suppresses it per session for an explicit AO
// permission mode by also passing that mode as the flag-settings defaultMode.
// The --permission-mode flag still decides the starting mode (it outranks every
// settings defaultMode), so the session's mode and the user's files are
// unchanged. AO's default mode passes no flag and returns nil here: mirroring
// the user's defaultMode would change the mode whenever the project environment
// points Claude at another CLAUDE_CONFIG_DIR, so PreLaunch marks the dialog
// seen in the global config instead.
func autoDefaultNudgeGuardArgs(policy agentruntime.PermissionPolicy) []string {
	settings := autoDefaultNudgeGuardSettings(policy)
	if settings == nil {
		return nil
	}
	encoded, err := json.Marshal(settings)
	if err != nil {
		return nil
	}
	return []string{"--settings", string(encoded)}
}

// autoDefaultNudgeGuardSettings is the flag-settings content of
// autoDefaultNudgeGuardArgs, or nil when the mode needs no guard.
func autoDefaultNudgeGuardSettings(policy agentruntime.PermissionPolicy) map[string]any {
	flag := agentruntime.ClaudePermissionArgs(policy)
	if len(flag) != 2 {
		return nil
	}
	return map[string]any{"permissions": map[string]any{"defaultMode": flag[1]}}
}

// userSettingsOfferAutoDefaultNudge reports whether the user's own Claude
// settings carry the defaultMode that makes Claude offer the auto-mode default
// dialog. Unreadable or unparsable settings report false: AO then leaves the
// global config alone.
func userSettingsOfferAutoDefaultNudge(settingsPath string) bool {
	data, err := os.ReadFile(settingsPath) //nolint:gosec // the user's own Claude settings path
	if err != nil {
		return false
	}
	var settings struct {
		Permissions struct {
			DefaultMode string `json:"defaultMode"`
		} `json:"permissions"`
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		return false
	}
	mode := strings.TrimSpace(settings.Permissions.DefaultMode)
	return mode != "" && mode != "auto"
}

// GetRestoreCommand rebuilds the argv that continues an existing Claude Code
// session: `claude [--model <model>] [--permission-mode <mode>]
// --resume <agentSessionId>`. It prefers the hook-captured native session id
// from cfg.Session.Metadata["agentSessionId"]; for sessions created before
// hooks captured it, it falls back to the deterministic UUID AO pins via
// --session-id at launch. ok is false only when neither is available, so the
// caller fresh-spawns. The command applies the caller's model selection,
// permission mode, and current standing system instructions. A blank model
// leaves model selection to Claude. When Prompt is present it is passed as the
// resume-time user turn, avoiding a fragile terminal paste into Claude's TUI.
func (p *Plugin) GetRestoreCommand(ctx context.Context, cfg ports.RestoreConfig) (cmd []string, ok bool, err error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if _, ok := agentruntime.RestoreIdentity(
		agentruntime.HarnessClaudeCode,
		cfg.Session.ID,
		cfg.Session.Metadata,
	); !ok {
		return nil, false, nil
	}

	binary, err := p.claudeBinary(ctx)
	if err != nil {
		return nil, false, err
	}
	permissions, notice := terminalPermissions(cfg.Permissions, cfg.Env, cfg.Session.WorkspacePath)
	return agentruntime.BuildRestoreCommand(agentruntime.RestoreConfig{
		Harness:          agentruntime.HarnessClaudeCode,
		Binary:           binary,
		SessionID:        cfg.Session.ID,
		Metadata:         cfg.Session.Metadata,
		ProviderArgs:     claudeLaunchSettingsArgs(cfg.Config.Launch, agentruntime.PermissionPolicy(permissions), notice),
		Model:            cfg.Config.Model,
		Effort:           cfg.Config.Effort,
		Prompt:           cfg.Prompt,
		SystemPrompt:     cfg.SystemPrompt,
		SystemPromptFile: cfg.SystemPromptFile,
		Permission:       agentruntime.PermissionPolicy(permissions),
		AllowedTools:     cfg.AllowedTools,
		DisallowedTools:  cfg.DisallowedTools,
	})
}

// SessionInfo surfaces the normalized session metadata that the Claude Code
// hooks persisted into AO's store: the native session id, the title (the
// first user prompt), and the summary (the final assistant message). It reads
// only from session.Metadata — never from transcript files — and returns
// ok=false when none of those fields are present. Metadata is intentionally nil:
// there is no Claude-specific field callers need beyond the normalized ones.
func (p *Plugin) SessionInfo(ctx context.Context, session ports.SessionRef) (ports.SessionInfo, bool, error) {
	if err := ctx.Err(); err != nil {
		return ports.SessionInfo{}, false, err
	}
	info, ok := agentbase.StandardSessionInfo(session)
	return info, ok, nil
}

// NativeConversationID bridges Claude Code's terminal and ACP surfaces. Both
// use the same native Claude session UUID. AO terminal sessions pin a
// deterministic UUID, while Chat persists the id returned by claude-agent-acp.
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
	if id == "" && session.ID != "" {
		id = claudeSessionUUID(session.ID)
	}
	return id, id != "", nil
}

// NativeConversationExists distinguishes Claude's reserved session UUID from
// a conversation that Claude has actually persisted. Claude Code accepts
// --session-id before the first prompt, but does not create its JSONL transcript
// until the conversation has content. Passing that reserved-but-empty UUID to
// either `claude --resume` or ACP session/load returns "No conversation found".
//
// The Agent SDK documents local transcripts at
// ~/.claude/projects/<project-key>/<session-id>.jsonl (or beneath
// CLAUDE_CONFIG_DIR). We only test for a non-empty top-level transcript; AO does
// not parse or project provider files here.
func (p *Plugin) NativeConversationExists(
	ctx context.Context,
	_ ports.SessionRef,
	nativeConversationID string,
	env map[string]string,
) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	id := strings.TrimSpace(nativeConversationID)
	if !isUUID(id) {
		return false, nil
	}
	configDir := strings.TrimSpace(env["CLAUDE_CONFIG_DIR"])
	if configDir == "" {
		configDir = strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR"))
	}
	if configDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return false, errors.Errorf("claude-code: resolve transcript root: %w", err)
		}
		configDir = filepath.Join(home, ".claude")
	}
	projectsDir := filepath.Join(configDir, "projects")
	projects, err := os.ReadDir(projectsDir)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("claude-code: read transcript root %s: %w", projectsDir, err)
	}
	for _, project := range projects {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if !project.IsDir() {
			continue
		}
		info, err := os.Stat(filepath.Join(projectsDir, project.Name(), id+".jsonl"))
		switch {
		case err == nil && info.Mode().IsRegular() && info.Size() > 0:
			return true, nil
		case err == nil, os.IsNotExist(err):
			continue
		default:
			return false, errors.Errorf("claude-code: inspect transcript for %s: %w", id, err)
		}
	}
	return false, nil
}

func isUUID(value string) bool {
	_, err := uuid.Parse(value)
	return err == nil
}

// claudeSessionUUID maps an AO session id onto a stable Claude Code
// session UUID via UUIDv5 over a fixed namespace, so the same AO session
// always resolves to the same Claude session.
func claudeSessionUUID(aoSessionID string) string {
	return agentruntime.ClaudeSessionID(aoSessionID)
}

// SessionUUID maps an AO session id onto the native Claude Code session UUID
// used by --session-id and --resume.
func SessionUUID(aoSessionID string) string {
	return claudeSessionUUID(aoSessionID)
}

// claudeBinarySpec locates the claude binary: PATH first, then the native
// installer's locations, npm global, Homebrew, and the claude-managed dir.
var claudeBinarySpec = binaryutil.BinarySpec{
	Label:         "claude",
	Names:         []string{"claude"},
	WinNames:      []string{"claude.exe", "claude.cmd", "claude"},
	UnixPaths:     []string{"/usr/local/bin/claude", "/opt/homebrew/bin/claude"},
	UnixHomePaths: binaryutil.NodeManagedUnixHomePaths("claude", []string{".claude", "local", "claude"}),
	NodeManaged:   true,
	WinPaths: []binaryutil.WinPath{
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"}},
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "claude.exe"}},
		{Base: binaryutil.WinAppData, Parts: []string{"npm", "claude.cmd"}},
	},
}

// ResolveClaudeBinary returns the path to the claude binary, or a wrapped
// ports.ErrAgentBinaryNotFound when it is absent.
func ResolveClaudeBinary(ctx context.Context) (string, error) {
	binary, err := binaryutil.ResolveBinary(ctx, claudeBinarySpec)
	if err != nil {
		return "", err
	}
	return resolveNativeWindowsClaude(binary, runtime.GOOS), nil
}

// resolveNativeWindowsClaude unwraps the npm-generated command shim to the
// native executable shipped by Claude Code. The ACP bridge passes this path to
// Node child_process.spawn, which cannot execute .cmd files directly on current
// Node releases.
func resolveNativeWindowsClaude(path, goos string) string {
	if goos != "windows" || !strings.EqualFold(filepath.Ext(path), ".cmd") {
		return path
	}
	for _, candidate := range windowsNativeClaudeCandidatesForShim(path) {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return path
}

func windowsNativeClaudeCandidatesForShim(shim string) []string {
	dir := filepath.Dir(shim)
	candidates := []string{
		filepath.Join(dir, "claude.exe"),
		filepath.Join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
	}
	// AO's managed launcher lives apart from the npm prefix it starts; the
	// native executable is in the current managed release.
	if current, ok := binaryutil.ManagedCurrentDir(shim, "claude-code"); ok {
		candidates = append(candidates, filepath.Join(current, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"))
	}
	return candidates
}

func (p *Plugin) claudeBinary(ctx context.Context) (string, error) {
	p.binaryMu.Lock()
	defer p.binaryMu.Unlock()

	if p.resolvedBinary != "" {
		return p.resolvedBinary, nil
	}

	binary, err := ResolveClaudeBinary(ctx)
	if err != nil {
		return "", err
	}
	p.resolvedBinary = binary
	return binary, nil
}

// claudeConfigPath returns the path to Claude Code's global config file,
// ~/.claude.json.
func claudeConfigPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", errors.Errorf("claude-code: resolve home directory: %w", err)
	}
	return filepath.Join(home, ".claude.json"), nil
}

// ensureWorkspaceTrusted records workspacePath as trusted in Claude Code's
// config so the interactive trust dialog does not block a spawned session.
//
// It is additive and concurrency-safe: it reads the existing config, sets
// only projects[workspacePath].hasTrustDialogAccepted = true (preserving the
// rest of the entry and every other project), and writes back via a
// temp-file + atomic rename. If the path is already trusted, it makes no
// write at all. A missing config file is treated as an empty one; a
// zero-byte or corrupt config file is refused rather than overwritten.
// claudeTrustMu serializes ensureWorkspaceTrusted within the process. Concurrent
// spawns to different workspaces otherwise read the same ~/.claude.json snapshot
// and the last rename drops the other's trust entry.
var claudeTrustMu sync.Mutex

func ensureWorkspaceTrusted(configPath, workspacePath string) error {
	return ensureWorkspaceTrustedForOS(configPath, workspacePath, runtime.GOOS)
}

func ensureWorkspaceTrustedForOS(configPath, workspacePath, goos string) error {
	return ensureClaudeLaunchConfigForOS(configPath, workspacePath, false, goos)
}

// ensureClaudeLaunchConfigForOS records workspace trust and, when
// markAutoDefaultNudgeSeen is set, hasSeenAutoDefaultNudge (see
// autoDefaultNudgeGuardArgs) in one additive, atomic config write. The nudge
// flag only records that the dialog was dealt with; it never touches the
// user's permission mode.
func ensureClaudeLaunchConfigForOS(configPath, workspacePath string, markAutoDefaultNudgeSeen bool, goos string) error {
	claudeTrustMu.Lock()
	defer claudeTrustMu.Unlock()
	if goos == "windows" {
		workspacePath = strings.ReplaceAll(workspacePath, `\`, "/")
	}

	root := map[string]any{}
	data, err := os.ReadFile(configPath)
	for retry := newClaudeConfigRetry(); retry.again(err); {
		data, err = os.ReadFile(configPath)
	}
	switch {
	case err == nil:
		if len(bytes.TrimSpace(data)) == 0 {
			// A zero-byte read means we may have caught some other writer
			// mid-truncate. Treat it like a corrupt file, not a missing
			// one: refuse to write rather than silently replacing the
			// user's real config (oauthAccount, projects history, etc.)
			// with one containing only the trust entry.
			return errors.Errorf("claude-code: %s is empty; refusing to overwrite", configPath)
		}
		if err := json.Unmarshal(data, &root); err != nil {
			return errors.Errorf("claude-code: parse %s: %w", configPath, err)
		}
	case os.IsNotExist(err):
		// Treat as empty config; we'll create it.
	default:
		return errors.Errorf("claude-code: read %s: %w", configPath, err)
	}

	projects, _ := root["projects"].(map[string]any)
	if projects == nil {
		projects = map[string]any{}
		root["projects"] = projects
	}

	entry, _ := projects[workspacePath].(map[string]any)
	if entry == nil {
		entry = map[string]any{}
		projects[workspacePath] = entry
	}

	changed := false
	if trusted, ok := entry["hasTrustDialogAccepted"].(bool); !ok || !trusted {
		entry["hasTrustDialogAccepted"] = true
		changed = true
	}
	if seen, _ := root["hasSeenAutoDefaultNudge"].(bool); markAutoDefaultNudgeSeen && !seen {
		root["hasSeenAutoDefaultNudge"] = true
		changed = true
	}
	if !changed {
		// Already prepared — no write needed, so no race window at all.
		return nil
	}

	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return errors.Errorf("claude-code: encode %s: %w", configPath, err)
	}

	// Atomic write: temp file in the same directory, then rename. Matches
	// how Claude Code itself updates this file, so concurrent updates are
	// last-writer-wins rather than corrupting. A CLAUDE_CONFIG_DIR Claude has
	// not used yet may not exist; Claude creates it the same way.
	dir := filepath.Dir(configPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return errors.Errorf("claude-code: create config directory: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".claude.json.tmp-*")
	if err != nil {
		return errors.Errorf("claude-code: create temp config: %w", err)
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }() // no-op once renamed

	if _, err := tmp.Write(out); err != nil {
		_ = tmp.Close()
		return errors.Errorf("claude-code: write temp config: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return errors.Errorf("claude-code: close temp config: %w", err)
	}
	err = os.Rename(tmpName, configPath)
	for retry := newClaudeConfigRetry(); retry.again(err); {
		err = os.Rename(tmpName, configPath)
	}
	if err != nil {
		return errors.Errorf("claude-code: replace config: %w", err)
	}
	return nil
}

// InvalidateBinaryResolution forgets the cached executable path, so the next
// launch resolves it again: after AO installs a managed copy, for example.
func (p *Plugin) InvalidateBinaryResolution() {
	p.binaryMu.Lock()
	p.resolvedBinary = ""
	p.binaryMu.Unlock()
}

// SupportsTerminalVersionRefresh opts into exact-conversation idle restarts.
// The restore command re-applies session options and explicitly selects the
// captured native conversation rather than selecting the latest session.
func (*Plugin) SupportsTerminalVersionRefresh() bool { return true }

var _ ports.AgentTerminalVersionRefresher = (*Plugin)(nil)
