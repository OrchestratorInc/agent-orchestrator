package ompacp

import (
	"strconv"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// OMP subagents, filed the way the chat reads Claude's.
//
// `omp acp` (as of @oh-my-pi/pi-coding-agent 19.3.0) launches subagents with
// its task tool: rawInput {agent?, name?, task, ...} for one child, or
// {context, tasks: [{agent?, name?, task, ...}]} for a batch. It forwards
// none of a child's own events. What it sends is the task tool's progress:
// every tool_call_update on the launch carries the tool's partial result as
// rawOutput, {content, details}, where details is the task tool's own state:
//
//   - progress: one entry per child, {id, agent, status, task, description,
//     recentTools: [{tool, args, isError}]}, while they run;
//   - results: one per child once it ends, {id, agent, task, description,
//     exitCode, output, error?, aborted?};
//   - async: {state, jobId} for a run in the background.
//
// The rewrite marks the launch, turns each tool a child reports into a step
// under it, and each child's result into its report.

const (
	// launchTool is the name the renderer lists as a launch.
	launchTool   = "Task"
	handbackTool = "SubagentHandback"
	maxLaunches  = 256
)

type ompLaunch struct {
	// steps are the child tools already filed, by child and call.
	steps    map[string]bool
	reported map[string]bool
	count    int
}

// subagentRewriter is one conversation's rewrite. It is called in wire order
// from one goroutine.
type subagentRewriter struct {
	launches map[string]*ompLaunch
	order    []string
}

func newSubagentRewriter() acpdriver.UpdateRewriter {
	r := &subagentRewriter{launches: map[string]*ompLaunch{}}
	return r.rewrite
}

func (r *subagentRewriter) rewrite(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
	switch {
	case update.ToolCall != nil:
		call := update.ToolCall
		if input, ok := call.RawInput.(map[string]any); ok && isTaskInput(input) {
			r.add(string(call.ToolCallId))
			call.Meta = withClaude(call.Meta, map[string]any{"toolName": launchTool})
		}
	case update.ToolCallUpdate != nil:
		call := update.ToolCallUpdate
		id := string(call.ToolCallId)
		launch := r.launches[id]
		if launch == nil {
			break
		}
		details := taskDetails(call.RawOutput)
		if details == nil {
			break
		}
		out := []acpsdk.SessionUpdate{update}
		if async, ok := details["async"].(map[string]any); ok {
			if state, _ := async["state"].(string); state == "running" {
				// A background run: its launch settles before its children do.
				call.Meta = withClaude(call.Meta, map[string]any{"toolName": launchTool, "background": true})
			}
		}
		for _, entry := range list(details["progress"]) {
			out = append(out, r.progressSteps(id, launch, entry)...)
		}
		for _, entry := range list(details["results"]) {
			if report, ok := r.result(id, launch, entry); ok {
				out = append(out, report)
			}
		}
		return out
	}
	return []acpsdk.SessionUpdate{update}
}

func (r *subagentRewriter) add(id string) {
	if r.launches[id] != nil {
		return
	}
	if len(r.order) >= maxLaunches {
		delete(r.launches, r.order[0])
		r.order = r.order[1:]
	}
	r.launches[id] = &ompLaunch{steps: map[string]bool{}, reported: map[string]bool{}}
	r.order = append(r.order, id)
}

// progressSteps are the tools one child has reported that are not filed yet,
// as steps under the launch. recentTools is a window: a call already filed is
// told by its child, tool, arguments, intent and end time.
func (r *subagentRewriter) progressSteps(launchID string, launch *ompLaunch, entry map[string]any) []acpsdk.SessionUpdate {
	child, _ := entry["id"].(string)
	if child == "" {
		return nil
	}
	var out []acpsdk.SessionUpdate
	for _, recent := range list(entry["recentTools"]) {
		tool, _ := recent["tool"].(string)
		if tool == "" {
			continue
		}
		args, _ := recent["args"].(string)
		intent, _ := recent["intent"].(string)
		key := child + "\x00" + tool + "\x00" + args + "\x00" + intent
		if end, ok := recent["endMs"].(float64); ok {
			key += "\x00" + strconv.FormatFloat(end, 'f', -1, 64)
		}
		if launch.steps[key] {
			continue
		}
		launch.steps[key] = true
		launch.count++
		title := tool
		switch {
		case strings.TrimSpace(intent) != "":
			title = strings.TrimSpace(intent)
		case strings.TrimSpace(args) != "":
			title = tool + ": " + strings.TrimSpace(args)
		}
		status := acpsdk.ToolCallStatusCompleted
		if failed, _ := recent["isError"].(bool); failed {
			status = acpsdk.ToolCallStatusFailed
		}
		step := acpsdk.StartToolCall(acpsdk.ToolCallId("subagent-step:"+launchID+":"+strconv.Itoa(launch.count)), title,
			acpsdk.WithStartKind(toolKind(tool)), acpsdk.WithStartStatus(status))
		step.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": launchID, "toolName": tool}}
		out = append(out, step)
	}
	return out
}

// result is one child's report once it has ended, once.
func (r *subagentRewriter) result(launchID string, launch *ompLaunch, entry map[string]any) (acpsdk.SessionUpdate, bool) {
	child, _ := entry["id"].(string)
	if child == "" || launch.reported[child] {
		return acpsdk.SessionUpdate{}, false
	}
	launch.reported[child] = true
	report, _ := entry["output"].(string)
	report = strings.TrimSpace(report)
	status := acpsdk.ToolCallStatusCompleted
	exitCode, _ := entry["exitCode"].(float64)
	aborted, _ := entry["aborted"].(bool)
	if exitCode != 0 || aborted {
		status = acpsdk.ToolCallStatusFailed
		if message, _ := entry["error"].(string); strings.TrimSpace(message) != "" {
			report = strings.TrimSpace(message)
		}
		if report == "" {
			report = "The subagent failed."
			if aborted {
				report = "The subagent was stopped."
			}
		}
	}
	input := map[string]any{}
	if report != "" {
		input["message"] = report
	}
	handback := acpsdk.StartToolCall(acpsdk.ToolCallId("subagent-handback:"+launchID+":"+child), handbackTool,
		acpsdk.WithStartKind(acpsdk.ToolKindOther), acpsdk.WithStartStatus(status), acpsdk.WithStartRawInput(input))
	handback.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": launchID, "toolName": handbackTool}}
	return handback, true
}

// isTaskInput tells the task tool by its work: one task, or a batch of them.
func isTaskInput(input map[string]any) bool {
	if task, ok := input["task"].(string); ok && strings.TrimSpace(task) != "" {
		return true
	}
	tasks, ok := input["tasks"].([]any)
	return ok && len(tasks) > 0
}

func taskDetails(rawOutput any) map[string]any {
	output, _ := rawOutput.(map[string]any)
	details, _ := output["details"].(map[string]any)
	return details
}

func list(value any) []map[string]any {
	items, _ := value.([]any)
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if entry, ok := item.(map[string]any); ok {
			out = append(out, entry)
		}
	}
	return out
}

// toolKind is a child tool's kind, by the names OMP gives its tools.
func toolKind(name string) acpsdk.ToolKind {
	switch name {
	case "read", "ls", "find", "grep", "glob":
		return acpsdk.ToolKindRead
	case "edit", "write":
		return acpsdk.ToolKindEdit
	case "bash", "eval":
		return acpsdk.ToolKindExecute
	case "fetch", "web_search":
		return acpsdk.ToolKindFetch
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
