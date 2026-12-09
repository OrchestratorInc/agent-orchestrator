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
	return acpsdk.StartToolCall(acpsdk.ToolCallId(id), "List the files", acpsdk.WithStartStatus(acpsdk.ToolCallStatusPending),
		acpsdk.WithStartRawInput(map[string]any{"description": "List the files", "prompt": "List the files.",
			"agent_type": "general-purpose", "name": "lister", "mode": mode}))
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

func TestModelessTaskReports(t *testing.T) {
	rewrite := config(&fakePlugin{}).RewriteUpdates()
	start := func(id string) {
		call := taskCall(id, "")
		input := call.ToolCall.RawInput.(map[string]any)
		delete(input, "mode")
		input["timeout"] = 30.0
		rewrite(call)
	}
	result := func(id, text string) []acpsdk.SessionUpdate {
		return rewrite(acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(text))})))
	}
	start("first")
	start("second")
	rewrite(childSays("agent-b", "m1", "Still working."))
	for _, child := range []struct{ launch, agent, report string }{
		{"second", "agent-b", "Blue."},
		{"first", "agent-a", "Green."},
	} {
		notice := one(t, result(child.launch, "Agent started in background with agent_id: "+child.agent+". You'll be notified when it completes."))
		if claudeOf(notice.ToolCallUpdate.Meta)["background"] != true {
			t.Errorf("%s launch notice lacks background metadata", child.launch)
		}
		read := acpsdk.StartToolCall("read", "read_agent", acpsdk.WithStartRawInput(map[string]any{"agent_id": child.agent}))
		rewrite(read)
		text := "agent_id: " + child.agent + ", status: idle, total_turns: 1\n\n[Turn 0]\n" + child.report
		out := result("read", text)
		if len(out) != 2 || out[1].ToolCall == nil {
			t.Errorf("%s idle read emitted %d updates, want a read and a handback", child.agent, len(out))
			continue
		}
		report := out[1].ToolCall
		if claudeOf(report.Meta)["parentToolUseId"] != child.launch || report.RawInput.(map[string]any)["message"] != child.report {
			t.Errorf("%s handback = %+v", child.agent, report)
		}
		rewrite(read)
		one(t, result("read", text))
	}
	start("foreground")
	final := "Looked up agent_id: sample."
	done := one(t, result("foreground", final))
	if claudeOf(done.ToolCallUpdate.Meta)["background"] != nil || updateText(done.ToolCallUpdate) != final {
		t.Errorf("foreground result = %+v", done)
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
