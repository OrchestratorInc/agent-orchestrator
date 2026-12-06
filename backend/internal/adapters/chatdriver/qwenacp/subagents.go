package qwenacp

import (
	acpsdk "github.com/coder/acp-go-sdk"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

// Qwen subagents, filed the way the chat reads Claude's.
//
// `qwen --acp` (as of 0.29.0) launches a subagent with its agent tool, often
// through its deferred-tool wrapper: a tool call that starts as tool_call and
// is updated with _meta.toolName "agent" and rawInput {description, prompt,
// subagent_type, run_in_background?}.
//
//   - A foreground agent (run_in_background: false) streams the child's tool
//     calls and messages on the parent's session, each with
//     _meta.parentToolCallId naming the launch, and completes with the
//     child's report.
//   - A background agent, the default, completes at once ("Background agent
//     launched successfully"). Qwen forwards none of the child's steps; it
//     announces the end as a message whose _meta.backgroundTask names the
//     launch (toolUseId) and how it ended (status).
//
// The rewrite moves Qwen's link into the annotations the chat reads
// (_meta.claudeCode.parentToolUseId), marks the launch, and turns a
// background child's end into its report. A background child's run, from its
// launch completing to its end, is a SubagentRun of its own, so the child
// reads as working while Qwen sends nothing of it.

const (
	agentTool = "agent"
	// launchTool is the name the renderer lists as a launch.
	launchTool   = "Task"
	handbackTool = "SubagentHandback"
	// runTool marks a background child's run under its launch; the ACP driver
	// files it with no turn (fileSubagentRun).
	runTool = "SubagentRun"
)

// subagentRewriter is one conversation's rewrite. It is called in wire order
// from one goroutine.
type subagentRewriter struct {
	// reported names the background tasks already reported.
	reported map[string]bool
	// launching is each background launch not yet completed, by call id, with
	// its description; running names the launches whose child's run is open.
	launching map[string]string
	running   map[string]bool
}

func newSubagentRewriter() acpdriver.UpdateRewriter {
	r := &subagentRewriter{reported: map[string]bool{}, launching: map[string]string{}, running: map[string]bool{}}
	return r.rewrite
}

func (r *subagentRewriter) rewrite(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
	switch {
	case update.ToolCall != nil:
		call := update.ToolCall
		call.Meta = r.tag(string(call.ToolCallId), call.Meta, call.RawInput)
		if run, ok := r.runStart(string(call.ToolCallId), call.Status); ok {
			return []acpsdk.SessionUpdate{update, run}
		}
	case update.ToolCallUpdate != nil:
		call := update.ToolCallUpdate
		call.Meta = r.tag(string(call.ToolCallId), call.Meta, call.RawInput)
		if call.Status != nil {
			if run, ok := r.runStart(string(call.ToolCallId), *call.Status); ok {
				return []acpsdk.SessionUpdate{update, run}
			}
		}
	case update.AgentMessageChunk != nil:
		chunk := update.AgentMessageChunk
		if parent, _ := chunk.Meta["parentToolCallId"].(string); parent != "" {
			chunk.Meta = withClaude(chunk.Meta, map[string]any{"parentToolUseId": parent})
		}
		if end, ok := r.backgroundEnd(chunk.Meta); ok {
			return append([]acpsdk.SessionUpdate{update}, end...)
		}
	case update.AgentThoughtChunk != nil:
		if parent, _ := update.AgentThoughtChunk.Meta["parentToolCallId"].(string); parent != "" {
			update.AgentThoughtChunk.Meta = withClaude(update.AgentThoughtChunk.Meta, map[string]any{"parentToolUseId": parent})
		}
	}
	return []acpsdk.SessionUpdate{update}
}

// tag files a child's tool call under its launch, and marks a launch,
// remembering a background one until it completes.
func (r *subagentRewriter) tag(id string, meta map[string]any, rawInput any) map[string]any {
	if parent, _ := meta["parentToolCallId"].(string); parent != "" {
		meta = withClaude(meta, map[string]any{"parentToolUseId": parent})
	}
	if name, _ := meta["toolName"].(string); name == agentTool {
		fields := map[string]any{"toolName": launchTool}
		if input, ok := rawInput.(map[string]any); ok {
			if _, ok := input["prompt"]; ok {
				// Qwen runs an agent in the background unless the call says not to.
				background, explicit := input["run_in_background"].(bool)
				fields["background"] = !explicit || background
				if (!explicit || background) && !r.running[id] {
					description, _ := input["description"].(string)
					r.launching[id] = description
				}
			}
		}
		meta = withClaude(meta, fields)
	}
	return meta
}

// runStart opens a background child's run once its launch completes: the
// parent's turn can end at once, and Qwen sends nothing more of the child until
// it ends.
func (r *subagentRewriter) runStart(id string, status acpsdk.ToolCallStatus) (acpsdk.SessionUpdate, bool) {
	description, launching := r.launching[id]
	if !launching {
		return acpsdk.SessionUpdate{}, false
	}
	switch status {
	case acpsdk.ToolCallStatusCompleted:
	case acpsdk.ToolCallStatusFailed:
		// No child started.
		delete(r.launching, id)
		return acpsdk.SessionUpdate{}, false
	default:
		return acpsdk.SessionUpdate{}, false
	}
	delete(r.launching, id)
	r.running[id] = true
	return runUpdate(id, description, acpsdk.ToolCallStatusInProgress), true
}

// runUpdate opens or ends the run of launch's child.
func runUpdate(launch, description string, status acpsdk.ToolCallStatus) acpsdk.SessionUpdate {
	run := acpsdk.StartToolCall(acpsdk.ToolCallId("subagent-run:"+launch), description,
		acpsdk.WithStartKind(acpsdk.ToolKindOther), acpsdk.WithStartStatus(status))
	run.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": launch, "toolName": runTool}}
	return run
}

// backgroundEnd ends the run of a background agent Qwen says has ended, and
// is its report, once per task.
func (r *subagentRewriter) backgroundEnd(meta map[string]any) ([]acpsdk.SessionUpdate, bool) {
	task, _ := meta["backgroundTask"].(map[string]any)
	if source, _ := meta["source"].(string); task == nil || source != "background_task_completed" {
		return nil, false
	}
	kind, _ := task["kind"].(string)
	launch, _ := task["toolUseId"].(string)
	id, _ := task["taskId"].(string)
	status, _ := task["status"].(string)
	if kind != agentTool || launch == "" || id == "" || r.reported[id] {
		return nil, false
	}
	toolStatus := acpsdk.ToolCallStatusCompleted
	input := map[string]any{}
	switch status {
	case "completed":
	case "failed", "error", "cancelled", "canceled", "stopped":
		toolStatus = acpsdk.ToolCallStatusFailed
		input["message"] = "The subagent " + status + "."
	default:
		return nil, false
	}
	r.reported[id] = true
	var out []acpsdk.SessionUpdate
	if r.running[launch] {
		delete(r.running, launch)
		out = append(out, runUpdate(launch, "", toolStatus))
	}
	handback := acpsdk.StartToolCall(acpsdk.ToolCallId("subagent-handback:"+id), handbackTool,
		acpsdk.WithStartKind(acpsdk.ToolKindOther), acpsdk.WithStartStatus(toolStatus), acpsdk.WithStartRawInput(input))
	handback.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": launch, "toolName": handbackTool}}
	return append(out, handback), true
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
