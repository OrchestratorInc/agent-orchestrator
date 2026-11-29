package commandcodeacp

import (
	"regexp"
	"strconv"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// Command Code subagents, filed the way the chat reads Claude's.
//
// `cmd acp` (as of 1.93.5) launches a subagent with its task tool (or its
// alias agent): a tool call with rawInput {description, subagent_type?,
// prompt, model?, run_in_background?}. It forwards little of the child:
//
//   - each tool the child queues is a subagent_progress event, sent as a
//     tool_call_update on the launch with no status and the text
//     "<tool>(<input>)" as its whole content;
//   - a foreground launch completes with the child's final text, then a
//     <usage> block;
//   - a background launch completes at once ("Background agent launched."),
//     and nothing over ACP says when the child ends.
//
// The rewrite marks the launch, turns each progress line into a step under
// it, and turns a foreground launch's result into the child's report.

const (
	// launchTool is the name the renderer lists as a launch.
	launchTool   = "Task"
	handbackTool = "SubagentHandback"
	maxLaunches  = 256
)

var (
	progressLine = regexp.MustCompile(`^([A-Za-z_][A-Za-z0-9_.-]*)\((.*)\)$`)
	usageBlock   = regexp.MustCompile(`(?s)\s*<usage>.*?</usage>\s*$`)
)

type commandLaunch struct {
	background bool
	steps      int
	reported   bool
}

// subagentRewriter is one conversation's rewrite. It is called in wire order
// from one goroutine.
type subagentRewriter struct {
	launches map[string]*commandLaunch
	order    []string
}

func newSubagentRewriter() acpdriver.UpdateRewriter {
	r := &subagentRewriter{launches: map[string]*commandLaunch{}}
	return r.rewrite
}

func (r *subagentRewriter) rewrite(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
	switch {
	case update.ToolCall != nil:
		call := update.ToolCall
		input, ok := call.RawInput.(map[string]any)
		if !ok || !isTaskInput(input) {
			break
		}
		background, _ := input["run_in_background"].(bool)
		r.add(string(call.ToolCallId), background)
		fields := map[string]any{"toolName": launchTool}
		if background {
			fields["background"] = true
		}
		call.Meta = withClaude(call.Meta, fields)
	case update.ToolCallUpdate != nil:
		call := update.ToolCallUpdate
		id := string(call.ToolCallId)
		launch := r.launches[id]
		if launch == nil {
			break
		}
		if call.Status == nil {
			if step, ok := r.progressStep(id, launch, call.Content); ok {
				// The launch keeps its own content; the progress is a step.
				return []acpsdk.SessionUpdate{step}
			}
			break
		}
		if *call.Status == acpsdk.ToolCallStatusCompleted && !launch.background && !launch.reported {
			launch.reported = true
			if report := childReport(call.Content); report != "" {
				return []acpsdk.SessionUpdate{update, handback(id, report)}
			}
		}
	}
	return []acpsdk.SessionUpdate{update}
}

func (r *subagentRewriter) add(id string, background bool) {
	if r.launches[id] != nil {
		return
	}
	if len(r.order) >= maxLaunches {
		delete(r.launches, r.order[0])
		r.order = r.order[1:]
	}
	r.launches[id] = &commandLaunch{background: background}
	r.order = append(r.order, id)
}

// progressStep is a child's queued tool as a step under its launch.
func (r *subagentRewriter) progressStep(id string, launch *commandLaunch, content []acpsdk.ToolCallContent) (acpsdk.SessionUpdate, bool) {
	if len(content) != 1 || content[0].Content == nil || content[0].Content.Content.Text == nil {
		return acpsdk.SessionUpdate{}, false
	}
	text := strings.TrimSpace(content[0].Content.Content.Text.Text)
	match := progressLine.FindStringSubmatch(text)
	if match == nil {
		return acpsdk.SessionUpdate{}, false
	}
	launch.steps++
	title := match[1]
	if detail := strings.TrimSpace(match[2]); detail != "" {
		title += ": " + detail
	}
	step := acpsdk.StartToolCall(acpsdk.ToolCallId("subagent-progress:"+id+":"+strconv.Itoa(launch.steps)), title,
		acpsdk.WithStartKind(toolKind(match[1])), acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
	step.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": id, "toolName": match[1]}}
	return step, true
}

// childReport is the child's final text from a foreground launch's result,
// without its usage block.
func childReport(content []acpsdk.ToolCallContent) string {
	var b strings.Builder
	for _, block := range content {
		if block.Content != nil && block.Content.Content.Text != nil {
			b.WriteString(block.Content.Content.Text.Text)
		}
	}
	report := strings.TrimSpace(usageBlock.ReplaceAllString(b.String(), ""))
	if report == "(Sub-agent completed but returned no output.)" {
		return ""
	}
	return report
}

func handback(launch, report string) acpsdk.SessionUpdate {
	update := acpsdk.StartToolCall(acpsdk.ToolCallId("subagent-handback:"+launch), handbackTool,
		acpsdk.WithStartKind(acpsdk.ToolKindOther), acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithStartRawInput(map[string]any{"message": report}))
	update.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": launch, "toolName": handbackTool}}
	return update
}

// isTaskInput tells the task tool by the fields it takes together.
func isTaskInput(input map[string]any) bool {
	_, prompt := input["prompt"].(string)
	_, description := input["description"].(string)
	_, agentType := input["subagent_type"]
	_, background := input["run_in_background"]
	return prompt && description && (agentType || background)
}

// toolKind matches the kind cmd acp gives the same tool (its toolKindFor).
func toolKind(name string) acpsdk.ToolKind {
	switch name {
	case "read_file", "read_multiple_files", "read_directory", "get_diagnostics":
		return acpsdk.ToolKindRead
	case "write_file", "edit_file":
		return acpsdk.ToolKindEdit
	case "grep", "glob", "web_search":
		return acpsdk.ToolKindSearch
	case "web_fetch":
		return acpsdk.ToolKindFetch
	case "shell_command", "monitor_command", "monitor_events", "kill_shell", "shell_tasks", "bash_output", "run_command":
		return acpsdk.ToolKindExecute
	case "todo_write", "plan_review", "ask_user_question":
		return acpsdk.ToolKindThink
	}
	return acpsdk.ToolKindOther
}

// withClaude merges fields into meta's claudeCode object, the annotations the
// chat reads for nesting and launches.
func withClaude(meta map[string]any, fields map[string]any) map[string]any {
	out := make(map[string]any, len(meta)+1)
	for key, value := range meta {
		out[key] = value
	}
	claude := map[string]any{}
	if existing, ok := out["claudeCode"].(map[string]any); ok {
		for key, value := range existing {
			claude[key] = value
		}
	}
	for key, value := range fields {
		claude[key] = value
	}
	out["claudeCode"] = claude
	return out
}
