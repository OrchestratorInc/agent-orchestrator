package copilot

import (
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/activitystate"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// DeriveActivityState maps Copilot's hook sub-commands onto activity. It is the
// standard mapping except that permission-request (Copilot's permissionRequest
// event) is blocked: Copilot also installs pre/post-tool-use, so lifecycle can
// clear the block on the blocked tool's postToolUse.
func DeriveActivityState(event string, payload []byte) (domain.ActivityState, bool) {
	if event == "permission-request" {
		return domain.ActivityBlocked, true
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
