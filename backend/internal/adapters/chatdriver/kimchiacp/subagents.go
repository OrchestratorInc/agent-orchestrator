package kimchiacp

import (
	"strings"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// Kimchi subagents, filed the way the chat reads Claude's.
//
// `kimchi --mode acp` launches a subagent with its Agent tool: a tool call
// titled with the task's description and rawInput {prompt, description,
// subagent_type, run_in_background?, model?, ...}. Over ACP an agent runs in
// the foreground unless the call sets run_in_background, and a foreground
// launch completes with the child's result. Kimchi announces each child with
// ACP's subagent_update session updates and streams the child's work under its
// own session (acp/session_subagents.go).

// taskLaunchTool is the name the renderer lists as a launch.
const taskLaunchTool = "Task"

func announcedSubagents() *acpdriver.AnnouncedSubagents {
	return &acpdriver.AnnouncedSubagents{Launch: subagentLaunch, SessionUpdates: true}
}

// subagentLaunch tells the Agent tool by its input, the only part of the call
// that names it: Kimchi's tool calls carry no tool name.
func subagentLaunch(call acpdriver.AnnouncedCall) (acpdriver.AnnouncedLaunch, bool) {
	input, _ := call.RawInput.(map[string]any)
	prompt, hasPrompt := input["prompt"].(string)
	agentType, hasType := input["subagent_type"].(string)
	if !hasPrompt || !hasType {
		return acpdriver.AnnouncedLaunch{}, false
	}
	title, _ := input["description"].(string)
	background, _ := input["run_in_background"].(bool)
	// The chat hides Kimchi's general-purpose default, as it hides Claude's.
	if agentType = strings.TrimSpace(agentType); agentType == "general-purpose" {
		agentType = ""
	}
	return acpdriver.AnnouncedLaunch{
		ToolName: taskLaunchTool, Title: strings.TrimSpace(title), Prompt: prompt,
		AgentType: agentType, Foreground: !background,
	}, true
}
