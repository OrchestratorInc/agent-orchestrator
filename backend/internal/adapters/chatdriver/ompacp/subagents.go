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
// The rewrite marks a one-task call as the launch, turns each tool its child
// reports into a step under it, and the child's result into its report. A
// batch is one call for several children, each with its own steps and result,
// so each child gets a launch of its own instead (see batchChild), and the
// batch call stays an ordinary tool call.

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
	// batch is a call with tasks: its children are launches of their own,
	// by child id, filed in the order they first appear.
	batch    bool
	children map[string]*batchChild
	order    []string
	// background is set once the async state says the call runs on after it
	// returns; ended once the call itself has completed or failed.
	background bool
	ended      acpsdk.ToolCallStatus
}

// batchChild is one child of a batch, filed as a launch of its own named by
// the batch call and the child's id.
type batchChild struct {
	id      string
	settled bool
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
		input, ok := call.RawInput.(map[string]any)
		if !ok {
			break
		}
		if isBatchInput(input) {
			r.add(string(call.ToolCallId)).batch = true
		} else if isTaskInput(input) {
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
			if launch.batch && call.Status != nil {
				return append([]acpsdk.SessionUpdate{update}, r.endBatch(id, launch, *call.Status)...)
			}
			break
		}
		out := []acpsdk.SessionUpdate{update}
		if async, ok := details["async"].(map[string]any); ok {
			if state, _ := async["state"].(string); state == "running" {
				// A background run: its launch settles before its children do.
				launch.background = true
				if !launch.batch {
					call.Meta = withClaude(call.Meta, map[string]any{"toolName": launchTool, "background": true})
				}
			}
		}
		if launch.batch {
			// The children are in their own rows; the batch call keeps only
			// what the tool says to the model.
			text := contentText(call.RawOutput)
			call.RawOutput = nil
			if text != "" {
				call.RawOutput = text
			}
		}
		for _, entry := range list(details["progress"]) {
			parent, filed := r.parentOf(id, launch, entry)
			out = append(out, filed...)
			out = append(out, r.progressSteps(parent, launch, entry)...)
		}
		for _, entry := range list(details["results"]) {
			parent, filed := r.parentOf(id, launch, entry)
			out = append(out, filed...)
			out = append(out, r.result(parent, launch, entry)...)
		}
		if launch.batch && call.Status != nil {
			out = append(out, r.endBatch(id, launch, *call.Status)...)
		}
		return out
	}
	return []acpsdk.SessionUpdate{update}
}

func (r *subagentRewriter) add(id string) *ompLaunch {
	if launch := r.launches[id]; launch != nil {
		return launch
	}
	if len(r.order) >= maxLaunches {
		delete(r.launches, r.order[0])
		r.order = r.order[1:]
	}
	launch := &ompLaunch{steps: map[string]bool{}, reported: map[string]bool{}, children: map[string]*batchChild{}}
	r.launches[id] = launch
	r.order = append(r.order, id)
	return launch
}

// parentOf is the launch a progress or result entry files under: the call
// itself for one task, or the child's own launch in a batch, filed the first
// time the child appears. A child seen only after its batch call ended starts
// settled the way the call ended.
func (r *subagentRewriter) parentOf(callID string, launch *ompLaunch, entry map[string]any) (string, []acpsdk.SessionUpdate) {
	if !launch.batch {
		return callID, nil
	}
	child, _ := entry["id"].(string)
	if child == "" {
		return "", nil
	}
	childID := childLaunchID(callID, child)
	if launch.children[child] != nil {
		return childID, nil
	}
	state := &batchChild{id: child}
	launch.children[child] = state
	launch.order = append(launch.order, child)
	title := strings.TrimSpace(stringOf(entry["description"]))
	task := strings.TrimSpace(stringOf(entry["task"]))
	if title == "" {
		title, _, _ = strings.Cut(task, "\n")
	}
	if title == "" {
		title = child
	}
	input := map[string]any{"description": title}
	if agent := strings.TrimSpace(stringOf(entry["agent"])); agent != "" {
		input["subagent_type"] = agent
	}
	if task != "" {
		input["prompt"] = task
	}
	status := acpsdk.ToolCallStatusInProgress
	claude := map[string]any{"toolName": launchTool}
	if launch.ended != "" {
		state.settled = true
		status = launch.ended
		if launch.background {
			claude["background"] = true
		}
	}
	start := acpsdk.StartToolCall(acpsdk.ToolCallId(childID), title,
		acpsdk.WithStartKind(acpsdk.ToolKindOther), acpsdk.WithStartStatus(status), acpsdk.WithStartRawInput(input))
	start.ToolCall.Meta = map[string]any{"claudeCode": claude}
	return childID, []acpsdk.SessionUpdate{start}
}

// endBatch settles, once the batch call has completed or failed, each child
// launch that has not reported: the way the call ended, or, for a background
// run, completed as a background launch that waits for its report.
func (r *subagentRewriter) endBatch(callID string, launch *ompLaunch, status acpsdk.ToolCallStatus) []acpsdk.SessionUpdate {
	if launch.ended != "" || (status != acpsdk.ToolCallStatusCompleted && status != acpsdk.ToolCallStatusFailed) {
		return nil
	}
	launch.ended = status
	var out []acpsdk.SessionUpdate
	for _, child := range launch.order {
		state := launch.children[child]
		if state.settled {
			continue
		}
		state.settled = true
		settle := acpsdk.UpdateToolCall(acpsdk.ToolCallId(childLaunchID(callID, child)), acpsdk.WithUpdateStatus(status))
		if launch.background {
			settle.ToolCallUpdate.Meta = map[string]any{"claudeCode": map[string]any{"background": true}}
		}
		out = append(out, settle)
	}
	return out
}

// progressSteps are the tools one child has reported that are not filed yet,
// as steps under its launch. recentTools is a window: a call already filed is
// told by its child, tool, arguments, intent and end time.
func (r *subagentRewriter) progressSteps(launchID string, launch *ompLaunch, entry map[string]any) []acpsdk.SessionUpdate {
	child, _ := entry["id"].(string)
	if child == "" || launchID == "" {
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

// result is one child's report once it has ended, once. A batch child's
// launch completes with it, so the child reads as done while the rest of its
// batch still works.
func (r *subagentRewriter) result(launchID string, launch *ompLaunch, entry map[string]any) []acpsdk.SessionUpdate {
	child, _ := entry["id"].(string)
	if child == "" || launchID == "" || launch.reported[child] {
		return nil
	}
	launch.reported[child] = true
	var out []acpsdk.SessionUpdate
	if state := launch.children[child]; state != nil && !state.settled {
		state.settled = true
		out = append(out, acpsdk.UpdateToolCall(acpsdk.ToolCallId(launchID), acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
	}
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
	return append(out, handback)
}

// childLaunchID names a batch child's launch by its batch call and child id.
func childLaunchID(callID, child string) string {
	return "subagent:" + callID + ":" + child
}

// isTaskInput tells the task tool's one-task form by its work.
func isTaskInput(input map[string]any) bool {
	task, ok := input["task"].(string)
	return ok && strings.TrimSpace(task) != ""
}

// isBatchInput tells the task tool's batch form: a non-empty list of tasks.
func isBatchInput(input map[string]any) bool {
	tasks, ok := input["tasks"].([]any)
	return ok && len(tasks) > 0
}

func stringOf(value any) string {
	text, _ := value.(string)
	return text
}

// contentText is the text the task tool's result gives the model: its
// content blocks, {type: "text", text}.
func contentText(rawOutput any) string {
	output, _ := rawOutput.(map[string]any)
	var parts []string
	for _, block := range list(output["content"]) {
		if text := strings.TrimSpace(stringOf(block["text"])); text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n\n")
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
func withClaude(meta, fields map[string]any) map[string]any {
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
