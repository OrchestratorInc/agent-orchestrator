package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The frames below are what `grok agent stdio` 1.0.92 sent in a capture against
// a local fake model: the spawn_subagent launch on the parent's session, then
// subagent_spawned and subagent_finished on Grok's own
// _x.ai/session_notification, naming the child's session but not the launch,
// and the child's own work under the child's session id. A background launch,
// Grok's default, completes at once and its turn ends before the child works.

const grokNotification = "_x.ai/session_notification"

type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(b)
}

// rawSpawn is fakeSpawn with a way to write a frame the SDK cannot encode,
// such as a notification method it does not know.
func rawSpawn(agent *fakeAgent) (spawnFunc, func(t *testing.T, frame any)) {
	var writer *lockedWriter
	spawn := func(Launch, string) (*process, error) {
		clientToAgentR, clientToAgentW := io.Pipe()
		agentToClientR, agentToClientW := io.Pipe()
		writer = &lockedWriter{w: agentToClientW}
		agent.conn = acpsdk.NewAgentSideConnection(agent, writer, clientToAgentR)
		var once sync.Once
		return &process{
			stdin: clientToAgentW, stdout: agentToClientR,
			stop: func() error {
				once.Do(func() {
					_ = clientToAgentW.Close()
					_ = clientToAgentR.Close()
					_ = agentToClientW.Close()
					_ = agentToClientR.Close()
				})
				return nil
			},
		}, nil
	}
	raw := func(t *testing.T, frame any) {
		t.Helper()
		encoded, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write(append(encoded, '\n')); err != nil {
			t.Fatalf("write raw frame: %v", err)
		}
	}
	return spawn, raw
}

// announcedTestConversation is a conversation on session "parent" with turn
// running, following Grok-like announcements.
func announcedTestConversation(turn string, buffer int) *conversation {
	conv := newTestConversation()
	conv.events = make(chan ports.ChatEvent, buffer)
	conv.closing = make(chan struct{})
	conv.activeTurn = turn
	conv.sessionID = "parent"
	conv.tools = map[string]*toolState{}
	conv.announcedSubagents = &AnnouncedSubagents{Launch: grokLikeLaunch, Notifications: []string{grokNotification}}
	return conv
}

func grokLikeLaunch(call AnnouncedCall) (AnnouncedLaunch, bool) {
	tool, _ := call.Meta["x.ai/tool"].(map[string]any)
	if tool["name"] != "spawn_subagent" {
		return AnnouncedLaunch{}, false
	}
	input, _ := call.RawInput.(map[string]any)
	description, _ := input["description"].(string)
	prompt, _ := input["prompt"].(string)
	background, _ := input["run_in_background"].(bool)
	return AnnouncedLaunch{ToolName: "Task", Title: description, Prompt: prompt, Foreground: !background}, true
}

func grokSpawnCall(id, description string) acpsdk.SessionUpdate {
	update := acpsdk.StartToolCall(acpsdk.ToolCallId(id), "spawn_subagent",
		acpsdk.WithStartRawInput(map[string]any{"prompt": "Do: " + description, "description": description, "run_in_background": true}))
	update.ToolCall.Meta = map[string]any{
		"x.ai/tool":          map[string]any{"version": 1, "name": "spawn_subagent", "kind": "task", "label": "Subagent"},
		"subagentBackground": true,
	}
	return update
}

func grokNotice(session string, update map[string]any) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "method": grokNotification, "params": map[string]any{"sessionId": session, "update": update}}
}

func grokSpawned(parent, child, description string) map[string]any {
	return grokNotice(parent, map[string]any{
		"sessionUpdate": "subagent_spawned", "subagent_id": child, "attempt_id": "at1." + child,
		"parent_session_id": parent, "child_session_id": child, "subagent_type": "general-purpose",
		"description": description, "effective_context_source": "new",
	})
}

func grokFinished(parent, child, status, output string) map[string]any {
	return grokNotice(parent, map[string]any{
		"sessionUpdate": "subagent_finished", "subagent_id": child, "attempt_id": "at1." + child,
		"child_session_id": child, "status": status, "tool_calls": 1, "turns": 1, "output": output, "will_wake": true,
	})
}

func TestGrokBackgroundSubagentFilesOnTheTurnThatLaunchedIt(t *testing.T) {
	agent := &fakeAgent{}
	spawn, raw := rawSpawn(agent)
	var parent string
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		parent = string(params.SessionId)
		send := func(update acpsdk.SessionUpdate) {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				t.Errorf("session/update: %v", err)
			}
		}
		send(grokSpawnCall("call_3", "List the files"))
		send(acpsdk.UpdateToolCall("call_3", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(
				"Subagent started in background.\nsubagent_id: child-1\ndescription: List the files"))})))
		raw(t, grokSpawned(parent, "child-1", "List the files"))
		send(acpsdk.UpdateAgentMessageText("Started a subagent."))
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:            domain.HarnessGrok,
		Capabilities:       ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:              func(context.Context) error { return nil },
		Launch:             func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		AnnouncedSubagents: &AnnouncedSubagents{Launch: grokLikeLaunch, Notifications: []string{grokNotification}},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(spawn)
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "List the files with a subagent.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	turn := seen[len(seen)-1].ProviderTurnID
	launchItem := conv.providerItemID("call_3")
	detailOf := func(e ports.ChatEvent) map[string]any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		return detail
	}
	var launchDetail map[string]any
	for _, e := range seen {
		if e.ProviderItemID == launchItem {
			launchDetail = detailOf(e)
		}
	}
	if launchDetail["providerToolName"] != "Task" || launchDetail["background"] != true {
		t.Fatalf("launch detail = %v; want a background Task launch", launchDetail)
	}

	// The turn has ended; the background child works now.
	ctx := context.Background()
	child := func(update acpsdk.SessionUpdate) {
		if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: "child-1", Update: update}); err != nil {
			t.Errorf("child session/update: %v", err)
		}
	}
	child(acpsdk.UpdateUserMessageText("Do: List the files"))
	child(acpsdk.StartToolCall("call_9", "List directory", acpsdk.WithStartKind(acpsdk.ToolKindRead),
		acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
	child(acpsdk.UpdateToolCall("call_9", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
	child(acpsdk.UpdateAgentMessageText("The folder holds README.md."))
	raw(t, grokFinished(parent, "child-1", "completed", "Only README.md."))

	late := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Summary == announcedHandbackTool })
	var step, response, handback ports.ChatEvent
	for _, e := range late {
		switch {
		case e.Summary == "List directory" && e.Kind == ports.ChatEventActivityCompleted:
			step = e
		case e.Summary == announcedResponseSummary:
			response = e
		case e.Summary == announcedHandbackTool:
			handback = e
		case e.Kind == ports.ChatEventUserMessageCompleted || e.Kind == ports.ChatEventMessageDelta:
			t.Fatalf("the child's own prompt or message must not reach the parent's timeline: %+v", e)
		}
	}
	for name, e := range map[string]ports.ChatEvent{"step": step, "response": response, "hand-back": handback} {
		if detail := detailOf(e); detail["parentProviderItemId"] != launchItem || e.ProviderTurnID != turn {
			t.Fatalf("%s = %+v %v; want it under the launch, on the turn that launched it", name, e, detail)
		}
	}
	if response.Text != "The folder holds README.md." {
		t.Fatalf("child message = %q", response.Text)
	}
	input, _ := detailOf(handback)["input"].(map[string]any)
	if handback.ActivityStatus != domain.ActivityStatusCompleted || input["message"] != "Only README.md." {
		t.Fatalf("hand-back = %+v %v; want Grok's own report", handback, input)
	}
}

func TestGrokSpawnFindsItsLaunch(t *testing.T) {
	conv := announcedTestConversation("turn-1", 4)
	launch := func(id, description string) {
		tool := newToolStateFromCall(grokSpawnCall(id, description).ToolCall)
		conv.tools[id] = tool
		conv.noteAnnouncedLaunch(tool, "turn-1")
	}
	notify := func(frame map[string]any) {
		encoded, _ := json.Marshal(frame["params"])
		if !conv.announcedSubagentNotification(encoded) {
			t.Fatalf("not handled: %s", encoded)
		}
	}
	launch("call_a", "Read the docs")
	launch("call_b", "Run the tests")
	launch("call_c", "Run the tests")
	// The second launch's description, though the first is older.
	notify(grokSpawned("parent", "child-b", "Run the tests"))
	if got := conv.announced["child-b"].launch; got != "call_b" {
		t.Fatalf("child-b launch = %q, want call_b", got)
	}
	// A launch whose result names the subagent wins over an older match.
	conv.tools["call_a"].rawOutput = map[string]any{"text": "Subagent started in background.\nsubagent_id: child-c"}
	conv.noteAnnouncedLaunch(conv.tools["call_a"], "turn-1")
	notify(grokSpawned("parent", "child-c", "Run the tests"))
	if got := conv.announced["child-c"].launch; got != "call_a" {
		t.Fatalf("child-c launch = %q, want call_a, whose result names it", got)
	}
	// With no description match, the turn's oldest unclaimed launch.
	notify(grokSpawned("parent", "child-d", "Something else"))
	if got := conv.announced["child-d"].launch; got != "call_c" {
		t.Fatalf("child-d launch = %q, want call_c", got)
	}
	// Every launch is claimed: an extra announcement is not followed.
	notify(grokSpawned("parent", "child-e", "Read the docs"))
	if conv.announced["child-e"] != nil {
		t.Fatal("an announcement with no launch left must not be followed")
	}
	// A grandchild files under its parent child's launch, on its turn.
	notify(grokSpawned("child-b", "grandchild", "Look closer"))
	if got := conv.announced["grandchild"]; got == nil || got.launch != "call_b" || got.turn != "turn-1" {
		t.Fatalf("grandchild = %+v, want it under call_b on turn-1", got)
	}
	// Grok's attempt id names the run its report closes.
	if got := conv.announced["child-b"].run; got != "at1.child-b" {
		t.Fatalf("run = %q, want the attempt id", got)
	}
}

func TestGrokFinishEndsTheRunWhateverItsStatus(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	for _, test := range []struct {
		status, output string
		want           domain.ActivityStatus
		report         string
	}{
		{"failed", "", domain.ActivityStatusFailed, "The subagent failed."},
		{"cancelled", "", domain.ActivityStatusCancelled, "The subagent cancelled."},
		{"timed_out", "Ran out of time.", domain.ActivityStatusFailed, "Ran out of time."},
	} {
		child := "child-" + test.status
		conv.mu.Lock()
		conv.announced = map[string]*announcedChild{child: {launch: "call_x", turn: "turn-1", run: "at1"}}
		conv.mu.Unlock()
		encoded, _ := json.Marshal(grokFinished("parent", child, test.status, test.output)["params"])
		if !conv.announcedSubagentNotification(encoded) {
			t.Fatalf("%s: not handled", test.status)
		}
		handback := nextEvent(t, conv.events)
		var detail map[string]any
		_ = json.Unmarshal(handback.Detail, &detail)
		input, _ := detail["input"].(map[string]any)
		if handback.Summary != announcedHandbackTool || handback.ActivityStatus != test.want || input["message"] != test.report {
			t.Fatalf("%s: hand-back = %+v %v", test.status, handback, input)
		}
	}
}

func TestGrokFinishSettlesToolsTheChildLeftOpen(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	conv.announced = map[string]*announcedChild{"child": {
		launch: "call_x", turn: "turn-1", run: "at1",
		tools: map[string]*toolState{"t1": {id: "t1", title: "Run tests", status: acpsdk.ToolCallStatusInProgress}},
	}}
	encoded, _ := json.Marshal(grokFinished("parent", "child", "killed", "")["params"])
	if !conv.announcedSubagentNotification(encoded) {
		t.Fatal("not handled")
	}
	tool := nextEvent(t, conv.events)
	if tool.Kind != ports.ChatEventActivityCompleted || tool.ActivityStatus != domain.ActivityStatusCancelled ||
		tool.ProviderItemID != conv.providerItemID("subagent-tool:"+lengthPrefixedTuple("child", "t1")) {
		t.Fatalf("open tool = %+v, want it settled as cancelled", tool)
	}
	if handback := nextEvent(t, conv.events); handback.Summary != announcedHandbackTool {
		t.Fatalf("then = %+v, want the hand-back", handback)
	}
	if conv.announced["child"].tools != nil {
		t.Fatal("the run's tools must be cleared")
	}
}

func TestGrokGrandchildHandbackIsNotItsParentsReport(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	conv.announced = map[string]*announcedChild{
		"child":      {launch: "call_x", turn: "turn-1", run: "at1.child"},
		"grandchild": {launch: "call_x", parent: "child", turn: "turn-1", run: "at1.grandchild"},
	}
	read := func(child string) map[string]any {
		parent := "parent"
		if child == "grandchild" {
			parent = "child"
		}
		encoded, _ := json.Marshal(grokFinished(parent, child, "completed", "done")["params"])
		if !conv.announcedSubagentNotification(encoded) {
			t.Fatalf("%s: not handled", child)
		}
		var detail map[string]any
		_ = json.Unmarshal(nextEvent(t, conv.events).Detail, &detail)
		return detail
	}
	if detail := read("grandchild"); detail["nestedHandback"] != true {
		t.Fatalf("grandchild hand-back = %v, want nestedHandback", detail)
	}
	if detail := read("child"); detail["nestedHandback"] != nil {
		t.Fatalf("child hand-back = %v, must be its launch's report", detail)
	}
}

func TestGrokLateAnnouncementFilesOnItsLaunchTurn(t *testing.T) {
	conv := announcedTestConversation("turn-1", 4)
	tool := newToolStateFromCall(grokSpawnCall("call_a", "Read the docs").ToolCall)
	tool.rawOutput = map[string]any{"text": "subagent_id: child-a"}
	conv.tools["call_a"] = tool
	conv.noteAnnouncedLaunch(tool, "turn-1")
	// The next turn starts with a fresh tool list.
	conv.activeTurn = "turn-2"
	conv.tools = map[string]*toolState{}
	encoded, _ := json.Marshal(grokSpawned("parent", "child-a", "Read the docs")["params"])
	conv.announcedSubagentNotification(encoded)
	if got := conv.announced["child-a"]; got == nil || got.turn != "turn-1" {
		t.Fatalf("child-a = %+v, want it on turn-1, which launched it", got)
	}
}

func TestGrokFinishedChildrenMakeRoomForNewOnes(t *testing.T) {
	conv := announcedTestConversation("turn-1", 4)
	conv.announced = map[string]*announcedChild{}
	for i := range maxAnnouncedChildren {
		conv.announced[fmt.Sprintf("old-%d", i)] = &announcedChild{launch: "call_old", turn: "turn-1", finished: true}
	}
	// A finished child whose own child still runs stays: the grandchild's
	// announcements arrive on its session.
	conv.announced["old-0"].finished = true
	conv.announced["old-1"] = &announcedChild{launch: "call_old", turn: "turn-1", parent: "old-0"}
	tool := newToolStateFromCall(grokSpawnCall("call_new", "New work").ToolCall)
	conv.tools["call_new"] = tool
	conv.noteAnnouncedLaunch(tool, "turn-1")
	encoded, _ := json.Marshal(grokSpawned("parent", "new", "New work")["params"])
	conv.announcedSubagentNotification(encoded)
	if conv.announced["new"] == nil {
		t.Fatal("a new child must be followed once finished ones are reclaimed")
	}
	if conv.announced["old-0"] == nil || conv.announced["old-1"] == nil {
		t.Fatal("a live grandchild and its parent must be kept")
	}
	if len(conv.announced) != 3 {
		t.Fatalf("kept %d children, want the live pair and the new one", len(conv.announced))
	}
}

func TestGrokLaunchKeepsTheTurnItFiledOn(t *testing.T) {
	conv := announcedTestConversation("turn-1", 4)
	tool := newToolStateFromCall(grokSpawnCall("call_a", "Read the docs").ToolCall)
	tool.rawOutput = map[string]any{"text": "subagent_id: child-a"}
	// The turn ended between the launch's activity and its note.
	conv.activeTurn = ""
	conv.noteAnnouncedLaunch(tool, "turn-1")
	encoded, _ := json.Marshal(grokSpawned("parent", "child-a", "Read the docs")["params"])
	conv.announcedSubagentNotification(encoded)
	if got := conv.announced["child-a"]; got == nil || got.turn != "turn-1" {
		t.Fatalf("child-a = %+v, want it on turn-1, where its launch filed", got)
	}
}
