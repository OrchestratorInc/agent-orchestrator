package agyacp

import (
	"regexp"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/commanddetail"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// readOnlyReviewCommandPrefix matches single, unchained read-only git/gh
// inspection commands a headless PR reviewer runs to inspect the diff and PR
// metadata. Commands with shell chaining, redirection, subshells, or diff
// output flags (--output/-o) are rejected by reviewerReadOnlyCommandAllowed.
var readOnlyReviewCommandPrefix = regexp.MustCompile(
	`^(?:gh\s+pr\s+(?:view|diff|checks)|git\s+(?:status|diff|log|show|rev-parse|merge-base))(?:\s|$)`,
)

var shellMetaPattern = regexp.MustCompile(`[;&|` + "`" + `<>\r\n]|\$\(`)
var diffOutputFlagPattern = regexp.MustCompile(`(?:^|\s)(?:--output(?:=|\s|$)|-o(?:\s|$))`)

// agyReadOnlySession runs a review-owned Antigravity Chat in default mode so
// every gated tool call reaches AO, and AO answers every request without
// parking for a human: read-only inspection and the exact review submission
// commands for this worker are allowed once; file edits and mutating commands
// are rejected.
func agyReadOnlySession(cfg acpdriver.LaunchConfig) acpdriver.ReadOnlySession {
	return acpdriver.ReadOnlySession{
		Mode:             modeDefault,
		PermissionPolicy: reviewerPermissionPolicy(strings.TrimSpace(cfg.Env["AO_REVIEW_WORKER_SESSION_ID"])),
	}
}

func reviewerPermissionPolicy(workerSessionID string) acpdriver.PermissionPolicy {
	return func(_ ports.PermissionMode, params acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
		if reviewerToolAllowed(params.ToolCall, workerSessionID) {
			if id, ok := permissionOption(params.Options, acpsdk.PermissionOptionKindAllowOnce); ok {
				return id, true
			}
		}
		for _, kind := range []acpsdk.PermissionOptionKind{
			acpsdk.PermissionOptionKindRejectOnce,
			acpsdk.PermissionOptionKindRejectAlways,
		} {
			if id, ok := permissionOption(params.Options, kind); ok {
				return id, true
			}
		}
		// Nothing to select: cancel rather than park a headless reviewer for a human.
		return acpdriver.CancelPermission, true
	}
}

func reviewerToolAllowed(call acpsdk.ToolCallUpdate, workerSessionID string) bool {
	if call.Kind == nil {
		return false
	}
	switch *call.Kind {
	case acpsdk.ToolKindRead, acpsdk.ToolKindSearch, acpsdk.ToolKindFetch, acpsdk.ToolKindThink:
		return true
	case acpsdk.ToolKindExecute:
		cmd := extractExecuteCommand(call.RawInput)
		if cmd == "" {
			return false
		}
		return claudecode.ReviewerSubmitCommandAllowed(cmd, workerSessionID) ||
			reviewerReadOnlyCommandAllowed(cmd)
	default:
		return false
	}
}

func extractExecuteCommand(raw any) string {
	input, ok := raw.(map[string]any)
	if !ok {
		return ""
	}
	// Antigravity's run_command names its command line CommandLine; other ACP
	// adapters use command or cmd.
	for _, key := range []string{"CommandLine", "command", "cmd"} {
		if v, ok := input[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(commanddetail.UnwrapShell(strings.TrimSpace(v)))
		}
	}
	return ""
}

func reviewerReadOnlyCommandAllowed(command string) bool {
	command = strings.TrimSpace(command)
	if command == "" || shellMetaPattern.MatchString(command) || diffOutputFlagPattern.MatchString(command) {
		return false
	}
	return readOnlyReviewCommandPrefix.MatchString(command)
}

func permissionOption(options []acpsdk.PermissionOption, kind acpsdk.PermissionOptionKind) (acpsdk.PermissionOptionId, bool) {
	for _, opt := range options {
		if opt.Kind == kind {
			return opt.OptionId, true
		}
	}
	return "", false
}
