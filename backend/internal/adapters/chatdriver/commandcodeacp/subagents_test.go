package commandcodeacp

import (
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

// The updates below follow what `cmd acp` 1.93.5 sends for a subagent, read
// from its bundled ACP translator (translateAgentEvent): the task launch, a
// subagent_progress update per tool the child queues, and the launch's result.

func claudeOf(meta map[string]any) map[string]any {
	claude, _ := meta["claudeCode"].(map[string]any)
	return claude
}

func taskLaunch(background bool) acpsdk.SessionUpdate {
	input := map[string]any{"description": "List the files", "subagent_type": "explore", "prompt": "List the files."}
	if background {
		input["run_in_background"] = true
	}
	return acpsdk.StartToolCall("tool_1", "task", acpsdk.WithStartKind(acpsdk.ToolKindOther),
		acpsdk.WithStartStatus(acpsdk.ToolCallStatusPending), acpsdk.WithStartRawInput(input))
}

func progress(text string) acpsdk.SessionUpdate {
	return acpsdk.UpdateToolCall("tool_1", acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(text))}))
}

func TestChildProgressIsAStepUnderItsLaunch(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := rewrite(taskLaunch(false))[0].ToolCall
	if claude := claudeOf(launch.Meta); claude["toolName"] != "Task" || claude["background"] != nil {
		t.Fatalf("launch meta = %v; want a foreground Task launch", launch.Meta)
	}
	for i, text := range []string{"shell_command(ls -la)", "read_file(README.md)"} {
		out := rewrite(progress(text))
		if len(out) != 1 || out[0].ToolCall == nil {
			t.Fatalf("progress %q = %+v; want one step in its place", text, out)
		}
		step := out[0].ToolCall
		if claudeOf(step.Meta)["parentToolUseId"] != "tool_1" || step.Status != acpsdk.ToolCallStatusCompleted {
			t.Fatalf("step %d = %+v", i, step)
		}
	}
	steps := rewrite(progress("grep(TODO)"))[0].ToolCall
	if steps.ToolCallId != "subagent-progress:tool_1:3" || steps.Title != "grep: TODO" || steps.Kind != acpsdk.ToolKindSearch {
		t.Fatalf("third step = %+v", steps)
	}
	// Ordinary launch updates pass through.
	running := acpsdk.UpdateToolCall("tool_1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusInProgress))
	if out := rewrite(running); len(out) != 1 || out[0].ToolCallUpdate == nil {
		t.Fatalf("a status update must pass through, got %+v", out)
	}
}

func TestForegroundResultIsTheChildsReport(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(taskLaunch(false))
	done := acpsdk.UpdateToolCall("tool_1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(
			"Only README.md.\n\n<usage>total_tokens: 30\ntool_uses: 1\nturns: 2\nduration_ms: 120</usage>"))}))
	out := rewrite(done)
	if len(out) != 2 || out[1].ToolCall == nil {
		t.Fatalf("got %+v; want the result and the child's report", out)
	}
	report := out[1].ToolCall
	input, _ := report.RawInput.(map[string]any)
	if claude := claudeOf(report.Meta); claude["toolName"] != "SubagentHandback" || claude["parentToolUseId"] != "tool_1" || input["message"] != "Only README.md." {
		t.Fatalf("report = %+v", report)
	}
}

func TestBackgroundLaunchHasNoReportFromItsLaunchNote(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := rewrite(taskLaunch(true))[0].ToolCall
	if claudeOf(launch.Meta)["background"] != true {
		t.Fatalf("launch meta = %v; want background", launch.Meta)
	}
	note := acpsdk.UpdateToolCall("tool_1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("Background agent launched. agent_id: a1"))}))
	if out := rewrite(note); len(out) != 1 {
		t.Fatalf("a background launch's note is not a report, got %d updates", len(out))
	}
}

func TestOtherToolsPassThrough(t *testing.T) {
	rewrite := newSubagentRewriter()
	shell := acpsdk.StartToolCall("tool_2", "Shell: ls", acpsdk.WithStartRawInput(map[string]any{"command": "ls"}))
	if got := rewrite(shell)[0].ToolCall; got.Meta != nil {
		t.Fatalf("an ordinary tool call must pass through, got %v", got.Meta)
	}
	// Progress-shaped text on a tool that is not a launch stays its own.
	if got := rewrite(acpsdk.UpdateToolCall("tool_2", acpsdk.WithUpdateContent(
		[]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("shell_command(ls)"))}))); got[0].ToolCallUpdate == nil {
		t.Fatalf("got %+v", got)
	}
}
