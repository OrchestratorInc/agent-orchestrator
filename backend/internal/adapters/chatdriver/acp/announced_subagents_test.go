package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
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
	// No host that keeps state (or one from before it did): the children are
	// never sent, so nothing reaches the agent.
	conv.mu.Lock()
	remembers := conv.announcedChanged != nil
	conv.mu.Unlock()
	if remembers {
		t.Fatal("a process whose host keeps no client state was asked to keep the children")
	}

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
	// The child's run opens under the launch with no turn, so the turn settling
	// does not end it, and keeps the conversation from hibernating.
	var runOpened ports.ChatEvent
	for _, e := range seen {
		if e.Summary == announcedRunTool {
			runOpened = e
		}
	}
	if runOpened.Kind != ports.ChatEventActivityStarted || runOpened.ActivityStatus != domain.ActivityStatusRunning ||
		runOpened.ProviderTurnID != "" || detailOf(runOpened)["parentProviderItemId"] != launchItem {
		t.Fatalf("run = %+v %v; want it running under the launch, on no turn", runOpened, detailOf(runOpened))
	}
	if ok, err := conv.CanHibernate(context.Background()); err != nil || ok {
		t.Fatalf("CanHibernate with the child's run open = %v, %v; want false", ok, err)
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
	var step, response, handback, ended ports.ChatEvent
	for _, e := range late {
		switch {
		case e.Summary == announcedRunTool:
			if handback.Summary != "" {
				t.Fatal("the run must end before its hand-back is filed")
			}
			ended = e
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
	if ended.ProviderItemID != runOpened.ProviderItemID || ended.ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("run end = %+v; want the run that opened, completed", ended)
	}
	if ok, err := conv.CanHibernate(context.Background()); err != nil || !ok {
		t.Fatalf("CanHibernate once the child finished = %v, %v; want true", ok, err)
	}
}

// Each run of a child is a SubagentRun row under its launch, open from
// subagent_spawned to subagent_finished, and a background task. A grandchild's
// run is part of its parent child's, so it gets the task but no row.
func TestGrokChildRunIsOpenFromSpawnToFinish(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	launch := func(id, description string) {
		tool := newToolStateFromCall(grokSpawnCall(id, description).ToolCall)
		conv.tools[id] = tool
		conv.noteAnnouncedLaunch(tool, "turn-1")
	}
	notify := func(frame map[string]any) {
		t.Helper()
		encoded, _ := json.Marshal(frame["params"])
		if !conv.announcedSubagentNotification(encoded) {
			t.Fatalf("not handled: %s", encoded)
		}
	}
	run := func(e ports.ChatEvent, want domain.ActivityStatus) {
		t.Helper()
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		if e.Summary != announcedRunTool || detail["providerToolName"] != announcedRunTool || e.ActivityStatus != want ||
			e.ProviderTurnID != "" || detail["parentProviderItemId"] != conv.providerItemID("call_a") {
			t.Fatalf("run = %+v %v; want it %s under call_a, on no turn", e, detail, want)
		}
	}
	active := func() bool { return conv.backgroundObserved.Active(time.Now(), staleBackgroundTask) }

	launch("call_a", "Read the docs")
	notify(grokSpawned("parent", "child-a", "Read the docs"))
	first := nextEvent(t, conv.events)
	run(first, domain.ActivityStatusRunning)
	// The same run announced again opens nothing new.
	notify(grokSpawned("parent", "child-a", "Read the docs"))
	notify(grokSpawned("child-a", "grandchild", "Look closer"))
	if len(conv.events) != 0 {
		t.Fatalf("a repeated announcement or a grandchild opened a row: %+v", nextEvent(t, conv.events))
	}
	if !active() {
		t.Fatal("an open run must keep the conversation from hibernating")
	}

	notify(grokFinished("child-a", "grandchild", "completed", "Closer look done."))
	if e := nextEvent(t, conv.events); e.Summary != announcedHandbackTool {
		t.Fatalf("grandchild finish = %+v, want only its hand-back", e)
	}
	notify(grokFinished("parent", "child-a", "failed", ""))
	ended := nextEvent(t, conv.events)
	run(ended, domain.ActivityStatusFailed)
	if ended.ProviderItemID != first.ProviderItemID {
		t.Fatalf("run end %q, want the run that opened, %q", ended.ProviderItemID, first.ProviderItemID)
	}
	if handback := nextEvent(t, conv.events); handback.Summary != announcedHandbackTool || handback.ActivityStatus != domain.ActivityStatusFailed {
		t.Fatalf("then = %+v, want the failed hand-back", handback)
	}
	if active() {
		t.Fatal("no run is open; the conversation may hibernate")
	}

	// Resumed under a new launch: a run of its own, which a resume before it
	// finished ends as stopped.
	launch("call_b", "Read the docs again")
	resumed := grokSpawned("parent", "child-a", "Read the docs again")
	resumed["params"].(map[string]any)["update"].(map[string]any)["attempt_id"] = "at2.child-a"
	notify(resumed)
	second := nextEvent(t, conv.events)
	if second.Kind != ports.ChatEventActivityStarted || second.ProviderItemID == first.ProviderItemID {
		t.Fatalf("second run = %+v; want a new run", second)
	}
	launch("call_c", "Once more")
	again := grokSpawned("parent", "child-a", "Once more")
	again["params"].(map[string]any)["update"].(map[string]any)["attempt_id"] = "at3.child-a"
	notify(again)
	if stopped := nextEvent(t, conv.events); stopped.ProviderItemID != second.ProviderItemID || stopped.ActivityStatus != domain.ActivityStatusCancelled {
		t.Fatalf("unfinished run on resume = %+v; want it stopped", stopped)
	}
	if third := nextEvent(t, conv.events); third.Kind != ports.ChatEventActivityStarted || third.ProviderItemID == second.ProviderItemID {
		t.Fatalf("third run = %+v; want a new run", third)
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
		conv.announced = map[string]*announcedChild{child: {launch: "call_x", turn: "turn-1", run: "at1." + child}}
		conv.mu.Unlock()
		encoded, _ := json.Marshal(grokFinished("parent", child, test.status, test.output)["params"])
		if !conv.announcedSubagentNotification(encoded) {
			t.Fatalf("%s: not handled", test.status)
		}
		if run := nextEvent(t, conv.events); run.Summary != announcedRunTool || run.ActivityStatus != test.want {
			t.Fatalf("%s: run = %+v, want it ended as %s", test.status, run, test.want)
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
		launch: "call_x", turn: "turn-1", run: "at1.child",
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
	if run := nextEvent(t, conv.events); run.Summary != announcedRunTool {
		t.Fatalf("then = %+v, want the run's end", run)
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
		event := nextEvent(t, conv.events)
		if event.Summary == announcedRunTool {
			event = nextEvent(t, conv.events)
		}
		var detail map[string]any
		_ = json.Unmarshal(event.Detail, &detail)
		return detail
	}
	if detail := read("grandchild"); detail["nestedChild"] != true {
		t.Fatalf("grandchild hand-back = %v, want nestedChild", detail)
	}
	if detail := read("child"); detail["nestedChild"] != nil {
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

// Every row a grandchild files under its parent child's launch is marked
// nestedChild, so the chat never reads it as that child working again.
func TestGrokGrandchildRowsAreMarkedNested(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	conv.announced = map[string]*announcedChild{
		"child":      {launch: "call_x", turn: "turn-1", run: "at1.child", finished: true},
		"grandchild": {launch: "call_x", parent: "child", turn: "turn-1", run: "at1.grandchild"},
	}
	detailOf := func() map[string]any {
		t.Helper()
		var detail map[string]any
		_ = json.Unmarshal(nextEvent(t, conv.events).Detail, &detail)
		return detail
	}
	conv.routeAnnouncedChild(acpsdk.SessionNotification{SessionId: "grandchild", Update: acpsdk.StartToolCall("t1", "Read file",
		acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))})
	if detail := detailOf(); detail["nestedChild"] != true || detail["parentProviderItemId"] != conv.providerItemID("call_x") {
		t.Fatalf("grandchild step = %v, want it nested under call_x", detail)
	}
	conv.routeAnnouncedChild(acpsdk.SessionNotification{SessionId: "grandchild", Update: acpsdk.UpdateAgentMessageText("Looking.")})
	if detail := detailOf(); detail["nestedChild"] != true {
		t.Fatalf("grandchild message = %v, want nestedChild", detail)
	}
	conv.routeAnnouncedChild(acpsdk.SessionNotification{SessionId: "child", Update: acpsdk.UpdateAgentMessageText("Mine.")})
	if detail := detailOf(); detail["nestedChild"] != nil {
		t.Fatalf("child message = %v, must not be nested", detail)
	}
}

// A finish names its attempt: one for a run a resume replaced must not end the
// run in progress or file its report there.
func TestGrokFinishOfAReplacedRunIsIgnored(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	conv.announced = map[string]*announcedChild{"child": {launch: "call_x", turn: "turn-1", run: "at2.child"}}
	encoded, _ := json.Marshal(grokFinished("parent", "child", "completed", "old report")["params"])
	if !conv.announcedSubagentNotification(encoded) {
		t.Fatal("not handled")
	}
	if len(conv.events) != 0 || conv.announced["child"].finished {
		t.Fatal("a finish for attempt at1 must leave run at2 open")
	}
}

// A resume before the run finished ends the tools that run left open, as a
// finish would.
func TestGrokResumeSettlesTheReplacedRunsTools(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	conv.announced = map[string]*announcedChild{"child": {
		launch: "call_a", turn: "turn-1", run: "at1.child",
		tools: map[string]*toolState{"t1": {id: "t1", title: "Run tests", status: acpsdk.ToolCallStatusInProgress}},
	}}
	tool := newToolStateFromCall(grokSpawnCall("call_b", "Again").ToolCall)
	conv.tools["call_b"] = tool
	conv.noteAnnouncedLaunch(tool, "turn-1")
	resumed := grokSpawned("parent", "child", "Again")
	resumed["params"].(map[string]any)["update"].(map[string]any)["attempt_id"] = "at2.child"
	encoded, _ := json.Marshal(resumed["params"])
	conv.announcedSubagentNotification(encoded)
	if open := nextEvent(t, conv.events); open.ActivityStatus != domain.ActivityStatusCancelled ||
		open.ProviderItemID != conv.providerItemID("subagent-tool:"+lengthPrefixedTuple("child", "t1")) {
		t.Fatalf("open tool = %+v, want it cancelled", open)
	}
	if ended := nextEvent(t, conv.events); ended.Summary != announcedRunTool || ended.ActivityStatus != domain.ActivityStatusCancelled {
		t.Fatalf("then = %+v, want the replaced run stopped", ended)
	}
	if opened := nextEvent(t, conv.events); opened.Kind != ports.ChatEventActivityStarted {
		t.Fatalf("then = %+v, want the new run", opened)
	}
}

// A result names a subagent by its whole id: child-1 is not child-10.
func TestGrokLaunchResultNamesTheWholeID(t *testing.T) {
	tool := &toolState{rawOutput: map[string]any{"text": "Subagent started in background.\nsubagent_id: child-10\n"}}
	if launchResultNames(tool, "child-1") {
		t.Fatal("child-10 must not name child-1")
	}
	if !launchResultNames(tool, "child-10") {
		t.Fatal("the result names child-10")
	}
	foreground := &toolState{rawOutput: map[string]any{"type": "SubagentCompleted", "subagent_id": "child-1"}}
	if !launchResultNames(foreground, "child-1") {
		t.Fatal("a foreground result names child-1")
	}
}

// With every slot live, an announcement leaves its launch unclaimed for a
// later one; a finished child announcing a grandchild is kept, so the
// grandchild's finish still finds it.
func TestGrokFullChildListClaimsNothing(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	conv.announced = map[string]*announcedChild{}
	for i := range maxAnnouncedChildren {
		conv.announced[fmt.Sprintf("live-%d", i)] = &announcedChild{launch: "call_old", turn: "turn-1"}
	}
	tool := newToolStateFromCall(grokSpawnCall("call_new", "New work").ToolCall)
	conv.tools["call_new"] = tool
	conv.noteAnnouncedLaunch(tool, "turn-1")
	encoded, _ := json.Marshal(grokSpawned("parent", "new", "New work")["params"])
	conv.announcedSubagentNotification(encoded)
	if conv.announced["new"] != nil || conv.announcedLaunches[0].claimed {
		t.Fatal("with no room, the launch must stay unclaimed")
	}

	for i := range maxAnnouncedChildren {
		conv.announced[fmt.Sprintf("live-%d", i)].finished = true
	}
	encoded, _ = json.Marshal(grokSpawned("live-0", "grandchild", "Look closer")["params"])
	conv.announcedSubagentNotification(encoded)
	if conv.announced["grandchild"] == nil || conv.announced["live-0"] == nil {
		t.Fatal("the announcing child must be kept for its grandchild's finish")
	}
}

// A daemon restart that reattaches to the live persistent host starts a new
// conversation while Grok's child keeps working. The host keeps the children
// the old conversation knew, so the child's run reads as running again, and
// its later work, its report and its run's end still file under its launch.
func TestGrokChildSurvivesALiveReconnect(t *testing.T) {
	before := announcedTestConversation("turn-1", 8)
	before.providerScopeID, before.sessionID = "scope", "provider-session"
	kept := make(chan any, 8)
	before.rememberAnnouncedSubagents(func(_ context.Context, params any) error {
		kept <- params
		return nil
	})
	launch := newToolStateFromCall(grokSpawnCall("call_a", "Read the docs").ToolCall)
	before.tools["call_a"] = launch
	before.noteAnnouncedLaunch(launch, "turn-1")
	spawned, _ := json.Marshal(grokSpawned("provider-session", "child-a", "Read the docs")["params"])
	before.announcedSubagentNotification(spawned)
	opened := nextEvent(t, before.events)
	var params any
	select {
	case params = <-kept:
	case <-time.After(2 * time.Second):
		t.Fatal("the announced child was not handed to the host")
	}
	close(before.closing)
	encoded, _ := json.Marshal(params)
	var sent struct {
		SessionID string          `json:"sessionId"`
		State     json.RawMessage `json:"state"`
	}
	if err := json.Unmarshal(encoded, &sent); err != nil || sent.SessionID != "provider-session" || !strings.Contains(string(sent.State), `"child-a"`) {
		t.Fatalf("kept = %s (%v); want the child for the live session", encoded, err)
	}

	// The daemon restarts and reattaches; the host hands the children back.
	initialize, _ := json.Marshal(acpsdk.InitializeResponse{ProtocolVersion: acpsdk.ProtocolVersionNumber})
	session, _ := json.Marshal(acpsdk.NewSessionResponse{SessionId: "provider-session"})
	daemon, host := net.Pipe()
	t.Cleanup(func() { _ = host.Close() })
	toHost := make(chan string, 16)
	go func() {
		reader := bufio.NewReader(host)
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			toHost <- line
		}
	}()
	driver := New(Config{
		Harness:            domain.HarnessGrok,
		Capabilities:       ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityResume: true},
		Launch:             func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		AnnouncedSubagents: &AnnouncedSubagents{Launch: grokLikeLaunch, Notifications: []string{grokNotification}},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: daemon, Stdout: daemon, Reconnected: true,
			ACPState: &persistenthost.ACPState{
				InitializeResult: initialize, SessionResult: session, SessionID: "provider-session",
				KeepsClientState: true, ClientState: sent.State,
			},
		}, nil
	}
	resumed, err := driver.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-session", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		ProviderConversationID: "provider-session", ProviderScopeID: "scope",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	t.Cleanup(func() { _ = resumed.Close() })
	after := resumed.(*conversation)
	if err := after.ActivateLiveReconnect(context.Background(), ""); err != nil {
		t.Fatalf("ActivateLiveReconnect: %v", err)
	}

	// The run the controller's start failed reads as running again.
	reopened := collectUntil(t, after.Events(), func(e ports.ChatEvent) bool { return e.Summary == announcedRunTool })
	if run := reopened[len(reopened)-1]; run.Kind != ports.ChatEventActivityStarted || run.ActivityStatus != domain.ActivityStatusRunning ||
		run.ProviderItemID != opened.ProviderItemID || run.ProviderTurnID != "" {
		t.Fatalf("reopened run = %+v; want %q running again, on no turn", run, opened.ProviderItemID)
	}
	if ok, err := after.CanHibernate(context.Background()); err != nil || ok {
		t.Fatalf("CanHibernate with the restored run open = %v, %v; want false", ok, err)
	}

	write := func(frame any) {
		t.Helper()
		line, _ := json.Marshal(frame)
		if _, err := host.Write(append(line, '\n')); err != nil {
			t.Fatalf("write frame: %v", err)
		}
	}
	write(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
		"sessionId": "child-a",
		"update":    map[string]any{"sessionUpdate": "tool_call", "toolCallId": "call_9", "title": "List directory", "kind": "read", "status": "completed"},
	}})
	write(grokFinished("provider-session", "child-a", "completed", "Only README.md."))
	late := collectUntil(t, after.Events(), func(e ports.ChatEvent) bool { return e.Summary == announcedHandbackTool })
	launchItem := after.providerItemID("call_a")
	var step, ended, handback ports.ChatEvent
	for _, e := range late {
		switch e.Summary {
		case "List directory":
			step = e
		case announcedRunTool:
			ended = e
		case announcedHandbackTool:
			handback = e
		}
	}
	detailOf := func(e ports.ChatEvent) map[string]any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		return detail
	}
	if step.ProviderTurnID != "turn-1" || detailOf(step)["parentProviderItemId"] != launchItem {
		t.Fatalf("step = %+v %v; want it under the launch, on the turn that launched it", step, detailOf(step))
	}
	if ended.ProviderItemID != opened.ProviderItemID || ended.ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("run end = %+v; want the run that opened before the restart, completed", ended)
	}
	input, _ := detailOf(handback)["input"].(map[string]any)
	if handback.ProviderTurnID != "turn-1" || detailOf(handback)["parentProviderItemId"] != launchItem || input["message"] != "Only README.md." {
		t.Fatalf("hand-back = %+v %v; want the child's report under its launch", handback, detailOf(handback))
	}
	if ok, err := after.CanHibernate(context.Background()); err != nil || !ok {
		t.Fatalf("CanHibernate once the child finished = %v, %v; want true", ok, err)
	}
	// The reattached conversation keeps the host up to date in turn.
	deadline := time.After(2 * time.Second)
	for {
		select {
		case line := <-toHost:
			if strings.Contains(line, persistenthost.ACPClientStateMethod) {
				return
			}
		case <-deadline:
			t.Fatal("the reattached conversation did not hand the finished child to the host")
		}
	}
}

// The frames below follow kimchi 1.47's ACP projection (src/modes/acp/subagents.ts):
// an Agent tool call naming no tool, subagent_update announcing the child and
// its state on the parent's session, the directed prompt as session_message
// frames, and a {type: "session"} link on the launch's content.

func kimchiLikeLaunch(call AnnouncedCall) (AnnouncedLaunch, bool) {
	input, _ := call.RawInput.(map[string]any)
	prompt, ok := input["prompt"].(string)
	if _, typed := input["subagent_type"].(string); !ok || !typed {
		return AnnouncedLaunch{}, false
	}
	description, _ := input["description"].(string)
	background, _ := input["run_in_background"].(bool)
	return AnnouncedLaunch{ToolName: "Task", Title: description, Prompt: prompt, Foreground: !background}, true
}

func kimchiAgentCall(id, description string) acpsdk.SessionUpdate {
	return acpsdk.StartToolCall(acpsdk.ToolCallId(id), description, acpsdk.WithStartKind(acpsdk.ToolKindThink),
		acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress),
		acpsdk.WithStartRawInput(map[string]any{"prompt": "Do: " + description, "description": description, "subagent_type": "general-purpose"}))
}

func kimchiUpdate(session string, update map[string]any) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{"sessionId": session, "update": update}}
}

func kimchiAnnounced(parent, child, description string) map[string]any {
	return kimchiUpdate(parent, map[string]any{
		"sessionUpdate": "subagent_update", "sessionId": child, "title": description, "description": description,
		"cwd": "/work", "additionalDirectories": []any{}, "capabilities": map[string]any{"cancel": map[string]any{}},
		"state": map[string]any{"state": "running"},
	})
}

func kimchiState(parent, child string, state map[string]any) map[string]any {
	return kimchiUpdate(parent, map[string]any{"sessionUpdate": "subagent_update", "sessionId": child, "state": state})
}

func TestKimchiSubagentFilesUnderItsLaunch(t *testing.T) {
	agent := &fakeAgent{}
	spawn, raw := rawSpawn(agent)
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		parent := string(params.SessionId)
		child := func(update acpsdk.SessionUpdate) {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: "child-k", Update: update}); err != nil {
				t.Errorf("child session/update: %v", err)
			}
		}
		if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: kimchiAgentCall("call_k", "Read the docs")}); err != nil {
			t.Errorf("session/update: %v", err)
		}
		raw(t, kimchiAnnounced(parent, "child-k", "Read the docs"))
		raw(t, kimchiUpdate(parent, map[string]any{
			"sessionUpdate": "session_message", "messageId": "ksp.1", "senderSessionId": parent,
			"recipientSessionId": "child-k", "recipientMessageId": "ksc.1",
			"content": []any{map[string]any{"type": "text", "text": "Do: Read the docs"}},
		}))
		raw(t, kimchiUpdate("child-k", map[string]any{
			"sessionUpdate": "session_message_chunk", "messageId": "ksc.1",
			"content": map[string]any{"type": "text", "text": "Do: Read the docs"},
		}))
		child(acpsdk.StartToolCall("call_r", "README.md", acpsdk.WithStartKind(acpsdk.ToolKindRead),
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
		child(acpsdk.UpdateToolCall("call_r", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
		child(acpsdk.UpdateAgentMessageText("The docs cover setup."))
		raw(t, kimchiState(parent, "child-k", map[string]any{"state": "idle", "stopReason": "end_turn"}))
		raw(t, kimchiUpdate(parent, map[string]any{
			"sessionUpdate": "tool_call_update", "toolCallId": "call_k", "status": "completed",
			"content": []any{
				map[string]any{"type": "content", "content": map[string]any{"type": "text", "text": "The docs cover setup."}},
				map[string]any{"type": "session", "sessionId": "child-k"},
			},
		}))
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:            domain.HarnessKimchi,
		Capabilities:       ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:              func(context.Context) error { return nil },
		Launch:             func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		AnnouncedSubagents: &AnnouncedSubagents{Launch: kimchiLikeLaunch, SessionUpdates: true},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(spawn)
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "Read the docs with a subagent.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	turn := seen[len(seen)-1].ProviderTurnID
	launchItem := conv.providerItemID("call_k")
	detailOf := func(e ports.ChatEvent) map[string]any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		return detail
	}
	var launched, step, response, handback ports.ChatEvent
	var runs []ports.ChatEvent
	for _, e := range seen {
		switch {
		case e.ProviderItemID == launchItem && e.Kind == ports.ChatEventActivityCompleted:
			launched = e
		case e.Summary == "README.md" && e.Kind == ports.ChatEventActivityCompleted:
			step = e
		case e.Summary == announcedResponseSummary:
			response = e
		case e.Summary == announcedHandbackTool:
			handback = e
		case e.Summary == announcedRunTool:
			runs = append(runs, e)
		case strings.Contains(e.Text, "Do: Read the docs"):
			t.Fatalf("the prompt handed to the child must not reach the parent's timeline: %+v", e)
		}
	}
	// The launch's last update carried a session link beside the child's
	// result; with the link the SDK cannot encode, the result would be lost.
	if detail := detailOf(launched); launched.ActivityStatus != domain.ActivityStatusCompleted ||
		detail["providerToolName"] != "Task" || detail["background"] != nil ||
		!strings.Contains(string(launched.Detail), "The docs cover setup.") || strings.Contains(string(launched.Detail), "child-k") {
		t.Fatalf("launch = %+v %s; want a completed foreground Task launch with the child's result", launched, launched.Detail)
	}
	for name, e := range map[string]ports.ChatEvent{"step": step, "response": response, "hand-back": handback} {
		if detailOf(e)["parentProviderItemId"] != launchItem || e.ProviderTurnID != turn {
			t.Fatalf("%s = %+v %v; want it under the launch, on its turn", name, e, detailOf(e))
		}
	}
	input, _ := detailOf(handback)["input"].(map[string]any)
	if handback.ActivityStatus != domain.ActivityStatusCompleted || input["message"] != "The docs cover setup." {
		t.Fatalf("hand-back = %+v %v; want what the child said last", handback, input)
	}
	if len(runs) != 2 || runs[0].Kind != ports.ChatEventActivityStarted || runs[1].ActivityStatus != domain.ActivityStatusCompleted ||
		runs[0].ProviderItemID != runs[1].ProviderItemID {
		t.Fatalf("runs = %+v; want one run opened and completed", runs)
	}
}

func TestKimchiSubagentStatesEndAndReopenItsRun(t *testing.T) {
	conv := announcedTestConversation("turn-1", 8)
	conv.announcedSubagents = &AnnouncedSubagents{Launch: kimchiLikeLaunch, SessionUpdates: true}
	tool := newToolStateFromCall(kimchiAgentCall("call_k", "Read the docs").ToolCall)
	conv.tools["call_k"] = tool
	conv.noteAnnouncedLaunch(tool, "turn-1")
	frame := func(f map[string]any) {
		t.Helper()
		encoded, _ := json.Marshal(f["params"])
		if _, consumed := conv.sessionSubagentFrame(encoded); !consumed {
			t.Fatalf("not consumed: %s", encoded)
		}
	}
	report := func(e ports.ChatEvent) any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		input, _ := detail["input"].(map[string]any)
		return input["message"]
	}

	// Another session's child, and a state for a child never announced, file
	// nothing.
	frame(kimchiAnnounced("elsewhere", "child-x", "Read the docs"))
	frame(kimchiState("parent", "child-y", map[string]any{"state": "idle", "stopReason": "end_turn"}))
	frame(kimchiAnnounced("parent", "child-k", "Read the docs"))
	first := nextEvent(t, conv.events)
	if first.Summary != announcedRunTool || first.Kind != ports.ChatEventActivityStarted {
		t.Fatalf("announcement = %+v; want the child's run opened", first)
	}
	frame(kimchiState("parent", "child-k", map[string]any{"state": "requires_action"}))
	// A directed chunk whose content is one item, not a list, is dropped too.
	frame(kimchiUpdate("parent", map[string]any{
		"sessionUpdate": "session_message_chunk", "content": map[string]any{"type": "text", "text": "Do: Read the docs"},
	}))
	// Cancelled after it started talking, it reports the cancel, not its
	// unfinished words.
	conv.routeAnnouncedChild(acpsdk.SessionNotification{SessionId: "child-k", Update: acpsdk.UpdateAgentMessageText("Reading the setup page")})
	if said := nextEvent(t, conv.events); said.Summary != announcedResponseSummary {
		t.Fatalf("child message = %+v", said)
	}
	frame(kimchiState("parent", "child-k", map[string]any{"state": "idle", "stopReason": "cancelled"}))
	if ended := nextEvent(t, conv.events); ended.ProviderItemID != first.ProviderItemID || ended.ActivityStatus != domain.ActivityStatusCancelled {
		t.Fatalf("run end = %+v; want the run stopped", ended)
	}
	if handback := nextEvent(t, conv.events); handback.ActivityStatus != domain.ActivityStatusCancelled || report(handback) != "The subagent was cancelled." {
		t.Fatalf("hand-back = %+v %v", handback, report(handback))
	}
	if len(conv.events) != 0 {
		t.Fatalf("unexpected event: %+v", nextEvent(t, conv.events))
	}

	// Prompted again, it runs again under the same launch, in a run of its own.
	frame(kimchiState("parent", "child-k", map[string]any{"state": "running"}))
	second := nextEvent(t, conv.events)
	if second.Kind != ports.ChatEventActivityStarted || second.ProviderItemID == first.ProviderItemID {
		t.Fatalf("second run = %+v; want a new run", second)
	}
	frame(kimchiState("parent", "child-k", map[string]any{
		"state": "idle", "stopReason": "error", "error": map[string]any{"code": "subagent_aborted", "message": "Hit the turn limit."},
	}))
	if ended := nextEvent(t, conv.events); ended.ProviderItemID != second.ProviderItemID || ended.ActivityStatus != domain.ActivityStatusFailed {
		t.Fatalf("second run end = %+v; want it failed", ended)
	}
	if handback := nextEvent(t, conv.events); handback.ActivityStatus != domain.ActivityStatusFailed || report(handback) != "Hit the turn limit." {
		t.Fatalf("hand-back = %+v %v; want the error as the report", handback, report(handback))
	}
}

func TestInitializeAdvertisesCapabilitiesTheSDKCannotCarry(t *testing.T) {
	var sent strings.Builder
	transport, writer, _ := newLegacyACPTransport(nopWriteCloser{&sent})
	transport.advertiseClientCapability("subagents", map[string]any{})
	transport.advertiseClientCapability("session", map[string]any{"compaction": map[string]any{}})
	request := func(method string, params any) {
		t.Helper()
		encoded, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
		if _, err := writer.Write(append(encoded, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	request("session/new", map[string]any{"cwd": "/work"})
	request("initialize", acpsdk.InitializeRequest{ProtocolVersion: acpsdk.ProtocolVersionNumber, ClientCapabilities: acpsdk.ClientCapabilities{
		Meta: map[string]any{"subagents": true}, PlanCapabilities: &acpsdk.PlanCapabilities{},
	}})
	request("initialize", acpsdk.InitializeRequest{ProtocolVersion: acpsdk.ProtocolVersionNumber})
	lines := strings.Split(strings.TrimSpace(sent.String()), "\n")
	capabilitiesOf := func(line string) map[string]any {
		var frame struct {
			Params struct {
				ClientCapabilities map[string]any `json:"clientCapabilities"`
			} `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &frame); err != nil {
			t.Fatal(err)
		}
		return frame.Params.ClientCapabilities
	}
	if len(lines) != 3 || strings.Contains(lines[0], "subagents") {
		t.Fatalf("sent = %q; want the other request untouched", lines)
	}
	first := capabilitiesOf(lines[1])
	if subagents, ok := first["subagents"].(map[string]any); !ok || len(subagents) != 0 ||
		first["_meta"].(map[string]any)["subagents"] != true || first["planCapabilities"] == nil {
		t.Fatalf("initialize capabilities = %v; want subagents {} beside the SDK's own", first)
	}
	if nestedMap(nestedMap(first, "session"), "compaction") == nil {
		t.Fatalf("initialize capabilities = %v; want session.compaction beside the SDK's own", first)
	}
	if _, again := capabilitiesOf(lines[2])["subagents"]; again {
		t.Fatal("the capability goes on the conversation's one initialize only")
	}
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

// A child an agent names only in its background launch's result, as Droid's
// Task does, works under the launch after the launch completes, until the
// agent's record of it says it ended. A foreground launch's completion and a
// refused launch end there, and an earlier foreground launch whose result names
// the same child does not take the background launch's run.
func TestLaunchNamedChildWorksUntilItsRecordedEnd(t *testing.T) {
	agent := &fakeAgent{}
	spawn, _ := rawSpawn(agent)
	var endsMu sync.Mutex
	ends := map[string][2]string{}
	recordEnd := func(child, launch, status, report string) {
		endsMu.Lock()
		defer endsMu.Unlock()
		ends[child+" "+launch] = [2]string{status, report}
	}
	launch := func(id, description string, input map[string]any) acpsdk.SessionUpdate {
		input["prompt"], input["description"], input["subagent_type"] = "Do: "+description, description, "worker"
		return acpsdk.StartToolCall(acpsdk.ToolCallId(id), description, acpsdk.WithStartRawInput(input))
	}
	launched := func(id string, status acpsdk.ToolCallStatus, text string) acpsdk.SessionUpdate {
		return acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), acpsdk.WithUpdateStatus(status),
			acpsdk.WithUpdateRawOutput(map[string]any{"text": text}))
	}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, update := range []acpsdk.SessionUpdate{
			launch("call_fg_named", "Look around", map[string]any{"await": true}),
			launched("call_fg_named", acpsdk.ToolCallStatusCompleted, "session_id: child-1\nUse this report as the subagent's answer.\nLOOKED"),
			launch("call_bg", "Sleep then echo", map[string]any{}),
			launched("call_bg", acpsdk.ToolCallStatusCompleted, "Task launched in background.\ntask_id: child-1\nsession_id: child-1"),
			launch("call_stopped", "Watch the logs", map[string]any{}),
			launched("call_stopped", acpsdk.ToolCallStatusCompleted, "Task launched in background.\ntask_id: child-2\nsession_id: child-2"),
			launch("call_fg", "Read the README", map[string]any{"await": true}),
			launched("call_fg", acpsdk.ToolCallStatusCompleted, ""),
			launch("call_refused", "Delete the repo", map[string]any{}),
			launched("call_refused", acpsdk.ToolCallStatusFailed, "Error: permission denied"),
			acpsdk.UpdateAgentMessageText("launched"),
		} {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				t.Errorf("session/update: %v", err)
			}
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	const backgroundLaunch = "Task launched in background."
	driver := New(Config{
		Harness:      domain.HarnessDroid,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		AnnouncedSubagents: &AnnouncedSubagents{
			Launch: func(call AnnouncedCall) (AnnouncedLaunch, bool) {
				input, _ := call.RawInput.(map[string]any)
				prompt, _ := input["prompt"].(string)
				title, _ := input["description"].(string)
				foreground := input["await"] == true
				if output, ok := call.RawOutput.(map[string]any); ok {
					text, _ := output["text"].(string)
					foreground = !strings.HasPrefix(text, backgroundLaunch)
				}
				return AnnouncedLaunch{ToolName: "Task", Title: title, Prompt: prompt, Foreground: foreground}, prompt != ""
			},
			Started: func(call AnnouncedCall) (string, bool) {
				output, _ := call.RawOutput.(map[string]any)
				text, _ := output["text"].(string)
				_, child, found := strings.Cut(text, "task_id: ")
				child, _, _ = strings.Cut(child, "\n")
				return child, strings.HasPrefix(text, backgroundLaunch) && found
			},
			Ended: func(_ map[string]string, child, launch string) (string, string, bool) {
				endsMu.Lock()
				defer endsMu.Unlock()
				end, ok := ends[child+" "+launch]
				return end[0], end[1], ok
			},
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(spawn)
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "Launch the tasks.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	turn := seen[len(seen)-1].ProviderTurnID
	detailOf := func(e ports.ChatEvent) map[string]any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		return detail
	}
	lastOf := map[string]ports.ChatEvent{}
	runs := map[string]ports.ChatEvent{}
	for _, e := range seen {
		lastOf[e.ProviderItemID] = e
		if e.Summary == announcedRunTool {
			runs[detailOf(e)["parentProviderItemId"].(string)] = e
		}
	}
	for id, background := range map[string]bool{"call_fg_named": false, "call_bg": true, "call_stopped": true, "call_fg": false, "call_refused": false} {
		if got := detailOf(lastOf[conv.providerItemID(id)])["background"] == true; got != background {
			t.Fatalf("%s background = %v; want %v", id, got, background)
		}
	}
	if len(runs) != 2 || runs[conv.providerItemID("call_bg")].ActivityStatus != domain.ActivityStatusRunning ||
		runs[conv.providerItemID("call_stopped")].ActivityStatus != domain.ActivityStatusRunning {
		t.Fatalf("runs = %+v; want one running under each background launch, none for the foreground or refused one", runs)
	}
	if ok, err := conv.CanHibernate(context.Background()); err != nil || ok {
		t.Fatalf("CanHibernate with the children running = %v, %v; want false", ok, err)
	}

	recordEnd("child-1", "call_bg", "completed", "CHILD_DONE")
	recordEnd("child-2", "call_stopped", "cancelled", "")
	handbacks := map[string]ports.ChatEvent{}
	ended := map[string]ports.ChatEvent{}
	collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		switch e.Summary {
		case announcedHandbackTool:
			handbacks[detailOf(e)["parentProviderItemId"].(string)] = e
		case announcedRunTool:
			ended[detailOf(e)["parentProviderItemId"].(string)] = e
		}
		return len(handbacks) == 2
	})
	for id, want := range map[string]struct {
		status  domain.ActivityStatus
		message string
	}{
		"call_bg":      {domain.ActivityStatusCompleted, "CHILD_DONE"},
		"call_stopped": {domain.ActivityStatusCancelled, "The subagent cancelled."},
	} {
		item := conv.providerItemID(id)
		handback := handbacks[item]
		input, _ := detailOf(handback)["input"].(map[string]any)
		if handback.ActivityStatus != want.status || input["message"] != want.message || handback.ProviderTurnID != turn {
			t.Fatalf("%s hand-back = %+v %v; want %s %q on the launching turn", id, handback, input, want.status, want.message)
		}
		if run := ended[item]; run.ProviderItemID != runs[item].ProviderItemID || run.ActivityStatus != want.status {
			t.Fatalf("%s run end = %+v; want the run that opened, %s", id, run, want.status)
		}
	}
	if ok, err := conv.CanHibernate(context.Background()); err != nil || !ok {
		t.Fatalf("CanHibernate once the children ended = %v, %v; want true", ok, err)
	}
}

// namedChildConversation follows child-1, which background launch call_bg
// named on turn-1, reading the agent's record of it through ended.
func namedChildConversation(ended func() (status, report string, ok bool)) *conversation {
	c := namedChildAgentConversation(ended)
	c.mu.Lock()
	c.registerAnnouncedChildLocked("child-1", "parent", nil, "call_bg", "child-1", "Sleep", "call_bg")
	c.mu.Unlock()
	return c
}

// namedChildAgentConversation is a conversation with an agent that names its
// children as namedChildConversation's does, following none yet.
func namedChildAgentConversation(ended func() (status, report string, ok bool)) *conversation {
	return &conversation{
		sessionID: "parent", activeTurn: "turn-1",
		events: make(chan ports.ChatEvent, 64), closing: make(chan struct{}),
		log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		announcedSubagents: &AnnouncedSubagents{
			Launch: func(AnnouncedCall) (AnnouncedLaunch, bool) {
				return AnnouncedLaunch{ToolName: "Task", Title: "Sleep"}, true
			},
			Started: func(AnnouncedCall) (string, bool) { return "child-1", true },
			Ended:   func(map[string]string, string, string) (string, string, bool) { return ended() },
		},
		announcedLaunches: []*announcedLaunch{{id: "call_bg", turn: "turn-1", tool: &toolState{id: "call_bg"}}},
	}
}

// A named child the agent's record says still runs keeps the conversation
// awake past the quiet a background task may otherwise keep it awake for, up to
// announcedRecordedRunFor. A record that cannot be read proves nothing.
func TestRecordedRunningChildKeepsConversationAwakeForABoundedTime(t *testing.T) {
	var mu sync.Mutex
	recorded := false
	c := namedChildConversation(func() (string, string, bool) {
		mu.Lock()
		defer mu.Unlock()
		return "", "", recorded
	})
	quiet := func() {
		// The child has said nothing for longer than a quiet run may last.
		c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: announcedTaskID("child-1"), RunID: "call_bg", State: "running"},
			time.Now().Add(-2*staleBackgroundTask))
	}
	canHibernate := func() bool {
		ok, err := c.CanHibernate(context.Background())
		if err != nil {
			t.Fatalf("CanHibernate: %v", err)
		}
		return ok
	}

	quiet()
	if !c.finishEndedNamedChildren() || !canHibernate() {
		t.Fatal("an unread record kept the quiet child's run fresh; want it to prove nothing")
	}
	mu.Lock()
	recorded = true
	mu.Unlock()
	if !c.finishEndedNamedChildren() || canHibernate() {
		t.Fatal("CanHibernate = true while the record says the child runs; want false")
	}
	quiet()
	c.mu.Lock()
	c.announced["child-1"].started = time.Now().Add(-announcedRecordedRunFor)
	c.mu.Unlock()
	if !c.finishEndedNamedChildren() || !canHibernate() {
		t.Fatalf("CanHibernate = false for a run recorded as running past %v; want true", announcedRecordedRunFor)
	}
}

// The persistent host keeps the end of a named child's run that the agent's
// record gave for announcedResendFor after its hand-back goes out, whatever
// becomes of the child: a later run of it or its reclaim does not drop the end.
// A controller that reattaches in that time sends the end again under the same
// items, without reopening the run, so a daemon that stopped before it saved
// the hand-back still gets it. While the record cannot be read the end waits,
// and the conversation does not hibernate. An older end is neither kept nor
// sent again.
func TestNamedChildEndIsSentAgainAfterReattaching(t *testing.T) {
	var mu sync.Mutex
	readable := true
	ended := func() (string, string, bool) {
		mu.Lock()
		defer mu.Unlock()
		return "completed", "CHILD_DONE", readable
	}
	drain := func(c *conversation) []string {
		var sent []string
		for len(c.events) > 0 {
			e := <-c.events
			sent = append(sent, fmt.Sprintf("%s %s %s %s %s", e.Summary, e.ProviderItemID, e.ProviderTurnID, e.ActivityStatus, e.Detail))
		}
		return sent
	}
	remembered := func(c *conversation) rememberedClientState {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.rememberedAnnouncedLocked()
	}
	canHibernate := func(c *conversation) bool {
		ok, err := c.CanHibernate(context.Background())
		if err != nil {
			t.Fatalf("CanHibernate: %v", err)
		}
		return ok
	}
	reattach := func(kept rememberedClientState) (*conversation, []string) {
		raw, err := json.Marshal(kept)
		if err != nil {
			t.Fatal(err)
		}
		c := namedChildAgentConversation(ended)
		c.restoreAnnouncedSubagents(raw)
		c.finishEndedNamedChildren()
		return c, drain(c)
	}

	c := namedChildConversation(ended)
	if c.finishEndedNamedChildren() {
		t.Fatal("finishEndedNamedChildren reports an end still to come; want none")
	}
	first := drain(c)
	if len(first) != 2 || !strings.HasPrefix(first[0], announcedRunTool+" ") || !strings.HasPrefix(first[1], announcedHandbackTool+" ") {
		t.Fatalf("sent = %q; want the run's end and its hand-back", first)
	}
	// The child runs again from a later launch, which another reclaim of
	// finished children would not drop, and its first run's end stays kept.
	c.mu.Lock()
	c.announcedLaunches = append(c.announcedLaunches, &announcedLaunch{id: "call_again", turn: "turn-2", tool: &toolState{id: "call_again"}})
	c.registerAnnouncedChildLocked("child-1", "parent", nil, "call_again", "child-1", "Sleep", "call_again")
	c.mu.Unlock()
	afterResume := remembered(c)
	c.mu.Lock()
	c.announced["child-1"].finished = true
	c.reclaimFinishedChildrenLocked("")
	c.mu.Unlock()
	afterReclaim := remembered(c)
	for name, kept := range map[string]rememberedClientState{"a later run": afterResume, "the reclaim": afterReclaim} {
		if len(kept.AnnouncedEnds) != 1 || kept.AnnouncedEnds[0].Run != "call_bg" || kept.AnnouncedEnds[0].Turn != "turn-1" {
			t.Fatalf("ends remembered after %s = %+v; want call_bg's on turn-1", name, kept.AnnouncedEnds)
		}
	}
	if len(afterReclaim.AnnouncedSubagents) != 0 {
		t.Fatalf("children remembered after the reclaim = %+v; want none", afterReclaim.AnnouncedSubagents)
	}

	reattached, again := reattach(afterReclaim)
	if strings.Join(again, "\n") != strings.Join(first, "\n") {
		t.Fatalf("sent after reattaching = %q; want %q again", again, first)
	}
	if len(reattached.restoredRuns) != 0 || !canHibernate(reattached) {
		t.Fatalf("restored runs = %v, CanHibernate = false after sending the end again; want no run reopened and true", reattached.restoredRuns)
	}
	if kept := remembered(reattached); len(kept.AnnouncedEnds) != 1 {
		t.Fatalf("ends remembered after sending again = %+v; want it kept for another reattach", kept.AnnouncedEnds)
	}
	// The host replays the ended run's launch: it starts nothing. A new launch
	// of the same child starts a new run.
	defer close(reattached.closing)
	reattached.startNamedChild(&toolState{id: "call_bg", status: acpsdk.ToolCallStatusCompleted})
	if sent := drain(reattached); len(sent) != 0 || reattached.announced["child-1"] != nil {
		t.Fatalf("replayed launch sent %q and followed %+v; want nothing", sent, reattached.announced["child-1"])
	}
	reattached.announcedLaunches = append(reattached.announcedLaunches, &announcedLaunch{id: "call_new", turn: "turn-3", tool: &toolState{id: "call_new"}})
	reattached.startNamedChild(&toolState{id: "call_new", status: acpsdk.ToolCallStatusCompleted})
	if sent := drain(reattached); len(sent) != 1 || !strings.HasPrefix(sent[0], announcedRunTool+" ") || !strings.Contains(sent[0], " running ") {
		t.Fatalf("new launch sent %q; want its run opened", sent)
	}

	mu.Lock()
	readable = false
	mu.Unlock()
	unread, again := reattach(afterReclaim)
	if len(again) != 0 || canHibernate(unread) {
		t.Fatalf("with the record unread, sent %q and CanHibernate = true; want the end waiting and false", again)
	}
	mu.Lock()
	readable = true
	mu.Unlock()
	if unread.finishEndedNamedChildren() {
		t.Fatal("finishEndedNamedChildren reports an end still to come once the record reads; want none")
	}
	if sent := drain(unread); strings.Join(sent, "\n") != strings.Join(first, "\n") || !canHibernate(unread) {
		t.Fatalf("once the record reads, sent %q; want %q again and CanHibernate true", sent, first)
	}

	afterReclaim.AnnouncedEnds[0].At = time.Now().Add(-announcedResendFor)
	if _, again := reattach(afterReclaim); len(again) != 0 {
		t.Fatalf("sent after reattaching past %v = %q; want nothing", announcedResendFor, again)
	}
	c.mu.Lock()
	c.announcedEnds[0].At = afterReclaim.AnnouncedEnds[0].At
	c.mu.Unlock()
	if kept := remembered(c); len(kept.AnnouncedEnds) != 0 {
		t.Fatalf("ends remembered past %v = %+v; want none", announcedResendFor, kept.AnnouncedEnds)
	}
}

// A restored end keeps the conversation awake while its record is being read,
// and after a read that fails, until it is sent.
func TestRestoredEndKeepsConversationAwakeWhileItIsRead(t *testing.T) {
	reading, release := make(chan struct{}), make(chan struct{})
	c := namedChildAgentConversation(func() (string, string, bool) {
		reading <- struct{}{}
		<-release
		return "", "", false
	})
	kept, err := json.Marshal(rememberedClientState{AnnouncedEnds: []announcedEnd{
		{Session: "child-1", Launch: "call_bg", Turn: "turn-1", Run: "call_bg", At: time.Now()},
	}})
	if err != nil {
		t.Fatal(err)
	}
	c.restoreAnnouncedSubagents(kept)
	canHibernate := func() bool {
		ok, err := c.CanHibernate(context.Background())
		if err != nil {
			t.Fatalf("CanHibernate: %v", err)
		}
		return ok
	}
	pending := make(chan bool)
	go func() { pending <- c.finishEndedNamedChildren() }()
	<-reading
	if canHibernate() {
		t.Fatal("CanHibernate = true while the restored end's record is read; want false")
	}
	close(release)
	if !<-pending || canHibernate() {
		t.Fatal("after an unread record, want the end still to come and CanHibernate false")
	}
}
