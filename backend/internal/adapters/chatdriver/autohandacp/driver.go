// Package autohandacp binds the user's own Autohand Code CLI installation to
// AO's reusable ACP Chat transport.
//
// Autohand serves ACP from the CLI itself (`autohand --acp`). Its separate
// `@autohandai/autohand-acp` adapter is archived: it rejects the CLI's durable
// account sign-in and lists none of the account's models, so AO does not use
// it. AO launches the exact `autohand` binary its agent plugin resolves and
// keeps that plugin as the auth probe; login, models, skills and MCP
// configuration remain the user's own.
package autohandacp

import (
	"context"
	"log/slog"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Autohand's ACP session modes (0.9.8 through 0.9.14 advertise default, plan,
// yolo and automode).
const (
	// modeAsk sends each action that needs approval to the client.
	modeAsk = "default"
	// modeYOLO approves every action without asking the client.
	modeYOLO = "yolo"
)

// New launches `autohand --acp` from the binary resolved by the existing
// Autohand agent plugin.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return newDriver(plugin, versionProbe, log)
}

func newDriver(plugin nativeacp.Plugin, probe nativeacp.VersionProbe, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:              domain.HarnessAutohand,
		Configure:            nativeacp.RefuseDisabledTools("Autohand ACP", configure),
		SessionMode:          sessionMode,
		SessionOptions:       sessionOptions,
		SessionPreamble:      sessionPreamble,
		ResetsConversation:   resetsConversation,
		SuppressSessionModes: true,
		HideCommand:          acpdriver.HideCommands("yolo", "automode", "settings"),
		ValidatePrompt:       validatePrompt,
		VersionProbe:         probe,
		// Ask mode raises every gated action over ACP. AO answers them itself
		// only in its auto modes; default and accept-edits keep the user's
		// approval flow (accept-edits allows a file change once).
		PermissionPolicy: permissionPolicy(),
	}, log)
}

// configure selects Autohand's built-in ACP server. Model and approval mode
// are set over ACP after session/new, and standing instructions travel as the
// session preamble: in ACP mode Autohand ignores its system-prompt flags.
func configure(context.Context, acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	// Autohand restores its launch-time permission baseline when leaving YOLO.
	return []string{"--acp", "--set", "permissions.mode=interactive", "--set", "permissions.rememberSession=false"}, nil, nil
}

// sessionMode maps AO's approval vocabulary onto Autohand's mode ids. Every
// mode short of bypass stays in Ask, so each gated action reaches AO's
// permission policy and stays visible in the chat. Bypass selects YOLO, where
// Autohand asks nothing. Plan and Auto are Autohand workflows, not approval
// levels, so AO never selects them.
func sessionMode(permission ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(permission) {
	case ports.PermissionModeDefault, ports.PermissionModeAcceptEdits, ports.PermissionModeAuto:
		return modeAsk
	case ports.PermissionModeBypassPermissions:
		return modeYOLO
	default:
		return ""
	}
}

// sessionOptions selects the chosen model. AO's catalog names Autohand models
// as provider/model (for example "autohandai/fantail") while the ACP server
// lists the configured provider's model ids; the shared resolver matches the
// two. The model stays optional so a model the session does not offer keeps
// Autohand's default instead of failing the start.
func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	model := strings.TrimSpace(settings.Model)
	if model == "" {
		return nil
	}
	return []acpdriver.SessionOption{{ID: "model", Value: model, Optional: true}}
}

// sessionPreamble delivers AO's standing instructions ahead of the first
// prompt. Autohand's ACP server reads neither --sys-prompt nor
// --append-system-prompt nor session/new _meta for instructions, so the first
// turn's text is the channel it follows.
func sessionPreamble(cfg acpdriver.LaunchConfig) []acpsdk.ContentBlock {
	standing := strings.TrimSpace(cfg.SystemPrompt)
	if standing == "" {
		return nil
	}
	return []acpsdk.ContentBlock{acpdriver.PlainStandingInstructionsBlock(standing)}
}

func promptCommand(prompt []acpsdk.ContentBlock) string {
	if len(prompt) == 0 || prompt[0].Text == nil {
		return ""
	}
	fields := strings.Fields(prompt[0].Text.Text)
	if len(fields) == 0 {
		return ""
	}
	return strings.ToLower(fields[0])
}

func resetsConversation(prompt []acpsdk.ContentBlock) bool {
	return promptCommand(prompt) == "/new"
}

func validatePrompt(prompt []acpsdk.ContentBlock) error {
	switch promptCommand(prompt) {
	case "/yolo", "/automode", "/settings":
		return errors.Errorf("%w: change Autohand's approval mode in Orchestrator, not through Autohand's slash commands", ports.ErrChatCapabilityUnavailable)
	}
	return nil
}

func permissionPolicy() acpdriver.PermissionPolicy {
	return acpdriver.StandardPermissionPolicy(
		ports.PermissionModeAuto, ports.PermissionModeBypassPermissions)
}
