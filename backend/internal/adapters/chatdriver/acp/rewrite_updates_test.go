package acp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestRewriteUpdatesRunsBeforeTheUpdateIsRead(t *testing.T) {
	agent := &fakeAgent{}
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		for _, update := range []acpsdk.SessionUpdate{
			acpsdk.StartToolCall("launch", "Delegate", acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)),
			acpsdk.StartToolCall("child-step", "ls", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted)),
			acpsdk.StartToolCall("dropped", "noise", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted)),
		} {
			if err := agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
				t.Errorf("session/update: %v", err)
			}
		}
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:      domain.HarnessCopilot,
		Capabilities: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:        func(context.Context) error { return nil },
		Launch:       func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		RewriteUpdates: func() UpdateRewriter {
			return func(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
				if update.ToolCall == nil {
					return []acpsdk.SessionUpdate{update}
				}
				switch update.ToolCall.ToolCallId {
				case "dropped":
					return nil
				case "child-step":
					update.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": "launch"}}
					report := acpsdk.StartToolCall("report", "SubagentHandback", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
					report.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": "launch", "toolName": "SubagentHandback"}}
					return []acpsdk.SessionUpdate{update, report}
				case "launch":
					update.ToolCall.Meta = map[string]any{"claudeCode": map[string]any{"toolName": "Task", "background": true}}
				}
				return []acpsdk.SessionUpdate{update}
			}
		},
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)

	startTurn(t, opened, "Delegate.")
	seen := collectUntil(t, opened.Events(), func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventTurnCompleted })
	details := map[string]map[string]any{}
	for _, e := range seen {
		if e.ProviderItemID == "" {
			continue
		}
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		details[e.ProviderItemID] = detail
	}
	if _, ok := details[conv.providerItemID("dropped")]; ok {
		t.Fatal("an update the rewrite drops must not be read")
	}
	launch := details[conv.providerItemID("launch")]
	if launch["providerToolName"] != "Task" || launch["background"] != true {
		t.Fatalf("launch detail = %v", launch)
	}
	for _, id := range []string{"child-step", "report"} {
		if detail := details[conv.providerItemID(id)]; detail["parentProviderItemId"] != conv.providerItemID("launch") {
			t.Fatalf("%s detail = %v; want it under the launch", id, detail)
		}
	}
	if details[conv.providerItemID("report")]["providerToolName"] != "SubagentHandback" {
		t.Fatalf("report detail = %v", details[conv.providerItemID("report")])
	}
}

func rewriteTestConversation(rewrite UpdateRewriter) *conversation {
	return &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "s", activeTurn: "turn-1", events: make(chan ports.ChatEvent, 32),
		messages: map[string]string{}, thoughts: map[string]string{},
		nestedMessages: map[string]nestedMessageState{}, tools: map[string]*toolState{},
		rewriteUpdate: rewrite,
	}
}

func drainEvents(conv *conversation) []ports.ChatEvent {
	var out []ports.ChatEvent
	for len(conv.events) > 0 {
		out = append(out, <-conv.events)
	}
	return out
}

func TestRewrittenUpdatesGiveEachEventItsOwnID(t *testing.T) {
	conv := rewriteTestConversation(func(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
		report := acpsdk.StartToolCall("report", "SubagentHandback", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))
		return []acpsdk.SessionUpdate{update, report}
	})
	err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: "s", Meta: map[string]any{persistenthost.ACPEventIDMetaKey: "ev1"},
		Update: acpsdk.StartToolCall("child", "Read", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted)),
	})
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, e := range drainEvents(conv) {
		if e.ProviderEventID == "" {
			continue
		}
		if seen[e.ProviderEventID] {
			t.Fatalf("event id %q given twice", e.ProviderEventID)
		}
		seen[e.ProviderEventID] = true
	}
	if !seen["ev1:0"] || !seen["ev1:1"] {
		t.Fatalf("event ids = %v; want ev1:0 and ev1:1, one per update", seen)
	}
}

func childMeta(parent string) map[string]any {
	if parent == "" {
		return nil
	}
	return map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent}}
}

func TestChildReasoningFilesUnderItsLaunchApartFromTheParents(t *testing.T) {
	conv := rewriteTestConversation(nil)
	think := func(parent string) ports.ChatEvent {
		t.Helper()
		update := acpsdk.UpdateAgentThoughtText("Thinking.")
		update.AgentThoughtChunk.Meta = childMeta(parent)
		if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: update}); err != nil {
			t.Fatal(err)
		}
		return drainEvents(conv)[0]
	}
	parent, child := think(""), think("launch")
	var detail map[string]any
	_ = json.Unmarshal(child.Detail, &detail)
	if child.Kind != ports.ChatEventActivityStarted || detail["parentProviderItemId"] != conv.providerItemID("launch") {
		t.Fatalf("child reasoning = %+v %v; want its own row under its launch", child, detail)
	}
	if parent.ProviderItemID != conv.providerItemID("thought-turn-1") || len(parent.Detail) != 0 {
		t.Fatalf("parent reasoning = %+v; want the turn's fallback id and no parent", parent)
	}

	// The turn's settle completes both; the child's keeps its launch.
	conv.settleOpenItems("turn-1", nil)
	settled := map[string]map[string]any{}
	for _, e := range drainEvents(conv) {
		if e.ActivityKind == domain.ActivityKindReasoning && e.Kind == ports.ChatEventActivityCompleted {
			var detail map[string]any
			_ = json.Unmarshal(e.Detail, &detail)
			settled[e.ProviderItemID] = detail
		}
	}
	if got := settled[child.ProviderItemID]; got["parentProviderItemId"] != conv.providerItemID("launch") {
		t.Fatalf("settled child reasoning detail = %v; want it still under its launch", got)
	}
	if got, ok := settled[parent.ProviderItemID]; !ok || got != nil {
		t.Fatalf("settled parent reasoning detail = %v (seen %v); want none", got, ok)
	}
}

func TestChildMessagesWithoutIDsStayApart(t *testing.T) {
	conv := rewriteTestConversation(nil)
	say := func(parent, text string) string {
		t.Helper()
		update := acpsdk.UpdateAgentMessageText(text)
		update.AgentMessageChunk.Meta = childMeta(parent)
		if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: update}); err != nil {
			t.Fatal(err)
		}
		events := drainEvents(conv)
		return events[len(events)-1].ProviderItemID
	}
	a1, b, a2, parent := say("launch-a", "A "), say("launch-b", "B"), say("launch-a", "again"), say("", "Done.")
	if a1 != a2 {
		t.Fatalf("one child's chunks = %q, %q; want one message", a1, a2)
	}
	if a1 == b || a1 == parent || b == parent {
		t.Fatalf("ids = %q %q %q; want each child's message and the parent's apart", a1, b, parent)
	}
	if parent != conv.providerItemID("assistant-turn-1") {
		t.Fatalf("parent message id = %q; want the turn's fallback", parent)
	}
	if conv.nestedMessages[a1].text != "A again" {
		t.Fatalf("child A's text = %+v", conv.nestedMessages[a1])
	}
}

// A child's reasoning between turns opens a provider cycle. A turn that starts
// detaches the cycle and settles its reasoning, which keeps its launch, as does
// a delta that arrives after the detach.
func TestChildReasoningInACycleKeepsItsLaunchWhenTheCycleSettles(t *testing.T) {
	setProviderCycleWaits(t, time.Hour, time.Hour)
	conv := rewriteTestConversation(nil)
	conv.activeTurn = ""
	think := acpsdk.UpdateAgentThoughtText("Thinking.")
	think.AgentThoughtChunk.Meta = childMeta("launch")
	if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: think}); err != nil {
		t.Fatal(err)
	}
	drainEvents(conv)
	conv.mu.Lock()
	cycle := conv.detachProviderCycleLocked()
	conv.mu.Unlock()
	if cycle == nil {
		t.Fatal("a child's reasoning between turns opens a cycle")
	}
	conv.cycleStateMu.Lock()
	conv.emitEndedCycle(cycle)
	conv.cycleStateMu.Unlock()
	var ids []string
	for id := range cycle.settled.thoughts {
		ids = append(ids, id)
	}
	if len(ids) != 1 {
		t.Fatalf("settled thoughts = %v", cycle.settled.thoughts)
	}
	// The parent the detach carried, not the delta's, files the late completion.
	_, lateSettle := conv.appendItemText(cycle, itemThought, ids[0], "", " More.")
	conv.emitSettledCycle(lateSettle)
	var completions int
	for _, e := range drainEvents(conv) {
		if e.Kind != ports.ChatEventActivityCompleted || e.ActivityKind != domain.ActivityKindReasoning {
			continue
		}
		completions++
		var detail map[string]any
		_ = json.Unmarshal(e.Detail, &detail)
		if detail["parentProviderItemId"] != conv.providerItemID("launch") {
			t.Fatalf("cycle reasoning completed as %+v %v; want it still under its launch", e, detail)
		}
	}
	if completions != 2 {
		t.Fatalf("reasoning completions = %d; want the cycle's and the late delta's", completions)
	}
}

func TestChildReasoningFilesUnderItsLaunch(t *testing.T) {
	conv := rewriteTestConversation(nil)
	// thought sends one thought chunk and returns the activity it started,
	// picked by its item id from all the events the chunk emitted.
	thought := func(id, parent string) ports.ChatEvent {
		t.Helper()
		update := acpsdk.UpdateAgentThoughtText("Thinking.")
		update.AgentThoughtChunk.MessageId = &id
		if parent != "" {
			update.AgentThoughtChunk.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent}}
		}
		if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: update}); err != nil {
			t.Fatal(err)
		}
		var started *ports.ChatEvent
		for len(conv.events) > 0 {
			if e := <-conv.events; e.Kind == ports.ChatEventActivityStarted && e.ProviderItemID == conv.providerItemID(id) {
				started = &e
			}
		}
		if started == nil {
			t.Fatalf("thought %s started no activity", id)
		}
		return *started
	}
	child := thought("t-child", "launch")
	var detail map[string]any
	_ = json.Unmarshal(child.Detail, &detail)
	if child.ActivityKind != domain.ActivityKindReasoning || detail["parentProviderItemId"] != conv.providerItemID("launch") {
		t.Fatalf("child reasoning = %+v %v; want it under its launch", child, detail)
	}
	parent := thought("t-parent", "")
	if parent.ActivityKind != domain.ActivityKindReasoning || len(parent.Detail) != 0 {
		t.Fatalf("parent reasoning = %+v; want a reasoning row with no detail", parent)
	}

	// The turn's settle completes both; the child's keeps its launch.
	conv.settleOpenItems("turn-1", nil)
	settled := map[string]map[string]any{}
	for len(conv.events) > 0 {
		if e := <-conv.events; e.ActivityKind == domain.ActivityKindReasoning && e.Kind == ports.ChatEventActivityCompleted {
			var detail map[string]any
			_ = json.Unmarshal(e.Detail, &detail)
			settled[e.ProviderItemID] = detail
		}
	}
	if got := settled[child.ProviderItemID]; got["parentProviderItemId"] != conv.providerItemID("launch") {
		t.Fatalf("settled child reasoning detail = %v; want it still under its launch", got)
	}
	if got, ok := settled[parent.ProviderItemID]; !ok || got != nil {
		t.Fatalf("settled parent reasoning detail = %v (seen %v); want none", got, ok)
	}
}

func TestChildReasoningWithoutIDsStaysApart(t *testing.T) {
	conv := rewriteTestConversation(nil)
	// Each chunk carries no message id: the parent's, then two children's.
	parents := map[string]string{}
	for _, parent := range []string{"", "launch-a", "launch-b", "launch-a"} {
		update := acpsdk.UpdateAgentThoughtText("Thinking.")
		if parent != "" {
			update.AgentThoughtChunk.Meta = map[string]any{"claudeCode": map[string]any{"parentToolUseId": parent}}
		}
		if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: update}); err != nil {
			t.Fatal(err)
		}
		for len(conv.events) > 0 {
			if e := <-conv.events; e.Kind == ports.ChatEventActivityStarted {
				var detail map[string]any
				_ = json.Unmarshal(e.Detail, &detail)
				launch, _ := detail["parentProviderItemId"].(string)
				if _, seen := parents[e.ProviderItemID]; seen {
					t.Fatalf("reasoning %s started twice", e.ProviderItemID)
				}
				parents[e.ProviderItemID] = launch
			}
		}
	}
	if len(parents) != 3 {
		t.Fatalf("reasoning rows = %v; want the parent's and one per child", parents)
	}
	want := map[string]bool{"": true, conv.providerItemID("launch-a"): true, conv.providerItemID("launch-b"): true}
	for id, launch := range parents {
		if !want[launch] {
			t.Fatalf("reasoning %s filed under %q", id, launch)
		}
		delete(want, launch)
		// A child's later chunk grows its own row.
		if launch == conv.providerItemID("launch-a") && conv.thoughts[id] != "Thinking.Thinking." {
			t.Fatalf("launch-a reasoning = %q; want both of its chunks", conv.thoughts[id])
		}
	}
}

func TestUpdatesWithoutAnEventIDCarryNone(t *testing.T) {
	conv := rewriteTestConversation(func(update acpsdk.SessionUpdate) []acpsdk.SessionUpdate {
		return []acpsdk.SessionUpdate{update, update}
	})
	if err := conv.SessionUpdate(context.Background(), acpsdk.SessionNotification{SessionId: "s",
		Update: acpsdk.StartToolCall("child", "Read", acpsdk.WithStartStatus(acpsdk.ToolCallStatusCompleted))}); err != nil {
		t.Fatal(err)
	}
	for len(conv.events) > 0 {
		if e := <-conv.events; e.ProviderEventID != "" {
			t.Fatalf("event id = %q; an update without one must carry none", e.ProviderEventID)
		}
	}
}
