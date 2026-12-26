package droidacp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// Droid subagents, filed the way the chat reads Claude's.
//
// `droid exec --output-format acp-daemon` (as of 0.244.0) launches a subagent
// with its Task tool: a tool call with rawInput {subagent_type, description,
// prompt, await?, run_in_background?, resume?} and no tool name. A Task runs
// in the background unless it awaits its child. A background launch completes
// as soon as the child starts, with rawOutput {text} starting "Task launched in
// background." and naming the child's session on a "task_id:" line; a
// foreground one completes with the child's report.
//
// Droid sends nothing more of a background child over ACP: it hands the
// child's result to the model in a message its ACP translator drops. It
// records each Task in state/task-invocations.json under its home, with the
// launch's tool call id, the child's session, how the child ended and what it
// reported, and that record ends the child's run here.

const (
	// taskLaunchTool is the name the renderer lists as a launch.
	taskLaunchTool       = "Task"
	backgroundLaunchText = "Task launched in background."
	childSessionLine     = "task_id:"
)

func announcedSubagents(configDir func(env map[string]string) (string, error)) *acpdriver.AnnouncedSubagents {
	return &acpdriver.AnnouncedSubagents{
		Launch:  subagentLaunch,
		Started: backgroundChild,
		Ended: func(env map[string]string, child, launch string) (string, string, bool) {
			dir, err := configDir(env)
			if err != nil {
				return "", "", false
			}
			return taskEnd(filepath.Join(dir, "state", "task-invocations.json"), child, launch)
		},
	}
}

// subagentLaunch tells the Task tool by its input, the only part of the call
// that names it.
func subagentLaunch(call acpdriver.AnnouncedCall) (acpdriver.AnnouncedLaunch, bool) {
	input, _ := call.RawInput.(map[string]any)
	prompt, hasPrompt := input["prompt"].(string)
	agentType, hasType := input["subagent_type"].(string)
	if !hasPrompt || !hasType {
		return acpdriver.AnnouncedLaunch{}, false
	}
	title, _ := input["description"].(string)
	return acpdriver.AnnouncedLaunch{
		ToolName: taskLaunchTool, Title: strings.TrimSpace(title), Prompt: prompt,
		AgentType: strings.TrimSpace(agentType), Foreground: !runsInBackground(call, input),
	}, true
}

// runsInBackground reads a launch's result once it has one, else what its
// input asks for, as Droid decides.
func runsInBackground(call acpdriver.AnnouncedCall, input map[string]any) bool {
	if text, ok := launchResult(call); ok {
		return strings.HasPrefix(text, backgroundLaunchText)
	}
	if background, ok := input["run_in_background"].(bool); ok {
		return background
	}
	if await, ok := input["await"].(bool); ok {
		return !await
	}
	return true
}

func launchResult(call acpdriver.AnnouncedCall) (string, bool) {
	output, _ := call.RawOutput.(map[string]any)
	text, ok := output["text"].(string)
	return text, ok
}

// backgroundChild names the session a background launch's result says it
// started.
func backgroundChild(call acpdriver.AnnouncedCall) (string, bool) {
	text, ok := launchResult(call)
	if !ok || !strings.HasPrefix(text, backgroundLaunchText) {
		return "", false
	}
	for line := range strings.Lines(text) {
		if child, found := strings.CutPrefix(line, childSessionLine); found {
			child = strings.TrimSpace(child)
			return child, child != ""
		}
	}
	return "", false
}

// taskInvocation is the part of Droid's record of a Task that says how its
// child ended.
type taskInvocation struct {
	ParentToolUseID  string `json:"parentToolUseId"`
	ChildSessionID   string `json:"childSessionId"`
	Status           string `json:"status"`
	CompletionReason string `json:"completionReason"`
	FinalOutput      string `json:"finalOutput"`
}

// taskEnd reads Droid's record of the child a launch started: how it ended,
// completed, cancelled or failed, and the child's report, or no status while
// the record says it still runs. ok is false with no record read.
func taskEnd(store, child, launch string) (string, string, bool) {
	data, err := os.ReadFile(store)
	if err != nil {
		return "", "", false
	}
	var records struct {
		Invocations []taskInvocation `json:"invocations"`
	}
	if json.Unmarshal(data, &records) != nil {
		return "", "", false
	}
	for i := len(records.Invocations) - 1; i >= 0; i-- {
		task := records.Invocations[i]
		if task.ParentToolUseID != launch || task.ChildSessionID != child {
			continue
		}
		status, ended := taskEndStatus(task)
		if !ended {
			return "", "", true
		}
		return status, task.FinalOutput, true
	}
	return "", "", false
}

// taskEndStatus maps a record onto how its run ended, by its reason when Droid
// gave one, as Droid itself reports the task.
func taskEndStatus(task taskInvocation) (string, bool) {
	switch task.Status {
	case "completed", "cancelled", "failed":
	default:
		return "", false
	}
	switch task.CompletionReason {
	case "":
		return task.Status, true
	case "completed", "spec_handoff":
		return "completed", true
	case "cancelled", "process_exit":
		return "cancelled", true
	}
	return "failed", true
}
