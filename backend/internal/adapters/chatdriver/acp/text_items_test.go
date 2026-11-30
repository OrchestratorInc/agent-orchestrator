package acp

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func subagentMeta(parent string) map[string]any {
	if parent == "" {
		return nil
	}
	return map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent}}
}

// thoughtChunk and messageChunk name their item with id unless it is empty,
// and put it in the stream of the subagent running under parent, if any.
func thoughtChunk(id, parent, text string) acpsdk.SessionUpdate {
	update := acpsdk.UpdateAgentThoughtText(text)
	if id != "" {
		update.AgentThoughtChunk.MessageId = &id
	}
	update.AgentThoughtChunk.Meta = subagentMeta(parent)
	return update
}

func messageChunk(id, parent, text string) acpsdk.SessionUpdate {
	update := acpsdk.UpdateAgentMessageText(text)
	if id != "" {
		update.AgentMessageChunk.MessageId = &id
	}
	update.AgentMessageChunk.Meta = subagentMeta(parent)
	return update
}

func toolCallChunk(id, parent string, status acpsdk.ToolCallStatus) acpsdk.SessionUpdate {
	return acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
		SessionUpdate: "tool_call", ToolCallId: acpsdk.ToolCallId(id), Title: "Run " + id,
		Kind: acpsdk.ToolKindExecute, Status: status, Meta: subagentMeta(parent),
	}}
}

func toolDoneChunk(id string) acpsdk.SessionUpdate {
	return acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted))
}

// textTrace writes the events that concern items, in order, one line each:
// "+id" an item started, "id~delta" text streamed, "id=text" an item completed
// with its text, "tool id status", "plan" and "turn state".
func textTrace(events []ports.ChatEvent) []string {
	var trace []string
	for _, event := range events {
		switch event.Kind {
		case ports.ChatEventActivityStarted:
			if event.ActivityKind == domain.ActivityKindReasoning || event.ActivityKind == domain.ActivityKindMCPTool {
				trace = append(trace, "+"+event.ProviderItemID)
			} else {
				trace = append(trace, fmt.Sprintf("tool %s %s", event.ProviderItemID, event.ActivityStatus))
			}
		case ports.ChatEventReasoningDelta, ports.ChatEventMessageDelta, ports.ChatEventActivityText:
			trace = append(trace, event.ProviderItemID+"~"+event.Delta)
		case ports.ChatEventMessageCompleted:
			trace = append(trace, event.ProviderItemID+"="+event.Text)
		case ports.ChatEventActivityCompleted:
			if event.ActivityKind == domain.ActivityKindReasoning || event.ActivityKind == domain.ActivityKindMCPTool {
				trace = append(trace, event.ProviderItemID+"="+event.Text)
			} else {
				trace = append(trace, fmt.Sprintf("tool %s %s", event.ProviderItemID, event.ActivityStatus))
			}
		case ports.ChatEventPlanUpdated:
			trace = append(trace, "plan")
		case ports.ChatEventTurnCompleted:
			trace = append(trace, "turn "+string(event.TurnState))
		}
	}
	return trace
}

func assertTrace(t *testing.T, events []ports.ChatEvent, want ...string) {
	t.Helper()
	if got := textTrace(events); !slices.Equal(got, want) {
		t.Fatalf("events:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

// liveConversation is a conversation running turn-1, fed updates directly.
func liveConversation() *conversation {
	return &conversation{
		log:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		events:         make(chan ports.ChatEvent, 256),
		messages:       map[string]string{},
		thoughts:       map[string]string{},
		nestedMessages: map[string]nestedMessageState{},
		tools:          map[string]*toolState{},
		activeTurn:     "turn-1",
	}
}

// feed applies updates as one frame each, then settles the turn when end is
// set, and returns the events they produced. A frame with an id is journaled
// by the host, as persistenthost stamps it.
func feed(t *testing.T, c *conversation, end bool, frames ...acpsdk.SessionNotification) []ports.ChatEvent {
	t.Helper()
	for _, frame := range frames {
		if err := c.processUpdate(frame); err != nil {
			t.Fatalf("processUpdate: %v", err)
		}
	}
	if end {
		c.settleOpenItems("turn-1", nil)
	}
	var events []ports.ChatEvent
	for {
		select {
		case event := <-c.events:
			events = append(events, event)
		default:
			return events
		}
	}
}

func frames(updates ...acpsdk.SessionUpdate) []acpsdk.SessionNotification {
	notifications := make([]acpsdk.SessionNotification, len(updates))
	for i, update := range updates {
		notifications[i] = acpsdk.SessionNotification{Update: update}
	}
	return notifications
}

// A reply the way Claude Code streams it: each model response names its
// reasoning and its message with the response's id, then calls a tool. Each
// item is completed once, with the update that starts the next one; the turn's
// end completes only what is still open.
func TestACPTextItemsCompleteWhenTheNextItemStarts(t *testing.T) {
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, update := range []acpsdk.SessionUpdate{
			thoughtChunk("msg_1", "", "Look"),
			thoughtChunk("msg_1", "", "ing."),
			messageChunk("msg_1", "", "I'll check."),
			toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
			toolDoneChunk("call-1"),
			thoughtChunk("msg_2", "", "Done."),
			messageChunk("msg_2", "", "All "),
			messageChunk("msg_2", "", "good."),
		} {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				return acpsdk.PromptResponse{}, err
			}
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	turn := startTurn(t, opened, "check it")
	events := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
	})
	assertTrace(t, events,
		"+msg_1", "msg_1~Look", "msg_1~ing.",
		"msg_1~I'll check.", "msg_1=Looking.", // reasoning ends as the message starts
		"tool call-1 running", "msg_1=I'll check.", // the message ends as the tool call starts
		"tool call-1 completed",
		"+msg_2", "msg_2~Done.",
		"msg_2~All ", "msg_2=Done.",
		"msg_2~good.",
		"msg_2=All good.", // still open when the turn ends
		"turn completed",
	)
	for _, event := range events {
		if (event.Kind == ports.ChatEventMessageCompleted || event.Kind == ports.ChatEventActivityCompleted) && event.ProviderTurnID != turn {
			t.Fatalf("%s for %s is in turn %q, want %q", event.Kind, event.ProviderItemID, event.ProviderTurnID, turn)
		}
	}
}

// A plan is an item of the agent's own stream too.
func TestACPPlanEndsTheMessageBeforeIt(t *testing.T) {
	c := liveConversation()
	plan := acpsdk.SessionUpdate{Plan: &acpsdk.SessionUpdatePlan{SessionUpdate: "plan", Entries: []acpsdk.PlanEntry{
		{Content: "Check", Status: acpsdk.PlanEntryStatusInProgress, Priority: acpsdk.PlanEntryPriorityMedium},
	}}}
	events := feed(t, c, true, frames(
		messageChunk("msg_1", "", "Planning."),
		plan,
		messageChunk("msg_2", "", "Step one."),
	)...)
	assertTrace(t, events,
		"msg_1~Planning.", "plan", "msg_1=Planning.",
		"msg_2~Step one.", "msg_2=Step one.",
	)
}

// An agent can write to an item after it ended. The item opens again with
// all of its text, reasoning reports running again, and nothing is lost. The
// stream then keeps its items open until the turn ends, rather than ending and
// reopening one on every chunk.
func TestACPLateChunkReopensAnEndedItem(t *testing.T) {
	c := liveConversation()
	events := feed(t, c, true, frames(
		thoughtChunk("msg_1", "", "a"),
		messageChunk("msg_1", "", "b"),
		thoughtChunk("msg_1", "", "c"),
		messageChunk("msg_1", "", "d"),
		toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
		messageChunk("msg_2", "", "e"),
	)...)
	assertTrace(t, events,
		"+msg_1", "msg_1~a",
		"msg_1~b", "msg_1=a",
		"msg_1~c", "+msg_1", "msg_1=b", // reopened: it streams again
		"msg_1~d", // the stream interleaves now, so nothing ends early
		"tool call-1 running",
		"msg_2~e",
		// The turn's end completes each item once, with all of its text, and
		// fails the tool it left running.
		"msg_1=bd", "msg_2=e", "msg_1=ac", "tool call-1 failed",
	)
}

// A subagent writes in a stream of its own, under the tool call that runs it.
// Its items end with its next item or with that tool call, and never end its
// parent's: a background subagent writes alongside the agent.
func TestACPSubagentItemsEndApartFromTheirParent(t *testing.T) {
	c := liveConversation()
	events := feed(t, c, true, frames(
		messageChunk("msg_1", "", "Delegating."),
		toolCallChunk("task-1", "", acpsdk.ToolCallStatusInProgress),
		messageChunk("sub_1", "task-1", "Reading."),
		toolCallChunk("sub-call", "task-1", acpsdk.ToolCallStatusInProgress),
		thoughtChunk("sub_2", "task-1", "Hmm."),
		messageChunk("msg_2", "", "Meanwhile."),
		messageChunk("sub_2", "task-1", "Found it."),
		thoughtChunk("msg_3", "", "Still going."),
		toolDoneChunk("sub-call"),
		toolDoneChunk("task-1"),
	)...)
	assertTrace(t, events,
		"msg_1~Delegating.", "tool task-1 running", "msg_1=Delegating.",
		"+sub_1", "sub_1~Reading.",
		"tool sub-call running", "sub_1=Reading.", // the subagent's next item
		"+sub_2", "sub_2~Hmm.",
		"msg_2~Meanwhile.", // the agent writes; the subagent's reasoning stays open
		"+sub_2", "sub_2~Found it.", "sub_2=Hmm.",
		"+msg_3", "msg_3~Still going.", "msg_2=Meanwhile.", // the subagent's message stays open
		"tool sub-call completed",
		"tool task-1 completed", "sub_2=Found it.", // the subagent ends with its tool call
		"msg_3=Still going.",
	)
}

// Items an agent leaves unnamed are sealed when the next item starts
// (sealUnnamed); named ones end here. Interleaved, each completes once, with
// all of its text.
func TestACPNamedAndUnnamedItemsEachCompleteOnce(t *testing.T) {
	c := liveConversation()
	events := feed(t, c, true, frames(
		thoughtChunk("", "", "a"),
		messageChunk("msg_1", "", "b"),
		toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
		toolDoneChunk("call-1"),
		thoughtChunk("", "", "c"),
		messageChunk("msg_2", "", "d"),
	)...)
	assertTrace(t, events,
		"+thought-turn-1", "thought-turn-1~a",
		"thought-turn-1=a", "msg_1~b",
		"tool call-1 running", "msg_1=b",
		"tool call-1 completed",
		"+thought-turn-1-1", "thought-turn-1-1~c",
		"thought-turn-1-1=c", "msg_2~d",
		"msg_2=d",
	)
}

// Stop ends the turn with its last message still streaming. The items that
// ended earlier are not completed a second time.
func TestACPInterruptCompletesOnlyTheItemsStillOpen(t *testing.T) {
	streamed := make(chan struct{})
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, update := range []acpsdk.SessionUpdate{
			thoughtChunk("msg_1", "", "Plan."),
			messageChunk("msg_1", "", "Partial"),
		} {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				return acpsdk.PromptResponse{}, err
			}
		}
		close(streamed)
		for {
			agent.mu.Lock()
			cancelled := agent.cancelCalls > 0
			agent.mu.Unlock()
			if cancelled {
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled}, nil
			}
			select {
			case <-ctx.Done():
				return acpsdk.PromptResponse{}, ctx.Err()
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
	driver := New(Config{
		Harness: domain.HarnessClaudeCode,
		Capabilities: ports.ChatCapabilities{
			ports.ChatCapabilityStreaming: true, ports.ChatCapabilityInterrupt: true,
		},
		Probe:  func(context.Context) error { return nil },
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()

	turn := startTurn(t, opened, "start")
	select {
	case <-streamed:
	case <-time.After(2 * time.Second):
		t.Fatal("the agent did not stream")
	}
	if err := opened.Interrupt(context.Background(), turn); err != nil {
		t.Fatalf("Interrupt: %v", err)
	}
	events := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
	})
	assertTrace(t, events,
		"+msg_1", "msg_1~Plan.",
		"msg_1~Partial", "msg_1=Plan.",
		"msg_1=Partial",
		"turn interrupted",
	)
}

// A replayed session keeps every item open until its turn is rebuilt, so
// replayed events, and the identities they derive, stay as they were.
func TestACPReplayCompletesItemsAtTheTurnEnd(t *testing.T) {
	c := replayConversation()
	c.beginHistoryReplay("session-1")
	for _, update := range []acpsdk.SessionNotification{
		replayUserChunk("session-1", "u1", "hello"),
		{SessionId: "session-1", Update: thoughtChunk("msg_1", "", "Think.")},
		replayAgentChunk("session-1", "msg_1", "Hi."),
		{SessionId: "session-1", Update: toolCallChunk("call-1", "", acpsdk.ToolCallStatusCompleted)},
		replayAgentChunk("session-1", "msg_2", "Done."),
	} {
		if err := c.SessionUpdate(context.Background(), update); err != nil {
			t.Fatalf("SessionUpdate: %v", err)
		}
	}
	if err := c.drainAndFinishReplay(context.Background()); err != nil {
		t.Fatal(err)
	}
	history, err := c.ReadHistory(context.Background())
	if err != nil {
		t.Fatalf("ReadHistory: %v", err)
	}
	scoped := func(id string) string { return c.providerItemID(id) }
	assertTrace(t, history,
		"+"+scoped("msg_1"), scoped("msg_1")+"~Think.",
		scoped("msg_1")+"~Hi.",
		"tool "+scoped("call-1")+" completed",
		scoped("msg_2")+"~Done.",
		scoped("msg_1")+"=Hi.", scoped("msg_2")+"=Done.", scoped("msg_1")+"=Think.",
		"turn recovered",
	)
}

// The completion an update causes carries that update's journaled identity,
// after the update's own events, so it is projected once. Those events keep
// the indices they had before items ended early, so a daemon upgraded during a
// turn, which the host replays the prompt to, drops what the earlier version
// already projected. A replay into records reset as at the prompt's start
// derives the same events with the same identities.
func TestACPEndedItemsShareTheirFrameIdentity(t *testing.T) {
	journaled := func() []acpsdk.SessionNotification {
		notifications := frames(
			thoughtChunk("msg_1", "", "Think."),
			messageChunk("msg_1", "", "Say."),
			toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
		)
		for i := range notifications {
			notifications[i].Meta = map[string]any{persistenthost.ACPEventIDMetaKey: fmt.Sprintf("frame-%d", i+1)}
		}
		return notifications
	}
	identities := func(events []ports.ChatEvent) []string {
		var ids []string
		for _, event := range events {
			ids = append(ids, fmt.Sprintf("%s %s %s", event.ProviderEventID, event.Kind, event.ProviderItemID))
		}
		return ids
	}

	c := liveConversation()
	first := feed(t, c, false, journaled()...)
	want := []string{
		"frame-1:0 activity.started msg_1", "frame-1:1 reasoning.delta msg_1",
		"frame-2:0 message.delta msg_1", "frame-2:1 activity.completed msg_1",
		"frame-3:0 activity.started call-1", "frame-3:1 message.completed msg_1",
	}
	if got := identities(first); !slices.Equal(got, want) {
		t.Fatalf("identities:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}

	// A reconnect resets the turn's records before the host replays it.
	c.mu.Lock()
	c.messages, c.thoughts = map[string]string{}, map[string]string{}
	c.nestedMessages, c.tools = map[string]nestedMessageState{}, map[string]*toolState{}
	c.textStreams, c.settledText = nil, nil
	c.mu.Unlock()
	replayed := feed(t, c, false, journaled()...)
	if got := identities(replayed); !slices.Equal(got, want) {
		t.Fatalf("replayed identities:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

// A daemon upgraded during a turn gets the prompt replayed from its first
// frame, and drops the identities the earlier version already projected. That
// version never ended items early, so a late chunk's delta was the first event
// of its frame. It keeps that identity here: the start of the item it reopens
// comes after it, with the frame's next index, as completions do. Moved, the
// delta would be projected a second time.
func TestACPReopenedItemsKeepTheirDeltaIdentity(t *testing.T) {
	updates := []acpsdk.SessionUpdate{
		thoughtChunk("msg_1", "", "a"),
		toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
		thoughtChunk("msg_1", "", "b"), // late reasoning, after a tool call
		toolCallChunk("task-1", "", acpsdk.ToolCallStatusInProgress),
		messageChunk("sub_1", "task-1", "x"),
		toolCallChunk("sub-call", "task-1", acpsdk.ToolCallStatusInProgress),
		messageChunk("sub_1", "task-1", "y"), // late subagent prose, after its tool call
	}
	journaled := frames(updates...)
	for i := range journaled {
		journaled[i].Meta = map[string]any{persistenthost.ACPEventIDMetaKey: fmt.Sprintf("frame-%d", i+1)}
	}
	// What the earlier version projected for these frames.
	earlier := []string{
		"frame-1:0 activity.started msg_1", "frame-1:1 reasoning.delta msg_1",
		"frame-2:0 activity.started call-1",
		"frame-3:0 reasoning.delta msg_1",
		"frame-4:0 activity.started task-1",
		"frame-5:0 activity.started sub_1", "frame-5:1 activity.text sub_1",
		"frame-6:0 activity.started sub-call",
		"frame-7:0 activity.text sub_1",
	}
	c := liveConversation()
	var got []string
	for _, event := range feed(t, c, false, journaled...) {
		got = append(got, fmt.Sprintf("%s %s %s", event.ProviderEventID, event.Kind, event.ProviderItemID))
	}
	want := []string{
		"frame-1:0 activity.started msg_1", "frame-1:1 reasoning.delta msg_1",
		"frame-2:0 activity.started call-1", "frame-2:1 activity.completed msg_1",
		"frame-3:0 reasoning.delta msg_1", "frame-3:1 activity.started msg_1",
		"frame-4:0 activity.started task-1",
		"frame-5:0 activity.started sub_1", "frame-5:1 activity.text sub_1",
		"frame-6:0 activity.started sub-call", "frame-6:1 activity.completed sub_1",
		"frame-7:0 activity.text sub_1", "frame-7:1 activity.started sub_1",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("identities:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
	for _, identity := range earlier {
		if !slices.Contains(got, identity) {
			t.Fatalf("the earlier version's %q moved; replayed:\n  %s", identity, strings.Join(got, "\n  "))
		}
	}
}

// Work the agent runs on its own between turns settles when that work ends,
// as before: only a turn's items end early.
func TestACPProviderCycleItemsDoNotEndEarly(t *testing.T) {
	c := liveConversation()
	c.activeTurn = ""
	c.providerReportsState = true
	events := feed(t, c, false, frames(
		thoughtChunk("msg_1", "", "Think."),
		messageChunk("msg_1", "", "Say."),
		toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
	)...)
	for _, event := range events {
		if event.Kind == ports.ChatEventMessageCompleted || event.Kind == ports.ChatEventActivityCompleted {
			t.Fatalf("a cycle completed %s early: %s", event.ProviderItemID, event.Kind)
		}
	}
	c.endProviderCycle()
	settled := feed(t, c, false)
	assertTrace(t, settled, "msg_1=Say.", "msg_1=Think.")
}
