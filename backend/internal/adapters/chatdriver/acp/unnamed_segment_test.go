package acp

import (
	"context"
	"io"
	"log/slog"
	"slices"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestACPUnnamedMessagesAndThoughtsSplitAcrossToolCalls(t *testing.T) {
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		send := func(update acpsdk.SessionUpdate) {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update})
		}
		// Step 1: thought -> narration -> two parallel tool calls.
		send(acpsdk.UpdateAgentThoughtText("Think 1a"))
		send(acpsdk.UpdateAgentThoughtText(" Think 1b"))
		send(acpsdk.UpdateAgentMessageText("I'll inspect "))
		send(acpsdk.UpdateAgentMessageText("the files."))
		send(acpsdk.StartToolCall("call-1", "read file A",
			acpsdk.WithStartKind(acpsdk.ToolKindRead),
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
		send(acpsdk.StartToolCall("call-2", "read file B",
			acpsdk.WithStartKind(acpsdk.ToolKindRead),
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
		send(acpsdk.UpdateToolCall("call-1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
		send(acpsdk.UpdateToolCall("call-2", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))

		// Step 2: second thought -> final answer.
		send(acpsdk.UpdateAgentThoughtText("Think 2"))
		send(acpsdk.UpdateAgentMessageText("All done."))
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}

	driver := New(Config{
		Harness:      domain.HarnessAgy,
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

	turn := startTurn(t, opened, "inspect files")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
	})

	type completedMsg struct {
		id   string
		text string
		idx  int
	}
	var msgs []completedMsg
	var thoughts []completedMsg
	call1Idx := -1
	for i, e := range seen {
		switch {
		case e.Kind == ports.ChatEventMessageCompleted:
			msgs = append(msgs, completedMsg{id: e.ProviderItemID, text: e.Text, idx: i})
		case e.Kind == ports.ChatEventActivityCompleted && e.ActivityKind == domain.ActivityKindReasoning:
			thoughts = append(thoughts, completedMsg{id: e.ProviderItemID, text: e.Text, idx: i})
		case e.Kind == ports.ChatEventActivityStarted && e.ProviderItemID == "call-1" && call1Idx == -1:
			call1Idx = i
		}
	}

	if len(msgs) != 2 {
		t.Fatalf("expected 2 completed assistant messages, got %d: %+v", len(msgs), msgs)
	}
	if msgs[0].text != "I'll inspect the files." || msgs[1].text != "All done." {
		t.Fatalf("unexpected message texts: %+v", msgs)
	}
	if msgs[0].id == msgs[1].id {
		t.Fatalf("expected distinct provider item IDs, both were %q", msgs[0].id)
	}
	if call1Idx == -1 || msgs[0].idx >= call1Idx || call1Idx >= msgs[1].idx {
		t.Fatalf("expected first message (%d) before call-1 (%d) before second message (%d)", msgs[0].idx, call1Idx, msgs[1].idx)
	}

	if len(thoughts) != 2 {
		t.Fatalf("expected 2 completed reasoning activities, got %d: %+v", len(thoughts), thoughts)
	}
	if thoughts[0].text != "Think 1a Think 1b" || thoughts[1].text != "Think 2" {
		t.Fatalf("unexpected thought texts: %+v", thoughts)
	}
	if thoughts[0].id == thoughts[1].id {
		t.Fatalf("expected distinct thought item IDs, both were %q", thoughts[0].id)
	}
}

func TestACPExistingToolUpdateAndNestedToolDoNotSplitUnnamedMessage(t *testing.T) {
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		send := func(update acpsdk.SessionUpdate) {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update})
		}
		// Start a background tool first.
		send(acpsdk.StartToolCall("call-bg", "run tests",
			acpsdk.WithStartKind(acpsdk.ToolKindExecute),
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))

		// Stream a single unnamed message while the existing tool updates and a
		// nested subagent tool starts. Neither should split the parent's message.
		send(acpsdk.UpdateAgentMessageText("Part 1 "))
		send(acpsdk.UpdateToolCall("call-bg", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
		nested := acpsdk.StartToolCall("sub-call", "nested read",
			acpsdk.WithStartKind(acpsdk.ToolKindRead),
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
		nested.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": "call-bg"}}
		send(nested)
		send(acpsdk.UpdateAgentMessageText("Part 2."))
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}

	driver := New(Config{
		Harness:      domain.HarnessAgy,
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

	turn := startTurn(t, opened, "run tests")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
	})

	var completed []ports.ChatEvent
	for _, e := range seen {
		if e.Kind == ports.ChatEventMessageCompleted {
			completed = append(completed, e)
		}
	}
	if len(completed) != 1 || completed[0].Text != "Part 1 Part 2." {
		t.Fatalf("expected 1 unsplit message 'Part 1 Part 2.', got %+v", completed)
	}
}

// The frame order agy 1.5.27 sends when a background command finishes inside
// the prompt: its reply, usage, the known tool's completion, then a new reply.
func TestACPAgyUsageUpdateEndsUnnamedReply(t *testing.T) {
	for _, tc := range []struct {
		harness domain.AgentHarness
		want    []string
	}{
		{domain.HarnessAgy, []string{"Started.", "\n\nFinished."}},
		{domain.HarnessQwen, []string{"Started.\n\nFinished."}},
	} {
		t.Run(string(tc.harness), func(t *testing.T) {
			agent := &fakeAgent{}
			agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
				send := func(update acpsdk.SessionUpdate) {
					_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update})
				}
				send(acpsdk.UpdateAgentThoughtText("Start it in the background."))
				send(usageUpdate())
				send(acpsdk.StartToolCall("call-bg", "sleep 25 && echo done",
					acpsdk.WithStartKind(acpsdk.ToolKindExecute),
					acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
				send(acpsdk.UpdateAgentMessageText("Started."))
				send(usageUpdate())
				send(acpsdk.UpdateToolCall("call-bg", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
				send(acpsdk.UpdateAgentMessageText("\n\nFinished."))
				send(usageUpdate())
				return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
			}

			driver := New(Config{
				Harness:      tc.harness,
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

			turn := startTurn(t, opened, "run it in the background")
			seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
				return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
			})

			var got []string
			ids := map[string]bool{}
			for _, e := range seen {
				if e.Kind == ports.ChatEventMessageCompleted {
					got = append(got, e.Text)
					ids[e.ProviderItemID] = true
				}
			}
			if !slices.Equal(got, tc.want) || len(ids) != len(tc.want) {
				t.Fatalf("completed messages = %q in %d items, want %q", got, len(ids), tc.want)
			}
		})
	}
}

func TestACPProviderCycleUnnamedMessagesSplitAcrossToolCalls(t *testing.T) {
	setProviderCycleWaits(t, 40*time.Millisecond, time.Minute)

	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessAgy,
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

	push := func(update acpsdk.SessionUpdate) {
		t.Helper()
		if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
			SessionId: acpsdk.SessionId(opened.ProviderConversationID()), Update: update,
		}); err != nil {
			t.Fatalf("session/update: %v", err)
		}
	}

	push(acpsdk.UpdateAgentMessageText("Checking background output."))
	push(acpsdk.StartToolCall("cycle-call", "inspect log",
		acpsdk.WithStartKind(acpsdk.ToolKindRead),
		acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted)))
	push(acpsdk.UpdateAgentMessageText("Looks clean."))
	push(usageUpdate())

	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventProviderState && e.ThreadState != nil && e.ThreadState.Status == domain.ThreadStatusIdle
	})

	var completed []ports.ChatEvent
	for _, e := range seen {
		if e.Kind == ports.ChatEventMessageCompleted {
			completed = append(completed, e)
		}
	}
	if len(completed) != 2 {
		t.Fatalf("expected 2 completed cycle messages, got %d: %+v", len(completed), completed)
	}
	if completed[0].Text != "Checking background output." || completed[1].Text != "Looks clean." {
		t.Fatalf("unexpected cycle message texts: %+v", completed)
	}
	if completed[0].ProviderItemID == completed[1].ProviderItemID {
		t.Fatalf("expected distinct cycle message IDs, both were %q", completed[0].ProviderItemID)
	}
}

func TestACPExplicitMessageIDPreservedAndUnseenToolUpdateSealsUnnamed(t *testing.T) {
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		send := func(update acpsdk.SessionUpdate) {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update})
		}
		// Unnamed message sealed by a previously unseen ToolCallUpdate (no prior StartToolCall).
		send(acpsdk.UpdateAgentMessageText("Before unseen tool."))
		send(acpsdk.UpdateToolCall("unseen-call", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
		send(acpsdk.UpdateAgentMessageText("After unseen tool."))

		// Explicit MessageId must keep its exact provider ID across a tool call.
		explicitID := "provider-msg-42"
		send(acpsdk.SessionUpdate{AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
			SessionUpdate: "agent_message_chunk",
			MessageId:     &explicitID,
			Content:       acpsdk.TextBlock("Explicit "),
		}})
		send(acpsdk.StartToolCall("call-after-explicit", "noop",
			acpsdk.WithStartKind(acpsdk.ToolKindOther),
			acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted)))
		send(acpsdk.SessionUpdate{AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
			SessionUpdate: "agent_message_chunk",
			MessageId:     &explicitID,
			Content:       acpsdk.TextBlock("reply."),
		}})
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}

	driver := New(Config{
		Harness:      domain.HarnessAgy,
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

	turn := startTurn(t, opened, "check explicit and unseen")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
	})

	// The named message ends at the tool call and reopens after it, so count items, not completions.
	byText := map[string]string{}
	finalText := map[string]string{}
	var items []string
	for _, e := range seen {
		if e.Kind == ports.ChatEventMessageCompleted {
			if _, ok := finalText[e.ProviderItemID]; !ok {
				items = append(items, e.ProviderItemID)
			}
			finalText[e.ProviderItemID] = e.Text
			byText[e.Text] = e.ProviderItemID
		}
	}
	if len(items) != 3 {
		t.Fatalf("expected 3 completed messages, got %d: %+v", len(items), finalText)
	}
	if byText["Before unseen tool."] == "" || byText["After unseen tool."] == "" || byText["Before unseen tool."] == byText["After unseen tool."] {
		t.Fatalf("expected distinct IDs around unseen tool update, got %+v", byText)
	}
	if finalText["provider-msg-42"] != "Explicit reply." {
		t.Fatalf("expected explicit MessageId 'provider-msg-42' to complete with \"Explicit reply.\", got %+v", finalText)
	}
}

// A named chunk is its own timeline item, so it seals an open unnamed item of
// the same kind: the unnamed text after it must not reopen the one before it.
func TestACPNamedChunkSealsOpenUnnamedItem(t *testing.T) {
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		send := func(update acpsdk.SessionUpdate) {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update})
		}
		thoughtID, messageID := "named-thought", "named-message"
		send(acpsdk.UpdateAgentThoughtText("Think before"))
		send(acpsdk.SessionUpdate{AgentThoughtChunk: &acpsdk.SessionUpdateAgentThoughtChunk{
			SessionUpdate: "agent_thought_chunk", MessageId: &thoughtID, Content: acpsdk.TextBlock("Think named"),
		}})
		send(acpsdk.UpdateAgentThoughtText("Think after"))
		send(acpsdk.UpdateAgentMessageText("Before"))
		send(acpsdk.SessionUpdate{AgentMessageChunk: &acpsdk.SessionUpdateAgentMessageChunk{
			SessionUpdate: "agent_message_chunk", MessageId: &messageID, Content: acpsdk.TextBlock("Middle"),
		}})
		send(acpsdk.UpdateAgentMessageText("After"))
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}

	driver := New(Config{
		Harness:      domain.HarnessAgy,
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

	turn := startTurn(t, opened, "mix named and unnamed chunks")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn
	})

	messages, thoughts := map[string]string{}, map[string]string{}
	for _, e := range seen {
		switch {
		case e.Kind == ports.ChatEventMessageCompleted:
			messages[e.Text] = e.ProviderItemID
		case e.Kind == ports.ChatEventActivityCompleted && e.ActivityKind == domain.ActivityKindReasoning:
			thoughts[e.Text] = e.ProviderItemID
		}
	}
	for _, want := range []struct {
		kind  string
		items map[string]string
		texts [3]string
	}{
		{"message", messages, [3]string{"Before", "Middle", "After"}},
		{"thought", thoughts, [3]string{"Think before", "Think named", "Think after"}},
	} {
		if len(want.items) != 3 {
			t.Fatalf("%s items = %v, want %q as three separate items", want.kind, want.items, want.texts)
		}
		before, after := want.items[want.texts[0]], want.items[want.texts[2]]
		if before == "" || after == "" || before == after {
			t.Fatalf("%s items = %v, want the unnamed text before and after the named one apart", want.kind, want.items)
		}
	}
}
