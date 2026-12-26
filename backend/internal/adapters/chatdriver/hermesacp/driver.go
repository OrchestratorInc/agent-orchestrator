// Package hermesacp binds the user's own Hermes installation to AO's reusable
// ACP Chat transport.
package hermesacp

import (
	"context"
	"log/slog"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hermes"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// hermesACPVersionTimeout bounds the `hermes acp --version` admission probe.
const hermesACPVersionTimeout = 10 * time.Second

// New launches `hermes acp` from the exact binary resolved by the existing
// Hermes agent plugin. Hermes keeps filesystem and terminal execution in its
// own process; AO advertises neither ACP client capability and receives typed
// session updates and permission requests.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return newDriver(plugin, versionProbe, log)
}

func newDriver(plugin nativeacp.Plugin, probe nativeacp.VersionProbe, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		// Subagents are read from Hermes's state.db; see subagents.go.
		StoredSubagents: storedSubagents(),
		Harness:         domain.HarnessHermes,
		HideCommand:     hiddenCommands,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityDiffs: true,
		},
		Configure:          configure,
		SessionMode:        sessionMode,
		SessionOptions:     sessionOptions,
		SessionPreamble:    SessionPreamble,
		ResetsConversation: resetsConversation,
		PermissionPolicy:   permissionPolicy,
		HistoryReconciler:  reconcileReplay,
		PromptErrorFailure: promptErrorFailure,
		VersionProbe:       probe,
		SteerPrompt:        steerPrompt,
		// Hermes is a shell agent bound to the session workspace: its filesystem
		// reach is the whole workspace root, so a multi-repo workspace's child
		// repositories are reachable from its cwd without ACP
		// additional-directories support (which hermes does not advertise).
		// Sending them is neither possible nor needed; the standing prompt's
		// workspace section names the child repositories for the model.
		ImplicitWorkspaceDirectories: true,
		// Hermes' session modes are edit-approval policies (default/accept_edits/
		// dont_ask) that AO's own permission setting already drives through
		// sessionMode on every turn. Surfacing the provider list as well rendered
		// one setting twice in the composer: a three-row "mode" picker that
		// flipped back to Default whenever the approval choice moved, and hid
		// AO's fuller four-mode picker behind the provider catalog. The session
		// still receives set_mode per turn; only the duplicate picker is dropped.
		SuppressSessionModes: true,
	}, log)
}

// outputLanguageInstruction pins every hermes chat session to English. Hermes
// sessions commonly run on the Z.ai/GLM models, which narrate tool calls in
// their native Chinese style; that narration flows verbatim into the AO chat
// transcript and into edit/permission approval cards, so a reader who cannot
// read Chinese cannot tell what they are approving. This is a harness-level
// constant: no per-project configuration has to remember it.
const outputLanguageInstruction = "Output language: all user-visible output (narration, tool-call text, permission and edit approval requests, diff context, commit and PR text) must be in English. Never output Chinese."

// SessionPreamble delivers AO's standing instructions as a text block ahead of
// the first prompt. Stock Hermes's ACP adapter proxies every prompt to its
// shared gateway process (GatewayACPAgent -> prompt.submit RPC) and executes
// turns there, so a HERMES_EPHEMERAL_SYSTEM_PROMPT set on the `hermes acp`
// child never reaches the model — Hermes silently falls back to the user's
// profile system prompt. Like DeepSeek Harness, Hermes accepts no
// system-prompt launch flag and reads no session/new _meta, so plain text on
// the first turn is the only channel it follows. The output-language pin rides
// in the same block. The preamble leads only the first prompt of a new
// provider session; that is correct here, because a fresh provider session is
// created on every chat-host relaunch and each one gets it. A `/reset` clears
// it from the same provider session, so resetsConversation re-arms it for the
// prompt after the reset.
func SessionPreamble(cfg acpdriver.LaunchConfig) []acpsdk.ContentBlock {
	standing := strings.TrimSpace(cfg.SystemPrompt)
	if standing == "" {
		return nil
	}
	return []acpsdk.ContentBlock{acpdriver.StandingInstructionsBlock(
		standing + "\n" + outputLanguageInstruction,
	)}
}

// resetsConversation reports a prompt Hermes runs as its history-clearing
// command instead of a model turn: `/reset` or its aliases `/new` and `/clear`.
// It matches the way Hermes' ACP adapter dispatches slash commands: a
// text-only prompt, the command name case-insensitive, arguments allowed. The
// ACP session id survives the reset, so nothing relaunches to re-deliver
// SessionPreamble.
func resetsConversation(prompt []acpsdk.ContentBlock) bool {
	var text strings.Builder
	for _, block := range prompt {
		if block.Text == nil {
			return false
		}
		text.WriteString(block.Text.Text)
	}
	fields := strings.Fields(text.String())
	if len(fields) == 0 {
		return false
	}
	switch strings.ToLower(fields[0]) {
	case "/reset", "/new", "/clear":
		return true
	}
	return false
}

// configure adds provider-native arguments and environment overlays. Hermes'
// ACP server has no launch-time model flag — models are session-owned and
// switched through the ACP config options the session response advertises. The
// HERMES_EPHEMERAL_SYSTEM_PROMPT overlay is kept even though it is unreliable:
// Hermes's gateway executes turns in a process that never sees this child's
// environment, so the standing prompt actually reaches the model through
// SessionPreamble above — the overlay stays only on the chance a future Hermes
// honors it at launch, in which case folding the persona in ahead of AO's
// instructions mirrors the TUI launch path. The native side is resolved by
// OriginalEphemeralPrompt: an explicit prompt inherited through the
// environment wins over the config.yaml overlay, mirroring GetAgentHooks.
func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"acp"}
	env := map[string]string(nil)
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		persona, err := hermes.OriginalEphemeralPrompt(cfg.Env)
		if err != nil {
			return nil, nil, err
		}
		combined, err := hermes.ComposeEphemeralPrompt(persona, prompt)
		if err != nil {
			return nil, nil, err
		}
		env = map[string]string{"HERMES_EPHEMERAL_SYSTEM_PROMPT": combined}
	}
	return args, env, nil
}

// sessionMode maps AO's approval vocabulary onto Hermes' ACP session modes.
// Hermes' modes are edit-approval policies (`default` asks, `accept_edits`
// auto-allows workspace edits, `dont_ask` auto-allows all edits for the
// session), so both of AO's autonomous modes land on `dont_ask`; bypass's
// client-side remainder is handled by permissionPolicy. Default must resolve to
// the explicit `default` mode id: an empty result makes the shared ACP
// conversation skip session/set_mode entirely, so a session started in
// accept_edits or dont_ask keeps auto-allowing edits after the user selects
// Default, because Hermes has already approved them internally.
func sessionMode(mode ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeDefault:
		return hermesModeDefault
	case ports.PermissionModeAcceptEdits:
		return hermesModeAcceptEdits
	case ports.PermissionModeAuto, ports.PermissionModeBypassPermissions:
		return hermesModeDontAsk
	default:
		return ""
	}
}

// Hermes' ACP session mode ids, read from the mode list the Hermes ACP server
// advertises in session/new (acp_adapter/server.py _MODES). Pinned here so a
// provider-side rename surfaces as an unknown-mode error instead of silently
// dropping the user's approval choice.
const (
	hermesModeDefault     = "default"
	hermesModeAcceptEdits = "accept_edits"
	hermesModeDontAsk     = "dont_ask"
)

// sessionOptions selects the composer's model like every sibling native ACP
// binding. Hermes advertises provider-prefixed ids (auto:anthropic/claude-…,
// openrouter:anthropic/claude-…) while its configuration names the bare model,
// so the shared legacy model resolve matches the requested value against each
// advertised id's provider-prefixed suffix (acp/config_options.go
// resolveProviderPrefixedChoice); the launch carries no model flag because
// models are session-owned.
//
// Effort is not sent. Hermes' session advertises `model`, `mode` and effort
// surfaces, and
// like Copilot an effort carried over from another harness's settings must not
// fail the session: rejecting it would also fail every Resume, and AO's Hermes
// composer has no effort control to clear it with.
func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	if model := strings.TrimSpace(settings.Model); model != "" {
		return []acpdriver.SessionOption{{ID: "model", Value: model}}
	}
	return nil
}

// permissionPolicy resolves permission requests that have an exact AO policy
// mapping before the generic client parks them for a human. Only bypass
// qualifies: in bypass mode AO answers every Hermes dangerous-command approval
// with allow, because Hermes' ACP server has no server-side bypass switch. The
// answer is always allow_once, even though Hermes also offers allow_session and
// allow_always kinds: Hermes persists those grants in a session cache that
// set_session_mode(default) does not clear (acp_adapter/permissions.py
// _persist_choice, tools/approval.py is_approved), so a command approved during
// bypass would keep running unattended after the user selects Default.
// allow_once keeps every later request governed by whatever AO's policy
// resolves at that time. Schedule cards are the exception: Hermes asks for them
// even under its own yolo mode, because the job acts later, unwatched.
func permissionPolicy(
	mode ports.PermissionMode,
	params acpsdk.RequestPermissionRequest,
) (acpsdk.PermissionOptionId, bool) {
	if ports.NormalizePermissionMode(mode) != ports.PermissionModeBypassPermissions {
		return "", false
	}
	if isScheduleCard(params.ToolCall) {
		return "", false
	}
	// Hermes always offers allow_once first (acp_adapter/permissions.py
	// _build_permission_options). Without it, park the request for a human
	// rather than grant a persistence AO cannot revoke by switching modes.
	return permissionOption(params.Options, acpsdk.PermissionOptionKindAllowOnce)
}

// scheduleCardLabel is hard-coded by Hermes (tools/cronjob_consent.py); the model only names the job after it.
const scheduleCardLabel = "<cronjob_manage>"

func isScheduleCard(call acpsdk.ToolCallUpdate) bool {
	input, _ := call.RawInput.(map[string]any)
	command, _ := input["command"].(string)
	return strings.HasPrefix(strings.TrimSpace(command), scheduleCardLabel)
}

func permissionOption(
	options []acpsdk.PermissionOption,
	kind acpsdk.PermissionOptionKind,
) (acpsdk.PermissionOptionId, bool) {
	for _, option := range options {
		if option.Kind == kind {
			return option.OptionId, true
		}
	}
	return "", false
}

// versionProbe gates admission on `hermes acp --version` succeeding, which
// proves the resolved executable's ACP entry point imports and answers before
// a session launch pays for the full startup.
func versionProbe(ctx context.Context, bin string) error {
	probeCtx, cancel := context.WithTimeout(ctx, hermesACPVersionTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(probeCtx, bin, "acp", "--version")
	cmd.WaitDelay = 2 * time.Second
	out, err := cmd.Output()
	if err != nil {
		return errors.Errorf("hermes acp --version: %w", err)
	}
	if strings.TrimSpace(string(out)) == "" {
		return errors.New("hermes acp --version printed no version")
	}
	return nil
}
