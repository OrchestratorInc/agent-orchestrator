package acp

import (
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// PermissionOption returns the id of the first choice the provider offered with
// this kind. Bindings resolve AO's permission modes against the exact options in
// the request rather than guessing an id, because the vocabulary is the
// provider's.
func PermissionOption(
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

// StandardPermissionPolicy builds the policy shared by every binding whose
// provider offers ACP's ordinary allow-once/allow-always choices: accept-edits
// allows a file-changing tool once, and each mode in blanketAllow allows any
// tool once. Never automatically persist a provider grant: AO cannot revoke it
// when the user later selects a stricter permission mode. If no allow-once
// choice is offered, keep the ordinary approval flow by parking for a human.
//
// Bindings differ only in which modes they can blanket-allow over ACP: a
// provider with a launch-time auto-approve flag passes fewer, because that flag
// already settled those modes before the session opened.
func StandardPermissionPolicy(blanketAllow ...ports.PermissionMode) PermissionPolicy {
	allowAny := make(map[ports.PermissionMode]bool, len(blanketAllow))
	for _, mode := range blanketAllow {
		allowAny[ports.NormalizePermissionMode(mode)] = true
	}
	return func(
		mode ports.PermissionMode,
		params acpsdk.RequestPermissionRequest,
	) (acpsdk.PermissionOptionId, bool) {
		switch mode = ports.NormalizePermissionMode(mode); {
		case mode == ports.PermissionModeAcceptEdits:
			if !changesFiles(params.ToolCall.Kind) {
				return "", false
			}
			return PermissionOption(params.Options, acpsdk.PermissionOptionKindAllowOnce)
		case allowAny[mode]:
			return PermissionOption(params.Options, acpsdk.PermissionOptionKindAllowOnce)
		default:
			return "", false
		}
	}
}

// changesFiles reports whether a tool call writes to the workspace. An absent
// kind is not assumed to be an edit.
func changesFiles(kind *acpsdk.ToolKind) bool {
	if kind == nil {
		return false
	}
	switch *kind {
	case acpsdk.ToolKindEdit, acpsdk.ToolKindDelete, acpsdk.ToolKindMove:
		return true
	default:
		return false
	}
}

// ApprovalFixedAtLaunch builds the turn-settings validator for a binding whose
// effective approval mode is decided by the launch argv or environment. A live
// change cannot take effect, so it is rejected with ErrACPSetterUnsupported and
// the user is told to restart Chat, rather than silently ignored.
//
// subject names the provider surface in the error, for example
// "Cline ACP auto-approval". launchValue optionally maps an AO mode onto the
// value the launch actually consumed, so a switch between two AO modes that
// produced the same launch is accepted instead of demanding a pointless
// restart; pass nil when every mode launches differently.
func ApprovalFixedAtLaunch(
	subject string,
	launchValue func(ports.PermissionMode) string,
) TurnSettingsValidator {
	if launchValue == nil {
		launchValue = func(mode ports.PermissionMode) string {
			return string(ports.NormalizePermissionMode(mode))
		}
	}
	return func(initial ports.PermissionMode, settings ports.ChatTurnSettings) error {
		if settings.Approval == "" {
			return nil
		}
		launched := ports.NormalizePermissionMode(initial)
		requested := ports.NormalizePermissionMode(settings.Approval)
		if launchValue(launched) == launchValue(requested) {
			return nil
		}
		return errors.Errorf(
			"%w: %s is fixed at process launch (%s); restart Chat to run it in %s",
			ErrACPSetterUnsupported, subject, launched, requested)
	}
}

// ModelOption is the session selector for AO's durable model choice, which most
// bindings advertise under the config id "model". A binding with further
// selectors appends to it.
func ModelOption(settings ports.ChatTurnSettings) []SessionOption {
	model := strings.TrimSpace(settings.Model)
	if model == "" {
		return nil
	}
	return []SessionOption{{ID: "model", Value: model}}
}
