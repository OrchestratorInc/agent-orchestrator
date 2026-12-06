package copilot

import (
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/activitystate"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// DeriveActivityState maps Copilot's hook sub-commands onto activity. It is the
// standard mapping, plus:
//   - permission-pending (permissionRequest) changes no state; it only names
//     the tool a prompt may be about to ask for.
//   - notification reads its notification_type: permission_prompt is a shown
//     approval prompt (blocked) and elicitation_dialog a question for the user
//     (waiting_input). Other types say nothing about the turn.
//   - permission-request is only the preToolUse callback that AO installed
//     before this mapping, in a workspace not yet reinstalled: tool traffic.
func DeriveActivityState(event string, payload []byte) (domain.ActivityState, bool) {
	switch event {
	case "permission-pending":
		return "", false
	case "permission-request":
		return domain.ActivityActive, true
	case "notification":
		var p struct {
			Type string `json:"notification_type"`
		}
		_ = json.Unmarshal(payload, &p)
		switch p.Type {
		case "permission_prompt":
			return domain.ActivityBlocked, true
		case "elicitation_dialog":
			return domain.ActivityWaitingInput, true
		default:
			return "", false
		}
	}
	return activitystate.StandardDeriveActivityState(event, payload)
}

// HookToolIdentity reads the tool name and call id from a Copilot hook payload,
// which uses camelCase (toolName, toolCallId) where Claude Code's uses
// tool_name and tool_use_id. permissionRequest carries the name but no id.
func HookToolIdentity(payload []byte) (toolName, toolCallID string) {
	var p struct {
		ToolName   string `json:"toolName"`
		ToolCallID string `json:"toolCallId"`
	}
	_ = json.Unmarshal(payload, &p)
	return p.ToolName, p.ToolCallID
}
