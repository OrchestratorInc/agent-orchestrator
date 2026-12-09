package copilotacp

import (
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

// The updates below are what `copilot --acp` 1.0.117 sent in captures against a
// local fake model: a task launch, the child's work on the parent's session
// tagged with its agent id, and for a background launch the read_agent call
// that reads it back.

func taskCall(id, mode string) acpsdk.SessionUpdate {
	input := map[string]any{"description": "List the files", "prompt": "List the files.",
		"agent_type": "general-purpose", "name": "lister"}
	if mode != "" {
		input["mode"] = mode
	}
	return acpsdk.StartToolCall(acpsdk.ToolCallId(id), "List the files", acpsdk.WithStartStatus(acpsdk.ToolCallStatusPending),
		acpsdk.WithStartRawInput(input))
}

func agentMeta(agent string) map[string]any {
	return map[string]any{copilotMetaKey: map[string]any{"agentId": agent}}
}

func childCall(id, agent string) acpsdk.SessionUpdate {
	update := acpsdk.StartToolCall(acpsdk.ToolCallId(id), "ls", acpsdk.WithStartKind(acpsdk.ToolKindExecute),
		acpsdk.WithStartRawInput(map[string]any{"command": "ls"}))
	update.ToolCall.Meta = agentMeta(agent)
	return update
}

func childSays(agent, messageID, text string) acpsdk.SessionUpdate {
	update := acpsdk.UpdateAgentMessageText(text)
	update.AgentMessageChunk.MessageId = &messageID
	update.AgentMessageChunk.Meta = agentMeta(agent)
	return update
}

func claudeOf(meta map[string]any) map[string]any {
	claude, _ := meta["claudeCode"].(map[string]any)
	return claude
}

func one(t *testing.T, out []acpsdk.SessionUpdate) acpsdk.SessionUpdate {
	t.Helper()
	if len(out) != 1 {
		t.Fatalf("got %d updates, want 1", len(out))
	}
	return out[0]
}

func TestSyncChildFilesUnderItsLaunch(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := one(t, rewrite(taskCall("call_2", "sync")))
	if claude := claudeOf(launch.ToolCall.Meta); claude["toolName"] != "Task" || claude["background"] != nil {
		t.Fatalf("launch meta = %v; want a foreground Task launch", launch.ToolCall.Meta)
	}
	step := one(t, rewrite(childCall("call_4", "agent-a")))
	if claudeOf(step.ToolCall.Meta)["parentToolUseId"] != "call_2" {
		t.Fatalf("child step meta = %v; want it under call_2", step.ToolCall.Meta)
	}
	update := acpsdk.UpdateToolCall("call_4", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted))
	update.ToolCallUpdate.Meta = agentMeta("agent-a")
	if got := one(t, rewrite(update)); claudeOf(got.ToolCallUpdate.Meta)["parentToolUseId"] != "call_2" {
		t.Fatalf("child update meta = %v", got.ToolCallUpdate.Meta)
	}
	said := one(t, rewrite(childSays("agent-a", "m1", "Only README.md.")))
	if claudeOf(said.AgentMessageChunk.Meta)["parentToolUseId"] != "call_2" {
		t.Fatalf("child message meta = %v; it must not read as the parent's reply", said.AgentMessageChunk.Meta)
	}
	// The parent's own reply stays its own.
	parent := one(t, rewrite(acpsdk.UpdateAgentMessageText("Done.")))
	if parent.AgentMessageChunk.Meta != nil {
		t.Fatalf("parent message meta = %v", parent.AgentMessageChunk.Meta)
	}
}

func TestBackgroundChildIsNamedByItsLaunchAndReportsWhenReadBack(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := one(t, rewrite(taskCall("call_2", "background")))
	if claudeOf(launch.ToolCall.Meta)["background"] != true {
		t.Fatalf("launch meta = %v; want it marked background", launch.ToolCall.Meta)
	}
	// An older launch still open must not take the agent the result names.
	rewrite(taskCall("call_1", "sync"))
	rewrite(acpsdk.UpdateToolCall("call_2", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(
			"Agent started in background with agent_id: agent-b. You'll be notified when it completes."))})))
	step := one(t, rewrite(childCall("call_5", "agent-b")))
	if claudeOf(step.ToolCall.Meta)["parentToolUseId"] != "call_2" {
		t.Fatalf("child step meta = %v; want it under the launch that named it", step.ToolCall.Meta)
	}
	rewrite(childSays("agent-b", "m1", "Only README.md."))

	read := acpsdk.StartToolCall("r1", "read_agent", acpsdk.WithStartKind(acpsdk.ToolKindRead),
		acpsdk.WithStartRawInput(map[string]any{"agent_id": "agent-b", "since_turn": 0.0}))
	one(t, rewrite(read))
	readBack := func() []acpsdk.SessionUpdate {
		return rewrite(acpsdk.UpdateToolCall("r1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(
				"Agent is idle (waiting for messages). agent_id: agent-b, agent_type: general-purpose, status: idle, total_turns: 1\n\n[Turn 0]\nOnly README.md."))})))
	}
	out := readBack()
	if len(out) != 2 || out[1].ToolCall == nil {
		t.Fatalf("read-back = %+v; want the read and the child's report", out)
	}
	report := out[1].ToolCall
	input, _ := report.RawInput.(map[string]any)
	if claude := claudeOf(report.Meta); claude["toolName"] != "SubagentHandback" || claude["parentToolUseId"] != "call_2" ||
		report.Status != acpsdk.ToolCallStatusCompleted || input["message"] != "Only README.md." {
		t.Fatalf("report = %+v", report)
	}
	// Reading the same turn again reports nothing new.
	rewrite(read)
	if again := readBack(); len(again) != 1 {
		t.Fatalf("a second read of the same turn must not report again, got %d updates", len(again))
	}
}

// 1.0.123 sent these launches with no mode: the result alone says background.
func TestLaunchWithNoModeIsBackgroundByItsResult(t *testing.T) {
	rewrite := newSubagentRewriter()
	launch := one(t, rewrite(taskCall("call_2", "")))
	if claudeOf(launch.ToolCall.Meta)["background"] != nil {
		t.Fatalf("launch meta = %v; nothing says background yet", launch.ToolCall.Meta)
	}
	started := one(t, rewrite(acpsdk.UpdateToolCall("call_2", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(
			"Agent started in background with agent_id: agent-b. You'll be notified when it completes."))}))))
	if claudeOf(started.ToolCallUpdate.Meta)["background"] != true {
		t.Fatalf("launch result meta = %v; want it marked background", started.ToolCallUpdate.Meta)
	}
	rewrite(childSays("agent-b", "m1", "Only README.md."))
	rewrite(acpsdk.StartToolCall("r1", "read_agent", acpsdk.WithStartRawInput(map[string]any{"agent_id": "agent-b"})))
	out := rewrite(acpsdk.UpdateToolCall("r1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(
			"Agent is idle (waiting for messages). agent_id: agent-b, status: idle, total_turns: 1\n\n[Turn 0]\nOnly README.md."))})))
	if len(out) != 2 || out[1].ToolCall == nil {
		t.Fatalf("read-back = %+v; want the read and the child's report", out)
	}
	input, _ := out[1].ToolCall.RawInput.(map[string]any)
	if claudeOf(out[1].ToolCall.Meta)["parentToolUseId"] != "call_2" || input["message"] != "Only README.md." {
		t.Fatalf("report = %+v", out[1].ToolCall)
	}

	// A sync child's report that quotes an agent id is still its report.
	rewrite(taskCall("call_3", ""))
	done := one(t, rewrite(acpsdk.UpdateToolCall("call_3", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("Read back agent_id: agent-b."))}))))
	if claudeOf(done.ToolCallUpdate.Meta)["background"] != nil {
		t.Fatalf("sync result meta = %v; a report is not a background launch", done.ToolCallUpdate.Meta)
	}
}

func TestReadBackOfARunningChildReportsNothing(t *testing.T) {
	rewrite := newSubagentRewriter()
	rewrite(taskCall("call_2", "background"))
	rewrite(acpsdk.UpdateToolCall("call_2", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("Agent started in background with agent_id: agent-c."))})))
	rewrite(acpsdk.StartToolCall("r1", "read_agent", acpsdk.WithStartRawInput(map[string]any{"agent_id": "agent-c"})))
	out := rewrite(acpsdk.UpdateToolCall("r1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("agent_id: agent-c, status: running, total_turns: 0"))})))
	if len(out) != 1 {
		t.Fatalf("got %d updates; a running child has not reported", len(out))
	}
}

func TestOtherToolsAreNotLaunches(t *testing.T) {
	rewrite := newSubagentRewriter()
	bash := one(t, rewrite(acpsdk.StartToolCall("b1", "ls", acpsdk.WithStartRawInput(map[string]any{"command": "ls"}))))
	if bash.ToolCall.Meta != nil {
		t.Fatalf("an ordinary tool call must pass through untouched, got %v", bash.ToolCall.Meta)
	}
	// An agent with no launch to match passes through untagged.
	orphan := one(t, rewrite(childCall("c1", "agent-x")))
	if claudeOf(orphan.ToolCall.Meta) != nil {
		t.Fatalf("orphan meta = %v", orphan.ToolCall.Meta)
	}
}

func TestEvictedLaunchDropsOnlyASettledChildsState(t *testing.T) {
	r := &subagentRewriter{
		byID: map[string]*copilotLaunch{}, byAgent: map[string]*copilotLaunch{}, reads: map[string]string{},
		saidID: map[string]string{}, said: map[string]string{}, reported: map[string]map[string]bool{},
	}
	r.addLaunch("sync", false)
	r.addLaunch("background", true)
	for agent, launch := range map[string]string{"agent-s": "sync", "agent-b": "background"} {
		r.byID[launch].agent = agent
		r.byAgent[agent] = r.byID[launch]
		r.saidID[agent], r.said[agent] = "m1", "Working."
	}
	// The sync child finished with its launch; the background one still works.
	r.byID["sync"].done = true
	r.byID["background"].done = true
	for i := range maxLaunches {
		r.addLaunch("later-"+string(rune('a'+i%26))+string(rune('a'+i/26)), false)
	}
	if r.byID["sync"] != nil || r.byID["background"] != nil {
		t.Fatal("the oldest launches must be evicted")
	}
	if r.byAgent["agent-s"] != nil || r.said["agent-s"] != "" || r.saidID["agent-s"] != "" {
		t.Fatal("a settled child's state must go with its launch")
	}
	if r.byAgent["agent-b"] == nil || r.said["agent-b"] != "Working." {
		t.Fatal("a child still working must keep its state")
	}
}
