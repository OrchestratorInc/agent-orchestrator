package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const childTestParent = "claude-session-1" // the fake agent's session id

// childSessionRecords plays the binding's view of what the agent recorded.
type childSessionRecords struct {
	mu       sync.Mutex
	children map[string][]string
	launches map[string][2]string // child -> parent session, launch id
	lookedUp map[string]int
}

func newChildSessionRecords() *childSessionRecords {
	return &childSessionRecords{children: map[string][]string{}, launches: map[string][2]string{}, lookedUp: map[string]int{}}
}

func (r *childSessionRecords) record(parent, launch, child string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.children[parent] = append(r.children[parent], child)
	r.launches[child] = [2]string{parent, launch}
}

func (r *childSessionRecords) sessions() *ChildSessions {
	return &ChildSessions{
		Launch: func(call ChildToolCall) (SubagentLaunch, bool) {
			input, _ := call.RawInput.(map[string]any)
			prompt, _ := input["Prompt"].(string)
			if call.Title != "Run invoke_subagent" || prompt == "" {
				return SubagentLaunch{}, false
			}
			return SubagentLaunch{ToolName: "invoke_subagent", Title: "File Reader", Prompt: prompt, AgentType: "research"}, true
		},
		Report: func(call ChildToolCall, parent string) (string, bool) {
			input, _ := call.RawInput.(map[string]any)
			if input["Recipient"] != parent {
				return "", false
			}
			message, _ := input["Message"].(string)
			return message, true
		},
		Children: func(_ map[string]string, session string) []string {
			r.mu.Lock()
			defer r.mu.Unlock()
			return append([]string(nil), r.children[session]...)
		},
		LaunchOf: func(_ map[string]string, child string) (string, string, bool) {
			r.mu.Lock()
			defer r.mu.Unlock()
			r.lookedUp[child]++
			launch, ok := r.launches[child]
			return launch[0], launch[1], ok
		},
	}
}

func startWithChildSessions(t *testing.T, sessions *ChildSessions) (*fakeAgent, *conversation, string) {
	t.Helper()
	agent := &fakeAgent{}
	driver := New(Config{
		Harness:       domain.HarnessAgy,
		Capabilities:  ports.ChatCapabilities{ports.ChatCapabilityStreaming: true},
		Probe:         func(context.Context) error { return nil },
		Launch:        func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ChildSessions: sessions,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	workspace := t.TempDir()
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: workspace})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	_ = nextEvent(t, opened.Events())
	conv := opened.(*conversation)
	conv.mu.Lock()
	conv.activeTurn = "turn-1"
	conv.mu.Unlock()
	return agent, conv, workspace
}

func childSessionUpdate(t *testing.T, agent *fakeAgent, session string, update acpsdk.SessionUpdate) {
	t.Helper()
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(session), Update: update,
	}); err != nil {
		t.Fatalf("session update: %v", err)
	}
}

// nextChildActivity returns the next activity other than a child's run, which
// the tests of runs read with childEvents.
func nextChildActivity(t *testing.T, conv *conversation) ports.ChatEvent {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case event := <-conv.Events():
			switch event.Kind {
			case ports.ChatEventActivityStarted, ports.ChatEventActivityCompleted, ports.ChatEventActivityText:
				if event.Summary == childSessionRunTool {
					continue
				}
				return event
			}
		case <-deadline:
			t.Fatal("timed out waiting for an activity event")
			return ports.ChatEvent{}
		}
	}
}

func noChildActivity(t *testing.T, conv *conversation) {
	t.Helper()
	deadline := time.After(300 * time.Millisecond)
	for {
		select {
		case event := <-conv.Events():
			switch event.Kind {
			case ports.ChatEventActivityStarted, ports.ChatEventActivityCompleted, ports.ChatEventActivityText:
				t.Fatalf("unexpected activity %s %q %s", event.Kind, event.Summary, event.Detail)
			}
		case <-deadline:
			return
		}
	}
}

func childDetail(t *testing.T, event ports.ChatEvent) map[string]any {
	t.Helper()
	detail := map[string]any{}
	if len(event.Detail) > 0 {
		if err := json.Unmarshal(event.Detail, &detail); err != nil {
			t.Fatalf("detail of %#v: %v", event, err)
		}
	}
	return detail
}

func invokeSubagentCall(id string, status acpsdk.ToolCallStatus) acpsdk.SessionUpdate {
	return acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
		SessionUpdate: "tool_call", ToolCallId: acpsdk.ToolCallId(id), Title: "Run invoke_subagent",
		Kind: acpsdk.ToolKindOther, Status: status,
		RawInput: map[string]any{"Prompt": "Read a.txt and send me its contents.", "Role": "File Reader", "TypeName": "research"},
	}}
}

func completeInvokeSubagent(id string) acpsdk.SessionUpdate {
	done := acpsdk.ToolCallStatusCompleted
	return acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
		SessionUpdate: "tool_call_update", ToolCallId: acpsdk.ToolCallId(id), Status: &done,
	}}
}

func childRead(id string) acpsdk.SessionUpdate {
	return acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
		SessionUpdate: "tool_call", ToolCallId: acpsdk.ToolCallId(id), Title: "File a.txt",
		Kind: acpsdk.ToolKindRead, Status: acpsdk.ToolCallStatusCompleted,
		RawInput: map[string]any{"Path": "a.txt"},
	}}
}

func childSays(text string) acpsdk.SessionUpdate {
	return acpsdk.SessionUpdate{AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
		SessionUpdate: "agent_message_chunk", Content: acpsdk.TextBlock(text),
	}}
}

func childSendsMessage(id, recipient, message string) acpsdk.SessionUpdate {
	return childSendMessageCall(id, recipient, message, acpsdk.ToolCallStatusCompleted)
}

func childSendMessageCall(id, recipient, message string, status acpsdk.ToolCallStatus) acpsdk.SessionUpdate {
	return acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
		SessionUpdate: "tool_call", ToolCallId: acpsdk.ToolCallId(id), Title: "Run send_message",
		Kind: acpsdk.ToolKindOther, Status: status,
		RawInput: map[string]any{"Message": message, "Recipient": recipient},
	}}
}

func TestChildSessionFilesItsWorkUnderItsLaunch(t *testing.T) {
	records := newChildSessionRecords()
	agent, conv, workspace := startWithChildSessions(t, records.sessions())
	currentMode := acpsdk.SessionUpdate{CurrentModeUpdate: &acpsdk.SessionCurrentModeUpdate{
		SessionUpdate: "current_mode_update", CurrentModeId: "plan",
	}}
	agent.mu.Lock()
	agent.loadUpdates = []acpsdk.SessionUpdate{
		currentMode,
		childRead("call-read"),
		childSays("Reading "), childSays("it now."),
		childSendsMessage("call-send", childTestParent, "alpha"),
		childSays("Sent."),
	}
	agent.mu.Unlock()

	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-launch", acpsdk.ToolCallStatusInProgress))
	launch := nextChildActivity(t, conv)
	detail := childDetail(t, launch)
	input, _ := detail["input"].(map[string]any)
	if detail["providerToolName"] != "invoke_subagent" || detail["background"] != true ||
		detail["subagentType"] != "research" || input["description"] != "File Reader" ||
		input["prompt"] != "Read a.txt and send me its contents." {
		t.Fatalf("launch detail = %v", detail)
	}
	if launch.ProviderTurnID != "turn-1" {
		t.Fatalf("launch turn = %q", launch.ProviderTurnID)
	}

	// The agent records the child only once the launch has started it.
	records.record(childTestParent, "call-launch", "child-1")
	childSessionUpdate(t, agent, childTestParent, completeInvokeSubagent("call-launch"))
	if done := nextChildActivity(t, conv); done.ProviderItemID != "call-launch" || done.ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("launch completion = %#v", done)
	}

	// The child's run opens with its first tool call.
	run := nextChildRun(t, conv)
	if rd := childDetail(t, run); rd["providerToolName"] != childSessionRunTool || rd["parentProviderItemId"] != "call-launch" ||
		run.ProviderTurnID != "" || run.ActivityStatus != domain.ActivityStatusRunning {
		t.Fatalf("child run = %#v %s", run, run.Detail)
	}
	read := nextChildActivity(t, conv)
	if read.ProviderItemID != conv.childItemID("child-1", "call-read") || read.ProviderTurnID != "" ||
		childDetail(t, read)["parentProviderItemId"] != "call-launch" {
		t.Fatalf("child step = %#v %s", read, read.Detail)
	}
	firstMessage := ""
	for _, want := range []string{"Reading", "Reading it now."} {
		said := nextChildActivity(t, conv)
		if firstMessage == "" {
			firstMessage = said.ProviderItemID
		}
		d := childDetail(t, said)
		if said.Summary != "Subagent response" || said.Text != want || said.ProviderTurnID != "" ||
			d["parentProviderItemId"] != "call-launch" || d["nestedAgent"] != true ||
			said.ActivityStatus != domain.ActivityStatusCompleted {
			t.Fatalf("child message = %#v %s, want text %q", said, said.Detail, want)
		}
	}
	handback := nextChildActivity(t, conv)
	hd := childDetail(t, handback)
	hInput, _ := hd["input"].(map[string]any)
	if hd["providerToolName"] != "SubagentHandback" || hd["parentProviderItemId"] != "call-launch" ||
		hInput["message"] != "alpha" || handback.ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("hand-back = %#v %s", handback, handback.Detail)
	}
	after := nextChildActivity(t, conv)
	if after.Text != "Sent." {
		t.Fatalf("message after the report = %#v", after)
	}
	if after.ProviderItemID == firstMessage {
		t.Fatal("the message after a tool call reused the earlier message's item")
	}

	agent.mu.Lock()
	params := agent.loadParams
	agent.mu.Unlock()
	if params.SessionId != "child-1" || params.Cwd != workspace || params.Meta[persistenthost.ACPChildSessionMetaKey] != true {
		t.Fatalf("child load = %+v", params)
	}
	noChildActivity(t, conv)
}

func TestChildSessionMessagesAreNamedApartAcrossToolCalls(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	childSessionUpdate(t, agent, "child-1", childSays("one"))
	first := nextChildActivity(t, conv)
	childSessionUpdate(t, agent, "child-1", childRead("call-read"))
	_ = nextChildActivity(t, conv)
	childSessionUpdate(t, agent, "child-1", childSays("two"))
	second := nextChildActivity(t, conv)
	if first.ProviderItemID == second.ProviderItemID || second.Text != "two" {
		t.Fatalf("messages = %q %q, %q", first.ProviderItemID, second.ProviderItemID, second.Text)
	}
}

// A child an earlier daemon attachment loaded keeps streaming through the
// persistent host; its updates are filed under the launch the agent recorded.
func TestChildSessionAlreadyStreamingIsFiledUnderItsLaunch(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-earlier", "child-2")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	childSessionUpdate(t, agent, "child-2", childRead("call-read"))
	read := nextChildActivity(t, conv)
	if childDetail(t, read)["parentProviderItemId"] != "call-earlier" || read.ProviderTurnID != "" {
		t.Fatalf("child step = %#v %s", read, read.Detail)
	}
	// Grandchildren of an adopted child are ours too.
	records.record("child-2", "call-inner", "child-3")
	childSessionUpdate(t, agent, "child-3", childSendsMessage("call-send", "child-2", "inner done"))
	handback := nextChildActivity(t, conv)
	if childDetail(t, handback)["parentProviderItemId"] != conv.childItemID("child-2", "call-inner") {
		t.Fatalf("grandchild hand-back = %s", handback.Detail)
	}
}

// A grandchild can stream while its parent, idle after a reattach, sends
// nothing: the chain of launches back to the conversation is looked up at once.
func TestChildSessionGrandchildStreamingBeforeItsParentIsFiledUnderItsLaunch(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-earlier", "child-2")
	records.record("child-2", "call-inner", "child-3")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	childSessionUpdate(t, agent, "child-3", childRead("call-read"))
	if read := nextChildActivity(t, conv); childDetail(t, read)["parentProviderItemId"] != conv.childItemID("child-2", "call-inner") {
		t.Fatalf("grandchild step = %#v %s", read, read.Detail)
	}
	childSessionUpdate(t, agent, "child-2", childRead("call-read-2"))
	if read := nextChildActivity(t, conv); childDetail(t, read)["parentProviderItemId"] != "call-earlier" {
		t.Fatalf("child step = %#v %s", read, read.Detail)
	}
	records.mu.Lock()
	defer records.mu.Unlock()
	if records.lookedUp["child-2"] != 1 || records.lookedUp["child-3"] != 1 {
		t.Fatalf("looked up %v", records.lookedUp)
	}
}

func TestChildSessionUnknownSessionIsLookedUpOnce(t *testing.T) {
	records := newChildSessionRecords()
	// A child of a session that is not ours leads elsewhere.
	records.record("someone-else", "call-other", "their-child")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	for range 2 {
		for _, session := range []string{"someone-else", "their-child"} {
			// The driver still refuses an update for a session that is not its own.
			_ = agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: acpsdk.SessionId(session), Update: childRead("call-read"),
			})
		}
	}
	noChildActivity(t, conv)
	records.mu.Lock()
	defer records.mu.Unlock()
	if records.lookedUp["someone-else"] != 1 || records.lookedUp["their-child"] != 1 {
		t.Fatalf("looked up %v", records.lookedUp)
	}
}

// A report that fails is no hand-back, so it shows as the failed call it is.
func TestChildSessionFailedReportShowsAsAFailedStep(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	childSessionUpdate(t, agent, "child-1", childSendMessageCall("call-send", childTestParent, "alpha", acpsdk.ToolCallStatusInProgress))
	noChildActivity(t, conv)
	failed := acpsdk.ToolCallStatusFailed
	childSessionUpdate(t, agent, "child-1", acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
		SessionUpdate: "tool_call_update", ToolCallId: "call-send", Status: &failed,
	}})
	step := nextChildActivity(t, conv)
	d := childDetail(t, step)
	if step.ProviderItemID != conv.childItemID("child-1", "call-send") || step.ActivityStatus != domain.ActivityStatusFailed ||
		d["parentProviderItemId"] != "call-launch" || d["providerToolName"] == childSessionHandbackTool {
		t.Fatalf("failed report = %#v %s", step, step.Detail)
	}
	noChildActivity(t, conv)
}

// A later attachment finds a child still streaming without the messages it
// sent before, so its count restarts; the names must not.
func TestChildSessionAdoptedAgainNamesItsMessagesApart(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	childSessionUpdate(t, agent, "child-1", childSays("one"))
	first := nextChildActivity(t, conv)
	later, laterConv, _ := startWithChildSessions(t, records.sessions())
	childSessionUpdate(t, later, "child-1", childSays("two"))
	second := nextChildActivity(t, laterConv)
	if second.Text != "two" || first.ProviderItemID == second.ProviderItemID {
		t.Fatalf("messages = %q %q, %q", first.ProviderItemID, second.ProviderItemID, second.Text)
	}
}

func TestChildSessionNotLoadedForALaunchThatFailed(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-launch", acpsdk.ToolCallStatusFailed))
	_ = nextChildActivity(t, conv)
	time.Sleep(2 * childSessionFindEvery)
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.loadCalls != 0 {
		t.Fatalf("loaded %d sessions for a failed launch", agent.loadCalls)
	}
}

func TestChildSessionAToolCallWithoutLaunchShapeIsAPlainTool(t *testing.T) {
	agent, conv, _ := startWithChildSessions(t, newChildSessionRecords().sessions())
	childSessionUpdate(t, agent, childTestParent, childRead("call-read"))
	read := nextChildActivity(t, conv)
	d := childDetail(t, read)
	if _, ok := d["background"]; ok || d["providerToolName"] != nil || read.ProviderTurnID != "turn-1" {
		t.Fatalf("plain tool = %#v %s", read, read.Detail)
	}
}

// ACP keeps a tool call id unique only within its session, so two children can
// use the same one; each keeps its own call.
func TestChildSessionToolCallsKeepApartAcrossSessions(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch-a", "child-a")
	records.record(childTestParent, "call-launch-b", "child-b")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	start := func(session, path string) ports.ChatEvent {
		childSessionUpdate(t, agent, session, acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
			SessionUpdate: "tool_call", ToolCallId: "call-1", Title: "File " + path,
			Kind: acpsdk.ToolKindRead, Status: acpsdk.ToolCallStatusInProgress,
			RawInput: map[string]any{"Path": path},
		}})
		return nextChildActivity(t, conv)
	}
	a, b := start("child-a", "a.txt"), start("child-b", "b.txt")
	if a.ProviderItemID == b.ProviderItemID {
		t.Fatalf("both children's call-1 are %q", a.ProviderItemID)
	}
	done := acpsdk.ToolCallStatusCompleted
	childSessionUpdate(t, agent, "child-a", acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
		SessionUpdate: "tool_call_update", ToolCallId: "call-1", Status: &done,
	}})
	finished := nextChildActivity(t, conv)
	d := childDetail(t, finished)
	input, _ := d["input"].(map[string]any)
	if finished.ProviderItemID != a.ProviderItemID || d["parentProviderItemId"] != "call-launch-a" ||
		input["Path"] != "a.txt" || finished.ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("child-a's completion = %#v %s", finished, finished.Detail)
	}
}

// A child an earlier attachment loaded can stream while the launch that
// started it is looked up. Its history was shown then, and a replay now would
// run into what it says live, so it is not loaded again.
func TestChildSessionFoundStreamingWhileItsLaunchIsLookedUpIsNotLoaded(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	sessions := records.sessions()
	var agent *fakeAgent
	var conv *conversation
	lookup := sessions.LaunchOf
	var calls atomic.Int32
	sessions.LaunchOf = func(env map[string]string, child string) (string, string, bool) {
		if calls.Add(1) == 1 {
			// The finder's lookup: the child speaks before it returns.
			_ = agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
				SessionId: "child-1", Update: childSays("live"),
			})
			for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
				conv.mu.Lock()
				_, known := conv.childStateLocked().launchOf["child-1"]
				conv.mu.Unlock()
				if known {
					break
				}
			}
		}
		return lookup(env, child)
	}
	agent, conv, _ = startWithChildSessions(t, sessions)
	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-launch", acpsdk.ToolCallStatusCompleted))
	_ = nextChildActivity(t, conv)
	if said := nextChildActivity(t, conv); said.Text != "live" {
		t.Fatalf("live message = %#v", said)
	}
	time.Sleep(2 * childSessionFindEvery)
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.loadCalls != 0 {
		t.Fatalf("loaded the child %d times", agent.loadCalls)
	}
}

// heldAdoption holds the first launch lookup, an adoption's, until release,
// and fails it when fail is set. lookedAgain closes on the next lookup but
// one: the finder's second, which it makes only when it found the adoption
// under way and kept looking.
type heldAdoption struct {
	adopting, lookedAgain chan struct{}
	release               func()
}

func holdAdoptionLookup(t *testing.T, sessions *ChildSessions, fail bool) *heldAdoption {
	t.Helper()
	released := make(chan struct{})
	h := &heldAdoption{
		adopting: make(chan struct{}), lookedAgain: make(chan struct{}),
		release: sync.OnceFunc(func() { close(released) }),
	}
	t.Cleanup(h.release)
	lookup := sessions.LaunchOf
	var calls atomic.Int32
	sessions.LaunchOf = func(env map[string]string, child string) (string, string, bool) {
		switch calls.Add(1) {
		case 1:
			close(h.adopting)
			<-released
			if fail {
				return "", "", false
			}
		case 3:
			close(h.lookedAgain)
		}
		return lookup(env, child)
	}
	return h
}

// findWhileAdopting runs the finder for the launch with the adoption held,
// releases the adoption once the finder has looked twice, and returns when
// the finder is done.
func (h *heldAdoption) findWhileAdopting(t *testing.T, conv *conversation) {
	t.Helper()
	<-h.adopting
	found := make(chan struct{})
	go func() {
		defer close(found)
		conv.findChildSession(childTestParent, "call-launch", "call-launch")
	}()
	select {
	case <-h.lookedAgain:
	case <-found:
		t.Fatal("the finder stopped looking while the adoption was under way")
	case <-time.After(3 * time.Second):
		t.Fatal("the finder did not look again while the adoption was under way")
	}
	h.release()
	select {
	case <-found:
	case <-time.After(3 * time.Second):
		t.Fatal("the finder did not stop once the adoption settled")
	}
}

// The finder can also look the child up while an adoption of it is under
// way, before the adoption files it: it leaves the child to the adoption.
func TestChildSessionAdoptionUnderWayIsNotLoadedByTheFinder(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	sessions := records.sessions()
	held := holdAdoptionLookup(t, sessions, false)
	agent, conv, _ := startWithChildSessions(t, sessions)
	childSessionUpdate(t, agent, "child-1", childSays("live"))
	held.findWhileAdopting(t, conv)
	if said := nextChildActivity(t, conv); said.Text != "live" {
		t.Fatalf("live message = %#v", said)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.loadCalls != 0 {
		t.Fatalf("the finder loaded the child %d times", agent.loadCalls)
	}
}

// An adoption can fail where the finder succeeds, for instance while the
// agent's record of the launch cannot be read. The finder then files the
// child, and follows it live, as it has streamed here.
func TestChildSessionAdoptionThatFailsLeavesTheChildToTheFinder(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	sessions := records.sessions()
	held := holdAdoptionLookup(t, sessions, true)
	agent, conv, _ := startWithChildSessions(t, sessions)
	childSessionUpdate(t, agent, "child-1", childSays("lost"))
	held.findWhileAdopting(t, conv)
	childSessionUpdate(t, agent, "child-1", childRead("call-read"))
	read := nextChildActivity(t, conv)
	if read.ProviderItemID != conv.childItemID("child-1", "call-read") ||
		childDetail(t, read)["parentProviderItemId"] != "call-launch" {
		t.Fatalf("child step = %#v %s", read, read.Detail)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.loadCalls != 0 {
		t.Fatalf("loaded a child that streams here %d times", agent.loadCalls)
	}
}

// A load that fails is tried again, and the replay names the child's messages
// as a first load does.
func TestChildSessionLoadThatFailsIsTriedAgain(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	agent.mu.Lock()
	agent.failLoadFrom, agent.failLoadErr = 1, errors.New("busy")
	agent.loadUpdates = []acpsdk.SessionUpdate{childSays("one")}
	agent.mu.Unlock()
	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-launch", acpsdk.ToolCallStatusCompleted))
	_ = nextChildActivity(t, conv)
	for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		agent.mu.Lock()
		failed := agent.loadCalls >= 1
		if failed {
			agent.failLoadFrom = 0
		}
		agent.mu.Unlock()
		if failed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the child was never loaded")
		}
	}
	said := nextChildActivity(t, conv)
	if said.Text != "one" || said.ProviderItemID != "subagent-message:child-1:1" {
		t.Fatalf("replayed message = %#v", said)
	}
	agent.mu.Lock()
	defer agent.mu.Unlock()
	if agent.loadCalls != 2 {
		t.Fatalf("loaded %d times", agent.loadCalls)
	}
}

// nextChildRun returns the next event of a child's run.
func nextChildRun(t *testing.T, conv *conversation) ports.ChatEvent {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case event := <-conv.Events():
			if event.Summary == childSessionRunTool {
				return event
			}
		case <-deadline:
			t.Fatal("timed out waiting for a child's run")
			return ports.ChatEvent{}
		}
	}
}

// childEvents gathers the activities the conversation emits until it goes quiet.
func childSessionEvents(t *testing.T, conv *conversation) []ports.ChatEvent {
	t.Helper()
	var events []ports.ChatEvent
	for {
		select {
		case event := <-conv.Events():
			switch event.Kind {
			case ports.ChatEventActivityStarted, ports.ChatEventActivityCompleted, ports.ChatEventActivityText:
				events = append(events, event)
			}
		case <-time.After(300 * time.Millisecond):
			return events
		}
	}
}

func childEventsNamed(t *testing.T, events []ports.ChatEvent, tool string) []ports.ChatEvent {
	t.Helper()
	var out []ports.ChatEvent
	for _, event := range events {
		if childDetail(t, event)["providerToolName"] == tool {
			out = append(out, event)
		}
	}
	return out
}

func canHibernate(t *testing.T, conv *conversation) bool {
	t.Helper()
	ok, err := conv.CanHibernate(context.Background())
	if err != nil {
		t.Fatalf("CanHibernate: %v", err)
	}
	return ok
}

// A child's run spans its first tool call to its report, so the launch reads
// as working between steps once the parent's turn has ended, and the
// conversation does not hibernate under it. What the child says after its
// report starts no run.
func TestChildSessionRunSpansItsWorkToItsReport(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	conv.mu.Lock()
	conv.activeTurn = ""
	conv.mu.Unlock()

	childSessionUpdate(t, agent, "child-1", childRead("call-read"))
	childSessionUpdate(t, agent, "child-1", childSays("Reading it."))
	events := childSessionEvents(t, conv)
	runs := childEventsNamed(t, events, childSessionRunTool)
	if len(runs) != 1 || runs[0].Kind != ports.ChatEventActivityStarted || runs[0].ActivityStatus != domain.ActivityStatusRunning ||
		runs[0].ProviderTurnID != "" || childDetail(t, runs[0])["parentProviderItemId"] != "call-launch" {
		t.Fatalf("runs = %#v", runs)
	}
	if events[0].ProviderItemID != runs[0].ProviderItemID {
		t.Fatalf("the run opened after the step it covers: %#v", events)
	}
	if canHibernate(t, conv) {
		t.Fatal("conversation can hibernate while its child runs")
	}

	childSessionUpdate(t, agent, "child-1", childSendsMessage("call-send", childTestParent, "alpha"))
	childSessionUpdate(t, agent, "child-1", childSays("Sent."))
	events = childSessionEvents(t, conv)
	ended := childEventsNamed(t, events, childSessionRunTool)
	if len(ended) != 1 || ended[0].ProviderItemID != runs[0].ProviderItemID ||
		ended[0].Kind != ports.ChatEventActivityCompleted || ended[0].ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("run end = %#v", ended)
	}
	if handbacks := childEventsNamed(t, events, childSessionHandbackTool); len(handbacks) != 1 {
		t.Fatalf("hand-backs = %#v", handbacks)
	}
	if !canHibernate(t, conv) {
		t.Fatal("conversation cannot hibernate after its child reported")
	}
}

// A child can report more than once, as when its parent sends it more work.
// Each report is an item of its own, so the second does not overwrite the
// first, and the work between them is a run of its own.
func TestChildSessionReportsEachOnItsOwn(t *testing.T) {
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())

	childSessionUpdate(t, agent, "child-1", childRead("call-read"))
	childSessionUpdate(t, agent, "child-1", childSendsMessage("call-send-1", childTestParent, "first"))
	first := childSessionEvents(t, conv)
	childSessionUpdate(t, agent, "child-1", childRead("call-read-2"))
	childSessionUpdate(t, agent, "child-1", childSendsMessage("call-send-2", childTestParent, "second"))
	second := childSessionEvents(t, conv)

	firstReports, secondReports := childEventsNamed(t, first, childSessionHandbackTool), childEventsNamed(t, second, childSessionHandbackTool)
	if len(firstReports) != 1 || len(secondReports) != 1 {
		t.Fatalf("hand-backs = %#v then %#v", firstReports, secondReports)
	}
	if firstReports[0].ProviderItemID == secondReports[0].ProviderItemID {
		t.Fatalf("both reports are item %q", firstReports[0].ProviderItemID)
	}
	input, _ := childDetail(t, secondReports[0])["input"].(map[string]any)
	if input["message"] != "second" || childDetail(t, secondReports[0])["parentProviderItemId"] != "call-launch" {
		t.Fatalf("second hand-back = %s", secondReports[0].Detail)
	}
	firstRuns, secondRuns := childEventsNamed(t, first, childSessionRunTool), childEventsNamed(t, second, childSessionRunTool)
	if len(firstRuns) != 2 || len(secondRuns) != 2 || firstRuns[0].ProviderItemID == secondRuns[0].ProviderItemID {
		t.Fatalf("runs = %#v then %#v", firstRuns, secondRuns)
	}
}

func shortChildRunSettleGrace(t *testing.T) {
	t.Helper()
	old := childRunSettleGrace
	childRunSettleGrace = 50 * time.Millisecond
	t.Cleanup(func() { childRunSettleGrace = old })
}

// agy says nothing when a child stops, so a child that ends without a report,
// or makes a tool call after its last one, would keep its run open for as long
// as the controller lives. The usage_update that closes its model response,
// with none of its tool calls open and nothing after it, ends the run instead.
func TestChildSessionRunEndsWhenTheChildGoesIdle(t *testing.T) {
	shortChildRunSettleGrace(t)
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	conv.mu.Lock()
	conv.activeTurn = ""
	conv.mu.Unlock()

	childSessionUpdate(t, agent, "child-1", childRead("call-read"))
	childSessionUpdate(t, agent, "child-1", childSays("I could not finish."))
	childSessionUpdate(t, agent, "child-1", usageUpdate())
	events := childSessionEvents(t, conv)
	runs := childEventsNamed(t, events, childSessionRunTool)
	if len(runs) != 2 || runs[1].ProviderItemID != runs[0].ProviderItemID ||
		runs[1].Kind != ports.ChatEventActivityCompleted || runs[1].ActivityStatus != domain.ActivityStatusCompleted {
		t.Fatalf("runs = %#v", runs)
	}
	if handbacks := childEventsNamed(t, events, childSessionHandbackTool); len(handbacks) != 0 {
		t.Fatalf("an idle child reported %#v", handbacks)
	}
	if !canHibernate(t, conv) {
		t.Fatal("conversation cannot hibernate after its child went idle")
	}

	// A report that follows is the child's report, as after any run.
	childSessionUpdate(t, agent, "child-1", childSendsMessage("call-send", childTestParent, "late"))
	events = childSessionEvents(t, conv)
	if runs := childEventsNamed(t, events, childSessionRunTool); len(runs) != 0 {
		t.Fatalf("a report opened a run: %#v", runs)
	}
	if handbacks := childEventsNamed(t, events, childSessionHandbackTool); len(handbacks) != 1 {
		t.Fatalf("hand-backs = %#v", handbacks)
	}
}

// A usage_update with a tool call still open closed the response that asked
// for it, and one followed by more work ended a response that is answered in
// the next: neither ends the run.
func TestChildSessionRunStaysOpenWhileTheChildWorks(t *testing.T) {
	shortChildRunSettleGrace(t)
	records := newChildSessionRecords()
	records.record(childTestParent, "call-launch", "child-1")
	agent, conv, _ := startWithChildSessions(t, records.sessions())

	childSessionUpdate(t, agent, "child-1", acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
		SessionUpdate: "tool_call", ToolCallId: "call-build", Title: "make", Kind: acpsdk.ToolKindExecute,
		Status: acpsdk.ToolCallStatusInProgress,
	}})
	childSessionUpdate(t, agent, "child-1", usageUpdate())
	done := acpsdk.ToolCallStatusCompleted
	time.Sleep(4 * childRunSettleGrace)
	childSessionUpdate(t, agent, "child-1", acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
		SessionUpdate: "tool_call_update", ToolCallId: "call-build", Status: &done,
	}})
	childSessionUpdate(t, agent, "child-1", usageUpdate())
	childSessionUpdate(t, agent, "child-1", childRead("call-read"))
	if runs := childEventsNamed(t, childSessionEvents(t, conv), childSessionRunTool); len(runs) != 1 ||
		runs[0].ActivityStatus != domain.ActivityStatusRunning {
		t.Fatalf("runs while the child works = %#v", runs)
	}
	if canHibernate(t, conv) {
		t.Fatal("conversation can hibernate while its child works")
	}
}

// A child that has reported leaves room for a later launch, so a long
// conversation that runs its subagents one at a time follows each of them,
// and a child still working keeps its launch throughout.
func TestChildSessionReportedChildrenMakeRoomForNewLaunches(t *testing.T) {
	records := newChildSessionRecords()
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	var mu sync.Mutex
	var seen []ports.ChatEvent
	go func() {
		for event := range conv.Events() {
			mu.Lock()
			seen = append(seen, event)
			mu.Unlock()
		}
	}()
	follow := func(call, child string) {
		t.Helper()
		records.record(childTestParent, call, child)
		childSessionUpdate(t, agent, childTestParent, invokeSubagentCall(call, acpsdk.ToolCallStatusCompleted))
		deadline := time.Now().Add(3 * time.Second)
		for {
			conv.mu.Lock()
			_, found := conv.childStateLocked().launchOf[child]
			conv.mu.Unlock()
			if found {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s was never followed", child)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	follow("call-working", "working")
	childSessionUpdate(t, agent, "working", childRead("call-read-1"))
	for i := range maxChildSessions {
		child := fmt.Sprintf("child-%d", i)
		follow("call-"+child, child)
		childSessionUpdate(t, agent, child, childSendsMessage("send-"+child, childTestParent, "done"))
	}
	childSessionUpdate(t, agent, "working", childRead("call-read-2"))
	step := conv.childItemID("working", "call-read-2")
	deadline := time.Now().Add(3 * time.Second)
	for {
		mu.Lock()
		var filed *ports.ChatEvent
		for i := range seen {
			if seen[i].ProviderItemID == step {
				filed = &seen[i]
			}
		}
		mu.Unlock()
		if filed != nil {
			if parent := childDetail(t, *filed)["parentProviderItemId"]; parent != conv.providerItemID("call-working") {
				t.Fatalf("the working child's step files under %v", parent)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the working child's later step was not filed")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A lookup that never finds its child leaves room for the next launch once it
// expires, and a replay of that launch is not looked up again.
func TestChildSessionExpiredLookupsMakeRoomForNewLaunches(t *testing.T) {
	old := childSessionFindTimeout
	childSessionFindTimeout = 50 * time.Millisecond
	t.Cleanup(func() { childSessionFindTimeout = old })
	records := newChildSessionRecords()
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	followed := func(child string) bool {
		conv.mu.Lock()
		defer conv.mu.Unlock()
		_, found := conv.childStateLocked().launchOf[child]
		return found
	}
	for i := range maxChildSessions {
		childSessionUpdate(t, agent, childTestParent, invokeSubagentCall(fmt.Sprintf("call-lost-%d", i), acpsdk.ToolCallStatusCompleted))
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		conv.mu.Lock()
		looking := len(conv.childStateLocked().looking)
		conv.mu.Unlock()
		if looking == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d lookups never expired", looking)
		}
		time.Sleep(10 * time.Millisecond)
	}
	records.record(childTestParent, "call-lost-0", "late")
	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-lost-0", acpsdk.ToolCallStatusCompleted))
	records.record(childTestParent, "call-next", "next")
	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-next", acpsdk.ToolCallStatusCompleted))
	deadline = time.Now().Add(3 * time.Second)
	for !followed("next") {
		if time.Now().After(deadline) {
			t.Fatal("the launch after the expired lookups was never followed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(2 * childSessionFindEvery)
	if followed("late") {
		t.Fatal("a replay of an expired launch was looked up again")
	}
}

// A child that streams while its own launch is being looked up takes the place
// that lookup holds, so it is filed even with every other place taken, and its
// run does not take a second place from the next launch.
func TestChildSessionStreamingDuringItsLookupTakesTheLookupsPlace(t *testing.T) {
	records := newChildSessionRecords()
	agent, conv, _ := startWithChildSessions(t, records.sessions())
	conv.mu.Lock()
	s := conv.childStateLocked()
	for i := range maxChildSessions - 1 {
		s.run[fmt.Sprintf("working-%d", i)] = "1"
	}
	conv.mu.Unlock()
	// Recorded with its launch, but not yet listed among the parent's children,
	// so the lookup is still under way when the child streams.
	records.mu.Lock()
	records.launches["late"] = [2]string{childTestParent, "call-late"}
	records.mu.Unlock()
	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-late", acpsdk.ToolCallStatusCompleted))
	childSessionEvents(t, conv)
	childSessionUpdate(t, agent, "late", childRead("call-read"))
	step := conv.childItemID("late", "call-read")
	filed := false
	for _, event := range childSessionEvents(t, conv) {
		if event.ProviderItemID == step {
			if parent := childDetail(t, event)["parentProviderItemId"]; parent != conv.providerItemID("call-late") {
				t.Fatalf("the child's step files under %v", parent)
			}
			filed = true
		}
	}
	if !filed {
		t.Fatal("the child's step was dropped")
	}

	conv.mu.Lock()
	delete(s.run, "working-0")
	conv.mu.Unlock()
	records.record(childTestParent, "call-next", "next")
	childSessionUpdate(t, agent, childTestParent, invokeSubagentCall("call-next", acpsdk.ToolCallStatusCompleted))
	deadline := time.Now().Add(3 * time.Second)
	for {
		conv.mu.Lock()
		_, followed := conv.childStateLocked().launchOf["next"]
		conv.mu.Unlock()
		if followed {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the next launch was refused while a place was free")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
