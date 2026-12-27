package acp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// releasedStore hands out its updates only once released, the way a store a
// child writes after its turn has ended does.
type releasedStore struct {
	mu       sync.Mutex
	released bool
	given    bool
	saw      []FollowedLaunch
}

func (s *releasedStore) Read(_ context.Context, launches []FollowedLaunch) ([]StoredUpdate, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.saw = launches
	if !s.released || s.given {
		return nil, nil
	}
	s.given = true
	step := acpsdk.StartToolCall("call_12", "ls", acpsdk.WithStartKind(acpsdk.ToolKindExecute), acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))
	done := acpsdk.UpdateToolCall("call_12", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted))
	said := acpsdk.UpdateAgentMessageText("Only README.md.")
	messageID := "m4"
	said.AgentMessageChunk.MessageId = &messageID
	return []StoredUpdate{
		{Launch: "call_6", Child: "sa-0-a", Update: &step},
		{Launch: "call_6", Child: "sa-0-a", Update: &done},
		{Launch: "call_6", Child: "sa-0-a", Update: &said},
		{Launch: "call_6", Child: "sa-0-a", End: &StoredEnd{Run: "sa-0-a", Status: domain.ActivityStatusCompleted, Report: "Only README.md."}},
	}, []string{"call_6"}
}

func TestStoredChildFilesOnTheTurnThatLaunchedItAfterItEnds(t *testing.T) {
	storedSubagentPollEvery = 20e6
	t.Cleanup(func() { storedSubagentPollEvery = 1e9 })
	store := &releasedStore{}
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		launch := acpsdk.StartToolCall("call_6", "delegate: List the files", acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))
		finished := acpsdk.UpdateToolCall("call_6", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
			acpsdk.WithUpdateContent([]acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(`{"status": "dispatched"}`))}))
		for _, update := range []acpsdk.SessionUpdate{launch, finished} {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				t.Errorf("session/update: %v", err)
			}
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessHermes,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		StoredSubagents: &StoredSubagents{
			Launch: func(call StoredCall) (StoredLaunch, bool) {
				return StoredLaunch{ToolName: "Task", Title: "List the files", Prompt: "List the files."}, strings.HasPrefix(call.Title, "delegate")
			},
			Open: func(LaunchConfig, string) StoredSubagentReader { return store },
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "List the files with a subagent.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	turn := seen[len(seen)-1].ProviderTurnID
	launch := conv.providerItemID("call_6")
	detailOf := func(e ports.ChatEvent) map[string]any {
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		return detail
	}
	var launchDetail map[string]any
	for _, e := range seen {
		if e.ProviderItemID == launch {
			launchDetail = detailOf(e)
		}
	}
	if launchDetail["providerToolName"] != "Task" || launchDetail["background"] != true {
		t.Fatalf("launch detail = %v; want a background Task launch", launchDetail)
	}

	// The turn has ended; the child works and the store records it.
	store.mu.Lock()
	store.released = true
	store.mu.Unlock()
	late := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Summary == storedHandbackTool })
	found := map[string]ports.ChatEvent{}
	for _, e := range late {
		if e.Summary == "ls" && e.Kind == ports.ChatEventActivityCompleted || e.Summary == storedResponseSummary || e.Summary == storedHandbackTool {
			found[e.Summary] = e
		}
	}
	for _, summary := range []string{"ls", storedResponseSummary, storedHandbackTool} {
		e, ok := found[summary]
		if !ok {
			t.Fatalf("%s never filed", summary)
		}
		if detail := detailOf(e); detail["parentProviderItemId"] != launch || e.ProviderTurnID != turn {
			t.Fatalf("%s = %+v %v; want it under the launch, on the turn that launched it", summary, e, detail)
		}
	}
	if input, _ := detailOf(found[storedHandbackTool])["input"].(map[string]any); input["message"] != "Only README.md." {
		t.Fatalf("report = %v", detailOf(found[storedHandbackTool]))
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.saw) != 1 || store.saw[0].Result != `{"status": "dispatched"}` {
		t.Fatalf("the reader must get the launch and its result, got %+v", store.saw)
	}
}

// scriptedStore runs each Read through its script, and records Close.
type scriptedStore struct {
	mu     sync.Mutex
	reads  [][]FollowedLaunch
	script func(n int, launches []FollowedLaunch) ([]StoredUpdate, []string)
	closed int
}

func (s *scriptedStore) Read(_ context.Context, launches []FollowedLaunch) ([]StoredUpdate, []string) {
	s.mu.Lock()
	n := len(s.reads)
	s.reads = append(s.reads, launches)
	s.mu.Unlock()
	return s.script(n, launches)
}

func (s *scriptedStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed++
	return nil
}

func storedTestConversation(store StoredSubagentReader) *conversation {
	return &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "s", events: make(chan ports.ChatEvent, 64), closing: make(chan struct{}),
		storedSubagents: &StoredSubagents{
			Launch: func(call StoredCall) (StoredLaunch, bool) {
				return StoredLaunch{ToolName: "Task"}, strings.HasPrefix(call.Title, "delegate")
			},
			Open: func(LaunchConfig, string) StoredSubagentReader { return store },
		},
	}
}

// observeDelegate observes tool as an update that sent the tool's content.
func observeDelegate(conv *conversation, tool *toolState) {
	conv.observeStoredLaunch(tool, "turn-1", tool.content)
}

func delegateTool(result string) *toolState {
	tool := &toolState{id: "call_6", title: "delegate: List the files", status: acpsdk.ToolCallStatusInProgress}
	if result != "" {
		tool.status = acpsdk.ToolCallStatusCompleted
		tool.content = []acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock(result))}
	}
	return tool
}

func TestStoredLaunchKeepsTheTurnItsActivityFiledOn(t *testing.T) {
	conv := storedTestConversation(&scriptedStore{script: func(int, []FollowedLaunch) ([]StoredUpdate, []string) { return nil, nil }})
	// The turn ended between processUpdate reading it and the launch's note.
	observeDelegate(conv, delegateTool(""))
	if state := conv.stored.launches["call_6"]; state == nil || state.turn != "turn-1" {
		t.Fatalf("launch = %+v; want it followed on turn-1", state)
	}
}

func TestStoredLaunchWhoseResultChangedDuringAReadStaysFollowed(t *testing.T) {
	storedSubagentPollEvery = 5e6
	t.Cleanup(func() { storedSubagentPollEvery = 1e9 })
	var conv *conversation
	store := &scriptedStore{}
	store.script = func(n int, launches []FollowedLaunch) ([]StoredUpdate, []string) {
		if n == 0 {
			// The launch's result changes while Read looks at the old one.
			observeDelegate(conv, delegateTool("second"))
		}
		return nil, []string{"call_6"}
	}
	conv = storedTestConversation(store)
	observeDelegate(conv, delegateTool("first"))
	deadline := time.After(2 * time.Second)
	for {
		conv.mu.Lock()
		polling := conv.stored.polling
		conv.mu.Unlock()
		if !polling {
			break
		}
		select {
		case <-deadline:
			t.Fatal("the poll never ended")
		case <-time.After(5 * time.Millisecond):
		}
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if len(store.reads) != 2 || store.reads[1][0].Result != "second" {
		t.Fatalf("reads = %+v; want a second read of the changed result", store.reads)
	}
	if store.closed != 1 {
		t.Fatalf("closed %d times; want the reader closed once nothing is followed", store.closed)
	}
}

func TestStoredUpdatesNameTheirChild(t *testing.T) {
	conv := storedTestConversation(&scriptedStore{script: func(int, []FollowedLaunch) ([]StoredUpdate, []string) { return nil, nil }})
	follower := &storedFollower{launches: map[string]*storedLaunchState{"call_6": {turn: "turn-1"}}, tools: map[string]map[string]*toolState{}}
	step := acpsdk.StartToolCall("call_12", "ls", acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))
	said := acpsdk.UpdateAgentMessageText("Hi.")
	messageID := "m1"
	said.AgentMessageChunk.MessageId = &messageID
	for _, update := range []StoredUpdate{
		{Launch: "call_6", Child: "sa-0-a", Update: &step},
		{Launch: "call_6", Child: "sa-0-b", Update: &said},
		{Launch: "call_6", Child: "sa-0-a", End: &StoredEnd{Run: "sa-0-a", Status: domain.ActivityStatusFailed, Report: "No."}},
	} {
		conv.fileStoredUpdate(follower, update)
	}
	// The updates file synchronously: whatever is missing fails, never blocks.
	filed := drainEvents(conv)
	// sa-0-a's ls was still open when it failed: it fails with it.
	want := []string{"sa-0-a", "sa-0-b", "sa-0-a", "sa-0-a"}
	if len(filed) != len(want) {
		t.Fatalf("filed %d events, want %d: %+v", len(filed), len(want), filed)
	}
	for i, e := range filed {
		detail := eventDetail(e)
		if detail["childId"] != want[i] || detail["parentProviderItemId"] != conv.providerItemID("call_6") {
			t.Fatalf("%s detail = %v; want childId %s under the launch", e.Summary, detail, want[i])
		}
	}
}

func TestStoredReplyKeepsItsCodeIndentation(t *testing.T) {
	conv := storedTestConversation(&scriptedStore{script: func(int, []FollowedLaunch) ([]StoredUpdate, []string) { return nil, nil }})
	follower := &storedFollower{launches: map[string]*storedLaunchState{"call_6": {turn: "turn-1"}}, tools: map[string]map[string]*toolState{}}
	for messageID, text := range map[string]string{"m1": "    print(42)", "m2": "  "} {
		said := acpsdk.UpdateAgentMessageText(text)
		said.AgentMessageChunk.MessageId = &messageID
		conv.fileStoredUpdate(follower, StoredUpdate{Launch: "call_6", Child: "sa-0-a", Update: &said})
	}
	filed := drainEvents(conv)
	if len(filed) != 1 || filed[0].Text != "    print(42)" {
		t.Fatalf("filed = %+v; want only the indented reply, as written", filed)
	}
}

func TestStoredLaunchResultIsWhatTheTerminalUpdateSent(t *testing.T) {
	conv := storedTestConversation(&scriptedStore{script: func(int, []FollowedLaunch) ([]StoredUpdate, []string) { return nil, nil }})
	t.Cleanup(func() { close(conv.closing) })
	// The start update's text stays on the tool; the terminal update sends its
	// dispatch only as rawOutput.
	tool := delegateTool("")
	tool.content = []acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("Delegating task: List the files"))}
	conv.observeStoredLaunch(tool, "turn-1", tool.content)
	tool.status = acpsdk.ToolCallStatusCompleted
	tool.rawOutput = `{"status": "dispatched", "subagent_ids": ["sa-0-a"]}`
	conv.observeStoredLaunch(tool, "turn-1", nil)
	conv.mu.Lock()
	got := conv.stored.launches["call_6"].result
	conv.mu.Unlock()
	if got != `{"status": "dispatched", "subagent_ids": ["sa-0-a"]}` {
		t.Fatalf("result = %q; want the terminal rawOutput, not the retained start text", got)
	}

	// A terminal update that sends the dispatch as content keeps doing so.
	other := delegateTool(`{"status": "dispatched", "subagent_ids": ["sa-0-b"]}`)
	other.id = "call_7"
	conv.observeStoredLaunch(other, "turn-1", other.content)
	conv.mu.Lock()
	got = conv.stored.launches["call_7"].result
	conv.mu.Unlock()
	if got != `{"status": "dispatched", "subagent_ids": ["sa-0-b"]}` {
		t.Fatalf("result = %q; want the terminal content", got)
	}
}

// dispatchingConversation tells launches the way Hermes's binding does: a
// start text of "Delegating N tasks" with each task's goal, then a result
// naming the children it dispatched.
func dispatchingConversation() *conversation {
	conv := storedTestConversation(&scriptedStore{script: func(int, []FollowedLaunch) ([]StoredUpdate, []string) { return nil, nil }})
	conv.storedSubagents.Launch = func(call StoredCall) (StoredLaunch, bool) {
		if !strings.HasPrefix(call.Title, "delegate") {
			return StoredLaunch{}, false
		}
		launch := StoredLaunch{ToolName: "Task", Title: "the delegation"}
		switch call.Text {
		case "Delegating 2 tasks":
			launch.Batch, launch.Tasks = true, []string{"Read A", "Read B"}
		case "dispatched a, b":
			launch.Batch, launch.Children = true, []string{"sa-a", "sa-b"}
		case "dispatched a":
			launch.Children = []string{"sa-a"}
		}
		return launch, true
	}
	return conv
}

func eventDetail(e ports.ChatEvent) map[string]any {
	var detail map[string]any
	_ = json.Unmarshal(e.Detail, &detail)
	return detail
}

func TestStoredChildRunsFromItsDispatchToItsEnd(t *testing.T) {
	conv := dispatchingConversation()
	t.Cleanup(func() { close(conv.closing) })
	tool := delegateTool("dispatched a")
	conv.observeStoredLaunch(tool, "turn-1", tool.content)
	launch := conv.providerItemID("call_6")
	opened := drainEvents(conv)
	// The run carries no turn: settling the delegation's turn, right after the
	// dispatch, would otherwise end it while the child works.
	if len(opened) != 1 || opened[0].Summary != storedRunTool || opened[0].ActivityStatus != domain.ActivityStatusRunning ||
		eventDetail(opened[0])["parentProviderItemId"] != launch || opened[0].ProviderTurnID != "" {
		t.Fatalf("opened = %+v; want one running SubagentRun under the launch, with no turn", opened)
	}
	if !conv.backgroundObserved.Active(time.Now(), time.Hour) {
		t.Fatal("an open run must keep the conversation from hibernating")
	}

	conv.mu.Lock()
	follower := conv.stored
	conv.mu.Unlock()
	conv.fileStoredUpdate(follower, StoredUpdate{Launch: "call_6", Child: "sa-a", End: &StoredEnd{Run: "sa-a", Status: domain.ActivityStatusCompleted, Report: "Done."}})
	ended := drainEvents(conv)
	if len(ended) != 2 || ended[0].ProviderItemID != opened[0].ProviderItemID || ended[0].ActivityStatus != domain.ActivityStatusCompleted ||
		ended[0].ProviderTurnID != "" || ended[1].Summary != storedHandbackTool || eventDetail(ended[1])["parentProviderItemId"] != launch {
		t.Fatalf("ended = %+v; want the run closed, then the hand-back under the launch", ended)
	}
	if conv.backgroundObserved.Active(time.Now(), time.Hour) {
		t.Fatal("an ended run must not hold the conversation awake")
	}

	// The same result seen again never reopens the run the store reported ended.
	conv.observeStoredLaunch(tool, "turn-1", tool.content)
	if again := drainEvents(conv); len(again) != 0 {
		t.Fatalf("again = %+v; want no run reopened", again)
	}
}

func TestEachChildOfABatchIsALaunchOfItsOwnAndEndsOnItsOwn(t *testing.T) {
	conv := dispatchingConversation()
	t.Cleanup(func() { close(conv.closing) })
	start := delegateTool("")
	start.content = []acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("Delegating 2 tasks"))}
	conv.observeStoredLaunch(start, "turn-1", start.content)
	detail := map[string]any{}
	conv.decorateStoredLaunch(start, detail)
	if len(detail) != 0 {
		t.Fatalf("batch detail = %v; a batch call is not a launch itself", detail)
	}
	done := delegateTool("dispatched a, b")
	conv.observeStoredLaunch(done, "turn-1", done.content)

	launches := map[string]string{}
	runs := map[string]string{}
	for _, e := range drainEvents(conv) {
		d := eventDetail(e)
		switch d["providerToolName"] {
		case "Task":
			input, _ := d["input"].(map[string]any)
			if d["background"] != true || e.ProviderTurnID != "turn-1" || d["parentProviderItemId"] != nil {
				t.Fatalf("child launch = %+v %v", e, d)
			}
			launches[input["description"].(string)] = e.ProviderItemID
		case storedRunTool:
			runs[d["parentProviderItemId"].(string)] = e.ProviderItemID
		}
	}
	if len(launches) != 2 || launches["Read A"] == "" || launches["Read B"] == "" || launches["Read A"] == launches["Read B"] {
		t.Fatalf("launches = %v; want one per child, titled by its task", launches)
	}
	if runs[launches["Read A"]] == "" || runs[launches["Read B"]] == "" {
		t.Fatalf("runs = %v; want a run under each child's launch", runs)
	}

	conv.mu.Lock()
	follower := conv.stored
	conv.mu.Unlock()
	step := acpsdk.StartToolCall("call_12", "ls", acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))
	conv.fileStoredUpdate(follower, StoredUpdate{Launch: "call_6", Child: "sa-b", Update: &step})
	conv.fileStoredUpdate(follower, StoredUpdate{Launch: "call_6", Child: "sa-a", End: &StoredEnd{Run: "sa-a", Status: domain.ActivityStatusCompleted, Report: "A."}})
	filed := drainEvents(conv)
	if len(filed) != 3 {
		t.Fatalf("filed = %+v; want B's step, A's run closed, A's hand-back", filed)
	}
	if eventDetail(filed[0])["parentProviderItemId"] != launches["Read B"] {
		t.Fatalf("B's step = %v; want it under B's launch", eventDetail(filed[0]))
	}
	if filed[1].ProviderItemID != runs[launches["Read A"]] || filed[1].ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("A's run = %+v; want it closed", filed[1])
	}
	if eventDetail(filed[2])["parentProviderItemId"] != launches["Read A"] {
		t.Fatalf("A's hand-back = %v; want it under A's launch", eventDetail(filed[2]))
	}
	if !conv.backgroundObserved.Active(time.Now(), time.Hour) {
		t.Fatal("B still runs: the conversation must stay awake")
	}
	conv.fileStoredUpdate(follower, StoredUpdate{Launch: "call_6", Child: "sa-b", End: &StoredEnd{Run: "sa-b", Status: domain.ActivityStatusFailed, Report: "No."}})
	last := drainEvents(conv)
	// B's ls was still running: it fails with B, before B's run and hand-back.
	if len(last) != 3 || last[0].ProviderItemID != conv.providerItemID("subagent-tool:"+lengthPrefixedTuple("sa-b", "call_12")) ||
		last[0].Kind != ports.ChatEventActivityCompleted || last[0].ActivityStatus != domain.ActivityStatusFailed ||
		eventDetail(last[0])["parentProviderItemId"] != launches["Read B"] ||
		last[1].ProviderItemID != runs[launches["Read B"]] || last[1].ActivityStatus != domain.ActivityStatusFailed ||
		eventDetail(last[2])["parentProviderItemId"] != launches["Read B"] {
		t.Fatalf("B's end = %+v; want its open step and run failed, then its hand-back under its launch", last)
	}
}

func TestAStoppedChildStopsItsOpenStep(t *testing.T) {
	conv := dispatchingConversation()
	t.Cleanup(func() { close(conv.closing) })
	tool := delegateTool("dispatched a")
	conv.observeStoredLaunch(tool, "turn-1", tool.content)
	drainEvents(conv)
	conv.mu.Lock()
	follower := conv.stored
	conv.mu.Unlock()
	step := acpsdk.StartToolCall("call_12", "sleep 60", acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress))
	conv.fileStoredUpdate(follower, StoredUpdate{Launch: "call_6", Child: "sa-a", Update: &step})
	started := drainEvents(conv)
	conv.fileStoredUpdate(follower, StoredUpdate{Launch: "call_6", Child: "sa-a", End: &StoredEnd{Run: "sa-a", Status: domain.ActivityStatusCancelled}})
	ended := drainEvents(conv)
	if len(started) != 1 || len(ended) != 3 || ended[0].ProviderItemID != started[0].ProviderItemID ||
		ended[0].Kind != ports.ChatEventActivityCompleted || ended[0].ActivityStatus != domain.ActivityStatusCancelled ||
		ended[0].ProviderTurnID != "turn-1" || ended[1].Summary != storedRunTool || ended[1].ActivityStatus != domain.ActivityStatusCancelled {
		t.Fatalf("ended = %+v; want the open step cancelled, then the run, then the hand-back", ended)
	}
	if len(follower.tools) != 0 {
		t.Fatalf("tools = %v; want the stopped child's tool state dropped", follower.tools)
	}
}

func TestStoredLaunchKeepsItsDispatchAndPromptAcrossLaterUpdates(t *testing.T) {
	conv := dispatchingConversation()
	t.Cleanup(func() { close(conv.closing) })
	launch := conv.storedSubagents.Launch
	conv.storedSubagents.Launch = func(call StoredCall) (StoredLaunch, bool) {
		shown, ok := launch(call)
		if call.Text == "Delegating task: Read A" {
			shown.Prompt = "Read A"
		}
		return shown, ok
	}
	tool := delegateTool("")
	tool.content = []acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("Delegating task: Read A"))}
	conv.observeStoredLaunch(tool, "turn-1", tool.content)
	tool.status = acpsdk.ToolCallStatusCompleted
	tool.content = []acpsdk.ToolCallContent{acpsdk.ToolContent(acpsdk.TextBlock("dispatched a"))}
	conv.observeStoredLaunch(tool, "turn-1", tool.content)

	// The dispatch replaced the start text; the launch keeps the task it gave.
	detail := map[string]any{}
	conv.decorateStoredLaunch(tool, detail)
	encoded, _ := json.Marshal(detail)
	_ = json.Unmarshal(encoded, &detail)
	if input, _ := detail["input"].(map[string]any); input["prompt"] != "Read A" {
		t.Fatalf("detail = %v; want the start text's prompt kept", detail)
	}

	// A later update with no result of its own keeps the dispatch read.
	conv.observeStoredLaunch(tool, "turn-1", nil)
	conv.mu.Lock()
	got := conv.stored.launches["call_6"].result
	conv.mu.Unlock()
	if got != "dispatched a" {
		t.Fatalf("result = %q; want the dispatch kept", got)
	}
}
