package grokacp

import (
	"strings"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// Grok subagents, filed the way the chat reads Claude's.
//
// `grok agent stdio` (as of 1.0.92) launches a subagent with its
// spawn_subagent tool: a tool call titled "spawn_subagent", retitled with its
// description by the next update, with _meta["x.ai/tool"].name
// "spawn_subagent" and rawInput {prompt, description, run_in_background,
// subagent_type?, resume_from?}. A background launch, Grok's default,
// completes at once with the subagent's id in its result; a foreground one
// completes when its child does, with rawOutput {type: "SubagentCompleted",
// output, subagent_id}.
//
// Grok always announces each child on its _x.ai/session_notification, with no
// opt-in: subagent_spawned {subagent_id, attempt_id, child_session_id,
// description, subagent_type}, then subagent_finished {child_session_id,
// attempt_id, status, output}. The child's own work streams as session/update
// frames under its session id (acp/announced_subagents.go). A background child
// works on after the parent's turn has ended; Grok then runs a turn of its own
// on the parent to read the result, which the chat shows as a provider cycle.

const (
	spawnSubagentTool = "spawn_subagent"
	grokToolMetaKey   = "x.ai/tool"
	// taskLaunchTool is the name the renderer lists as a launch.
	taskLaunchTool = "Task"
)

// grokSubagentNotifications carry Grok's subagent updates: its live
// notification, and the name its session store gives the same updates.
var grokSubagentNotifications = []string{"_x.ai/session_notification", "_x.ai/session/update"}

func announcedSubagents() *acpdriver.AnnouncedSubagents {
	return &acpdriver.AnnouncedSubagents{Launch: subagentLaunch, Notifications: grokSubagentNotifications}
}

func subagentLaunch(call acpdriver.AnnouncedCall) (acpdriver.AnnouncedLaunch, bool) {
	if !isSpawnSubagent(call) {
		return acpdriver.AnnouncedLaunch{}, false
	}
	input, _ := call.RawInput.(map[string]any)
	prompt, _ := input["prompt"].(string)
	title, _ := input["description"].(string)
	if strings.TrimSpace(title) == "" && call.Title != spawnSubagentTool {
		title = call.Title
	}
	agentType, _ := input["subagent_type"].(string)
	// Grok runs a subagent in the background unless the call says otherwise.
	background := true
	if value, ok := input["run_in_background"].(bool); ok {
		background = value
	} else if value, ok := call.Meta["subagentBackground"].(bool); ok {
		background = value
	}
	return acpdriver.AnnouncedLaunch{
		ToolName: taskLaunchTool, Title: strings.TrimSpace(title), Prompt: prompt,
		AgentType: shownAgentType(agentType), Foreground: !background,
	}, true
}

// isSpawnSubagent tells Grok's launch by the tool name it reports, which its
// title keeps only until the first update.
func isSpawnSubagent(call acpdriver.AnnouncedCall) bool {
	if tool, ok := call.Meta[grokToolMetaKey].(map[string]any); ok {
		name, _ := tool["name"].(string)
		return name == spawnSubagentTool
	}
	return call.Title == spawnSubagentTool
}

// shownAgentType hides Grok's general-purpose default, as the chat hides
// Claude's: only a specialized agent's type says something.
func shownAgentType(agentType string) string {
	agentType = strings.TrimSpace(agentType)
	normalized := strings.NewReplacer("-", "", "_", "", " ", "").Replace(strings.ToLower(agentType))
	if normalized == "generalpurpose" || normalized == "default" {
		return ""
	}
	return agentType
}
