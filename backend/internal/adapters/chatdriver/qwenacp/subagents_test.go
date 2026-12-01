package qwenacp

import (
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

// The updates below are what `qwen --acp` 0.29.0 sent in captures against a
// local fake model: the agent launch (through tool_call), a foreground child's
// work tagged _meta.parentToolCallId, and a background child's end.

func claudeOf(meta map[string]any) map[string]any {
	claude, _ := meta["claudeCode"].(map[string]any)
	return claude
}

func launchUpdate(background any) acpsdk.SessionUpdate {
	input := map[string]any{"description": "List the files", "prompt": "List the files.", "subagent_type": "general-purpose"}
	if background != nil {
		input["run_in_background"] = background
	}
	update := acpsdk.UpdateToolCall("call_4", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusInProgress),
		acpsdk.WithUpdateTitle("Agent: List the files"), acpsdk.WithUpdateRawInput(input))
	update.ToolCallUpdate.Meta = map[string]any{"toolName": "agent", "provenance": "builtin"}
	return update
}

func childMeta() map[string]any {
	return map[string]any{"toolName": "run_shell_command", "provenance": "subagent", "parentToolCallId": "call_4",
		"subagentType": "general-purpose", "agent": map[string]any{"agentName": "/root/general-purpose", "depth": 1}}
}

func TestForegroundChildFilesUnderItsLaunch(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := rewrite(launchUpdate(false))[0].ToolCallUpdate
	if claude := claudeOf(launch.Meta); claude["toolName"] != "Task" || claude["background"] != false {
		t.Fatalf("launch meta = %v; want a foreground Task launch", launch.Meta)
	}
	step := acpsdk.StartToolCall("call_6", "Shell: ls (List files)", acpsdk.WithStartKind(acpsdk.ToolKindExecute))
	step.ToolCall.Meta = childMeta()
	if got := rewrite(step)[0].ToolCall; claudeOf(got.Meta)["parentToolUseId"] != "call_4" {
		t.Fatalf("child step meta = %v", got.Meta)
	}
	said := acpsdk.UpdateAgentMessageText("The folder holds README.md.")
	said.AgentMessageChunk.Meta = map[string]any{"parentToolCallId": "call_4", "subagentType": "general-purpose"}
	if got := rewrite(said)[0].AgentMessageChunk; claudeOf(got.Meta)["parentToolUseId"] != "call_4" {
		t.Fatalf("child message meta = %v; it must not read as the parent's reply", got.Meta)
	}
	parent := acpsdk.UpdateAgentMessageText("Done.")
	if got := rewrite(parent)[0].AgentMessageChunk; got.Meta != nil {
		t.Fatalf("the parent's reply must stay its own, got %v", got.Meta)
	}
}

func TestAgentRunsInTheBackgroundUnlessTheCallSaysNot(t *testing.T) {
	for _, background := range []any{nil, true} {
		launch := newSubagentRewriter()(launchUpdate(background))[0].ToolCallUpdate
		if claudeOf(launch.Meta)["background"] != true {
			t.Errorf("run_in_background %v: launch meta = %v, want background", background, launch.Meta)
		}
	}
}

func TestBackgroundEndReportsOnce(t *testing.T) {
	rewrite := newSubagentRewriter()
	end := func(status string) acpsdk.SessionUpdate {
		update := acpsdk.UpdateAgentMessageText(`Background agent "general-purpose: List the files" ` + status + ".")
		update.AgentMessageChunk.Meta = map[string]any{"source": "background_task_completed", "qwenDiscreteMessage": true,
			"backgroundTask": map[string]any{"taskId": "general-purpose-call_4", "status": status, "kind": "agent", "toolUseId": "call_4"}}
		return update
	}
	out := rewrite(end("completed"))
	if len(out) != 2 || out[1].ToolCall == nil {
		t.Fatalf("got %+v; want the notice and the child's report", out)
	}
	report := out[1].ToolCall
	if claude := claudeOf(report.Meta); claude["toolName"] != "SubagentHandback" || claude["parentToolUseId"] != "call_4" ||
		report.Status != acpsdk.ToolCallStatusCompleted {
		t.Fatalf("report = %+v", report)
	}
	if again := rewrite(end("completed")); len(again) != 1 {
		t.Fatalf("a task reports once, got %d updates", len(again))
	}
	// The relayed notification says the same thing again: no second report.
	relayed := end("completed")
	relayed.AgentMessageChunk.Meta["source"] = "background_notification"
	if got := newSubagentRewriter()(relayed); len(got) != 1 {
		t.Fatalf("only Qwen's own end reports, got %d updates", len(got))
	}
}

func TestFailedBackgroundEndReportsFailure(t *testing.T) {
	update := acpsdk.UpdateAgentMessageText("Background agent failed.")
	update.AgentMessageChunk.Meta = map[string]any{"source": "background_task_completed",
		"backgroundTask": map[string]any{"taskId": "t1", "status": "failed", "kind": "agent", "toolUseId": "call_9"}}
	out := newSubagentRewriter()(update)
	if len(out) != 2 || out[1].ToolCall.Status != acpsdk.ToolCallStatusFailed {
		t.Fatalf("got %+v; want a failed report", out)
	}
}

func completed(id string) acpsdk.SessionUpdate {
	return acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateRawOutput("Background agent launched successfully"))
}

func backgroundEnd(status string) acpsdk.SessionUpdate {
	update := acpsdk.UpdateAgentMessageText(`Background agent "general-purpose: List the files" ` + status + ".")
	update.AgentMessageChunk.Meta = map[string]any{"source": "background_task_completed",
		"backgroundTask": map[string]any{"taskId": "general-purpose-call_4", "status": status, "kind": "agent", "toolUseId": "call_4"}}
	return update
}

// Qwen sends nothing of a background child between its launch and its end, so
// the child's run is what reads it as working once the parent's turn ends.
func TestBackgroundChildRunsFromItsLaunchToItsEnd(t *testing.T) {
	rewrite := newSubagentRewriter()
	if out := rewrite(launchUpdate(nil)); len(out) != 1 {
		t.Fatalf("a launch in flight opens no run, got %d updates", len(out))
	}
	out := rewrite(completed("call_4"))
	if len(out) != 2 || out[1].ToolCall == nil {
		t.Fatalf("got %+v; want the launch and its child's run", out)
	}
	run := out[1].ToolCall
	if claude := claudeOf(run.Meta); claude["toolName"] != "SubagentRun" || claude["parentToolUseId"] != "call_4" ||
		run.Status != acpsdk.ToolCallStatusInProgress || run.Title != "List the files" {
		t.Fatalf("run = %+v", run)
	}
	if again := rewrite(completed("call_4")); len(again) != 1 {
		t.Fatalf("a launch opens one run, got %d updates", len(again))
	}

	end := rewrite(backgroundEnd("failed"))
	if len(end) != 3 || end[1].ToolCall == nil || end[2].ToolCall == nil {
		t.Fatalf("got %+v; want the notice, the run's end, and the report", end)
	}
	if ended := end[1].ToolCall; ended.ToolCallId != run.ToolCallId || ended.Status != acpsdk.ToolCallStatusFailed {
		t.Fatalf("run end = %+v; want the same run, failed", ended)
	}
	if claudeOf(end[2].ToolCall.Meta)["toolName"] != "SubagentHandback" {
		t.Fatalf("report = %+v", end[2].ToolCall)
	}
}

func TestForegroundOrFailedLaunchOpensNoRun(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(launchUpdate(false))
	if out := rewrite(completed("call_4")); len(out) != 1 {
		t.Fatalf("a foreground child reports through its launch, got %d updates", len(out))
	}
	rewrite = newSubagentRewriter()
	rewrite(launchUpdate(true))
	failed := acpsdk.UpdateToolCall("call_4", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusFailed))
	if out := rewrite(failed); len(out) != 1 {
		t.Fatalf("a launch that failed started no child, got %d updates", len(out))
	}
	if out := rewrite(completed("call_4")); len(out) != 1 {
		t.Fatalf("a failed launch opens no run later, got %d updates", len(out))
	}
}
