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

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func subagentMeta(parent string) map[string]any {
	if parent == "" {
		return nil
	}
	return map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent}}
}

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

// textTrace: "+id" started, "id~delta" streamed, "id=text" completed with its text,
// "tool id status", "plan", "turn state".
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

// Claude's ACP agent names a model response's reasoning and prose with the same id.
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
		"msg_1~I'll check.", "msg_1=Looking.",
		"tool call-1 running", "msg_1=I'll check.",
		"tool call-1 completed",
		"+msg_2", "msg_2~Done.",
		"msg_2~All ", "msg_2=Done.",
		"msg_2~good.",
		"msg_2=All good.",
		"turn completed",
	)
	for _, event := range events {
		if (event.Kind == ports.ChatEventMessageCompleted || event.Kind == ports.ChatEventActivityCompleted) && event.ProviderTurnID != turn {
			t.Fatalf("%s for %s is in turn %q, want %q", event.Kind, event.ProviderItemID, event.ProviderTurnID, turn)
		}
	}
}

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

// An update for a tool never seen starting is the next item; one for a known
// tool is not, and leaves the message being written open.
func TestACPUnseenToolUpdateEndsTheMessageBeforeIt(t *testing.T) {
	c := liveConversation()
	events := feed(t, c, true, frames(
		messageChunk("msg_1", "", "Checking."),
		acpsdk.UpdateToolCall("call-1", acpsdk.WithUpdateKind(acpsdk.ToolKindExecute), acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusInProgress)),
		messageChunk("msg_2", "", "Meanwhile."),
		acpsdk.UpdateToolCall("call-1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusInProgress)),
		messageChunk("msg_2", "", " Done."),
	)...)
	assertTrace(t, events,
		"msg_1~Checking.", "tool call-1 running", "msg_1=Checking.",
		"msg_2~Meanwhile.", "tool call-1 running", "msg_2~ Done.",
		"msg_2=Meanwhile. Done.", "tool call-1 failed",
	)
}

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
		"msg_1~c", "+msg_1", "msg_1=b",
		"msg_1~d", // the stream interleaves, so nothing ends early
		"tool call-1 running",
		"msg_2~e",
		"msg_1=bd", "msg_2=e", "msg_1=ac", "tool call-1 failed",
	)
}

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
		"tool sub-call running", "sub_1=Reading.",
		"+sub_2", "sub_2~Hmm.",
		"msg_2~Meanwhile.", // the agent writes; the subagent's reasoning stays open
		"+sub_2", "sub_2~Found it.", "sub_2=Hmm.",
		"+msg_3", "msg_3~Still going.", "msg_2=Meanwhile.",
		"tool sub-call completed",
		"tool task-1 completed", "sub_2=Found it.",
		"msg_3=Still going.",
	)
}

// sealUnnamed completes unnamed items and followTextItem named ones; neither completes the other's.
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

// Replay ends nothing early, so replayed event identities stay the same.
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

// Completions follow the update's own events, which keep the indices an earlier daemon
// version journaled, so a host replay after an upgrade projects nothing twice.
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
		"frame-2:0 message.delta msg_1", "frame-2:end:1:msg_1 activity.completed msg_1",
		"frame-3:0 activity.started call-1", "frame-3:end:0:msg_1 message.completed msg_1",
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

// An earlier version journaled a late chunk's delta at index 0; the reopen start must not
// take that index, or a replay after an upgrade projects the delta twice.
func TestACPReopenedItemsKeepTheirDeltaIdentity(t *testing.T) {
	updates := []acpsdk.SessionUpdate{
		thoughtChunk("msg_1", "", "a"),
		toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
		thoughtChunk("msg_1", "", "b"),
		toolCallChunk("task-1", "", acpsdk.ToolCallStatusInProgress),
		messageChunk("sub_1", "task-1", "x"),
		toolCallChunk("sub-call", "task-1", acpsdk.ToolCallStatusInProgress),
		messageChunk("sub_1", "task-1", "y"),
	}
	journaled := frames(updates...)
	for i := range journaled {
		journaled[i].Meta = map[string]any{persistenthost.ACPEventIDMetaKey: fmt.Sprintf("frame-%d", i+1)}
	}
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
		"frame-2:0 activity.started call-1", "frame-2:end:1:msg_1 activity.completed msg_1",
		"frame-3:0 reasoning.delta msg_1", "frame-3:reopen:1:msg_1 activity.started msg_1",
		"frame-4:0 activity.started task-1",
		"frame-5:0 activity.started sub_1", "frame-5:1 activity.text sub_1",
		"frame-6:0 activity.started sub-call", "frame-6:end:2:sub_1 activity.completed sub_1",
		"frame-7:0 activity.text sub_1", "frame-7:reopen:2:sub_1 activity.started sub_1",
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

// A rewrite turns one journaled notification into several updates that number
// their events from one count. An item an update ends takes none of it, so the
// next update's events keep the indices an earlier version journaled.
func TestACPEndedItemsLeaveARewrittenFrameItsIndices(t *testing.T) {
	journaled := func(id string, update acpsdk.SessionUpdate) acpsdk.SessionNotification {
		return acpsdk.SessionNotification{Update: update, Meta: map[string]any{persistenthost.ACPEventIDMetaKey: id}}
	}
	c := liveConversation()
	feed(t, c, false, journaled("frame-1", messageChunk("msg_1", "", "a")))
	index := new(int)
	for _, update := range []acpsdk.SessionUpdate{
		toolCallChunk("call-1", "", acpsdk.ToolCallStatusInProgress),
		messageChunk("msg_2", "", "b"),
	} {
		if err := c.processUpdateFrom(journaled("frame-2", update), index); err != nil {
			t.Fatalf("processUpdateFrom: %v", err)
		}
	}
	var got []string
	for _, event := range feed(t, c, false) {
		got = append(got, fmt.Sprintf("%s %s %s", event.ProviderEventID, event.Kind, event.ProviderItemID))
	}
	want := []string{
		"frame-2:0 activity.started call-1", "frame-2:end:0:msg_1 message.completed msg_1",
		"frame-2:1 message.delta msg_2",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("identities:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

// A completion's detail replaces the row's, so a subagent's reasoning that ends
// early, or reopens, must still name its launch or it leaves the subagent.
func TestACPEndedChildReasoningKeepsItsLaunch(t *testing.T) {
	c := liveConversation()
	events := feed(t, c, false, frames(
		toolCallChunk("task-1", "", acpsdk.ToolCallStatusInProgress),
		thoughtChunk("sub_r", "task-1", "a"),
		toolCallChunk("sub-call", "task-1", acpsdk.ToolCallStatusInProgress),
		thoughtChunk("sub_r", "task-1", "b"),
	)...)
	var linked []string
	for _, event := range events {
		if event.ProviderItemID != "sub_r" || event.ActivityKind != domain.ActivityKindReasoning {
			continue
		}
		if event.Kind != ports.ChatEventActivityStarted && event.Kind != ports.ChatEventActivityCompleted {
			continue
		}
		if !strings.Contains(string(event.Detail), `"parentProviderItemId":"task-1"`) {
			t.Fatalf("%s for sub_r lost its launch: detail %s", event.Kind, event.Detail)
		}
		linked = append(linked, string(event.Kind))
	}
	want := []string{"activity.started", "activity.completed", "activity.started"}
	if !slices.Equal(linked, want) {
		t.Fatalf("sub_r events = %v, want %v", linked, want)
	}
}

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
