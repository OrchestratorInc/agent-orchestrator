package domain

import (
	"encoding/json"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// PermissionMode controls how much review an agent requires before acting. It
// lives in domain (not ports) so the typed AgentConfig can carry it; ports
// re-exports it as a type alias so agent adapters keep referring to
// ports.PermissionMode unchanged.
type PermissionMode string

// The permission modes adapters map onto their agent's native approval flags.
const (
	// PermissionModeDefault is special: adapters choose their own baseline
	// behavior for it. Most defer to the agent's own config; some managed
	// adapters may map it to a safer non-interactive default.
	PermissionModeDefault           PermissionMode = "default"
	PermissionModeAcceptEdits       PermissionMode = "accept-edits"
	PermissionModeAuto              PermissionMode = "auto"
	PermissionModeBypassPermissions PermissionMode = "bypass-permissions"
	// PermissionModeAsk is Codex's read-only sandbox, which asks before anything
	// else. Only a session started by one that asks runs in it: Codex's default
	// grants full access. It is never a setting or a mode a caller can request.
	PermissionModeAsk PermissionMode = "ask"
)

// AgentConfig is the typed per-project agent configuration. It replaces the
// former free-form map so the fields are validated and the API/UI render a
// real form rather than arbitrary JSON. An empty value (IsZero) means unset.
type AgentConfig struct {
	// Model overrides the agent's default model (e.g. claude-opus-4-5).
	// An explicit empty JSON model selects the provider default instead of inheriting.
	Model string `json:"model,omitempty"`
	// DefaultModel retains an explicit empty model through storage and API JSON.
	// It uses the existing model field, so the wire shape stays unchanged.
	DefaultModel bool `json:"-"`
	// Effort selects a model-advertised reasoning level. Empty defers to the
	// provider/model default.
	Effort string `json:"effort,omitempty"`
	// Mode selects an agent-owned operating mode when the adapter exposes modes
	// instead of raw model ids (currently Amp: low|medium|high|ultra).
	Mode string `json:"mode,omitempty"`
	// Permissions sets the agent's starting permission mode. Empty inherits the
	// project/role preference; new sessions fall back to Auto when none is saved.
	// Other adapter callers retain their existing baseline for an empty value.
	Permissions PermissionMode `json:"permissions,omitempty"`
	// TerminateOnPRMerge controls whether sessions auto-terminate when their PR
	// is merged. Nil falls back to surrounding project/global configuration.
	TerminateOnPRMerge *bool `json:"terminateOnPrMerge,omitempty"`
	// Launch carries one session's own launch choices to its adapter. It is
	// never part of a saved or served project config.
	Launch AgentLaunchOptions `json:"-"`
}

// MarshalJSON preserves the difference between an inherited model (omitted)
// and a deliberate provider default ("model":"").
func (c AgentConfig) MarshalJSON() ([]byte, error) {
	type plain AgentConfig
	var model *string
	if c.Model != "" || c.DefaultModel {
		model = &c.Model
	}
	return json.Marshal(struct {
		plain
		Model *string `json:"model,omitempty"`
	}{plain: plain(c), Model: model})
}

// UnmarshalJSON retains explicit provider defaults while accepting unknown
// settings from configs saved by other versions.
func (c *AgentConfig) UnmarshalJSON(data []byte) error {
	type plain AgentConfig
	var wire struct {
		plain
		Model *string `json:"model,omitempty"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	*c = AgentConfig(wire.plain)
	if wire.Model != nil {
		c.Model = *wire.Model
		c.DefaultModel = c.Model == ""
	}
	return nil
}

// AgentLaunchOptions are choices a terminal agent only reads when it starts.
// AO stores them with the session so a later restart launches it the same way.
type AgentLaunchOptions struct {
	// FastMode starts the agent on its faster tier (Codex).
	FastMode bool `json:"fastMode,omitempty"`
	// FastModeOff starts Codex on its standard tier even where its config or the
	// model would pick the faster one, as a switch whose picker showed it off asks.
	FastModeOff bool `json:"fastModeOff,omitempty"`
	// Ultracode starts Claude Code with Ultracode on.
	Ultracode bool `json:"ultracode,omitempty"`
	// AutoCompactWindow is where Claude Code compacts on its own: "200k", "500k" or "1m".
	// "off" turns compaction off on agents that can (see CanTurnOffAutoCompact).
	AutoCompactWindow string `json:"autoCompactWindow,omitempty"`
	// HandoffNote is a terminal switch target's note, kept until the target has
	// started. A relaunch that finds it follows a switch cut short by a daemon
	// stop or crash, and delivers the note in place of the session's task.
	HandoffNote string `json:"handoffNote,omitempty"`
}

// AutoCompactTokens is each compaction window choice as a token count.
var AutoCompactTokens = map[string]int{"200k": 200_000, "500k": 500_000, "1m": 1_000_000}

// AutoCompactOff turns an agent's own compaction off, on agents that can (OpenCode).
const AutoCompactOff = "off"

// CanTurnOffAutoCompact reports whether AutoCompactOff reaches the harness when it starts.
func CanTurnOffAutoCompact(harness AgentHarness) bool {
	return harness == HarnessOpenCode || harness == HarnessOpenCodeV2
}

// AutoCompactWindowProblem says why harness cannot take an auto-compaction
// choice, or returns "" when it can. Empty, the agent's own default, suits
// every agent.
func AutoCompactWindowProblem(harness AgentHarness, window string) string {
	switch {
	case window == "":
		return ""
	case AutoCompactTokens[window] > 0:
		if harness == HarnessClaudeCode {
			return ""
		}
		return fmt.Sprintf("auto-compaction window %q is for Claude Code; %s takes none", window, harness)
	case window == AutoCompactOff:
		if CanTurnOffAutoCompact(harness) {
			return ""
		}
		return fmt.Sprintf("%s cannot turn auto-compaction off", harness)
	default:
		return fmt.Sprintf("auto-compaction window %q is not one of 200k, 500k, 1m, off", window)
	}
}

// CanUseFastMode reports whether a Fast mode choice reaches harness. Only
// Codex reads it.
func CanUseFastMode(harness AgentHarness) bool {
	return harness == HarnessCodex
}

// IsZero reports whether the config carries no settings, so storage can persist
// SQL NULL and resolution can skip an empty config.
func (c AgentConfig) IsZero() bool {
	return c == AgentConfig{}
}

// Valid reports whether the mode is one AO knows. Empty counts as valid: it means
// "the adapter's own baseline", which is a legitimate choice rather than a missing
// one.
func (m PermissionMode) Valid() bool {
	switch m {
	case "", PermissionModeDefault, PermissionModeAcceptEdits,
		PermissionModeAuto, PermissionModeBypassPermissions:
		return true
	default:
		return false
	}
}

// PortablePermissionMode is the mode an agent's own mode means in AO's shared
// vocabulary. Codex's default already grants full access (AO runs it with no
// approvals and no sandbox, and shows it as Full access), so it is
// bypass-permissions; every other mode means the same for every agent.
func PortablePermissionMode(harness AgentHarness, mode PermissionMode) PermissionMode {
	if harness == HarnessCodex && mode == PermissionModeDefault {
		return PermissionModeBypassPermissions
	}
	if mode == PermissionModeAsk {
		return PermissionModeDefault
	}
	return mode
}

// AgentPermissionMode is mode as harness takes it: only Codex knows ask, and other agents ask in their default.
func AgentPermissionMode(harness AgentHarness, mode PermissionMode) PermissionMode {
	if mode == PermissionModeAsk && harness != HarnessCodex {
		return PermissionModeDefault
	}
	return mode
}

// RaisedPermissionMode is the limit a person's pick of mode for harness sets on a session that started in ask mode.
func RaisedPermissionMode(harness AgentHarness, mode PermissionMode) PermissionMode {
	switch mode = PortablePermissionMode(harness, mode); mode {
	case PermissionModeAcceptEdits, PermissionModeAuto, PermissionModeBypassPermissions:
		return mode
	default:
		return ""
	}
}

// EffectivePermissions is the session's launch mode, or the one a person has raised it to.
func (m SessionMetadata) EffectivePermissions() PermissionMode {
	if m.Permissions == PermissionModeAsk && m.RaisedPermissions != "" {
		return m.RaisedPermissions
	}
	return m.Permissions
}

// RaisesLimit reports whether saving raised would let Codex do more in this session than it may now.
func (m SessionMetadata) RaisesLimit(raised PermissionMode) bool {
	if m.Permissions != PermissionModeAsk {
		return false
	}
	if raised == "" {
		raised = PermissionModeAsk
	}
	return codexPermissionRank(raised) > codexPermissionRank(m.EffectivePermissions())
}

// LimitPermission keeps Codex within ask, or within what a person chose since, in a session that started in ask mode.
func (m SessionMetadata) LimitPermission(harness AgentHarness, mode PermissionMode) PermissionMode {
	if harness != HarnessCodex || m.Permissions != PermissionModeAsk {
		return mode
	}
	limit := m.EffectivePermissions()
	if codexPermissionRank(mode) > codexPermissionRank(limit) {
		return limit
	}
	return mode
}

func codexPermissionRank(mode PermissionMode) int {
	switch mode {
	case PermissionModeAsk:
		return 0
	case PermissionModeAcceptEdits:
		return 1
	case PermissionModeAuto:
		return 2
	default:
		return 3
	}
}

// Validate rejects values outside the typed vocabulary so a bad config is
// refused when it is set (CLI/API) rather than silently dropped at spawn.
func (c AgentConfig) Validate() error {
	switch c.Mode {
	case "", "low", "medium", "high", "ultra":
	default:
		return errors.Errorf("invalid mode %q: want one of low, medium, high, ultra", c.Mode)
	}
	if c.Permissions.Valid() {
		return nil
	}
	return errors.Errorf("invalid permissions %q: choose a supported permission mode", c.Permissions)
}
