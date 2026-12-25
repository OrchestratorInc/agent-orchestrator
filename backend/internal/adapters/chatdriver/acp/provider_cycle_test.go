package acp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The wire shape below is an anonymized replay of what `agy acp` 1.5.14 sends:
// a turn ends with end_turn while a command it ran with WaitMsBeforeAsync is
// still in progress; when the command finishes, agy runs a model cycle on its
// own, with no prompt, no messageId, and no start or end marker, and closes
// each model response with a usage_update.
func TestACPProviderCycleAfterTurnSettlesAndStaysOutOfTheNextTurn(t *testing.T) {
	setProviderCycleWaits(t, 50*time.Millisecond, time.Minute)

	agent := &fakeAgent{}
	var prompts int
	var promptMu sync.Mutex
	agent.customPrompt = func(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
		promptMu.Lock()
		prompts++
		n := prompts
		promptMu.Unlock()
		send := func(update acpsdk.SessionUpdate) {
			_ = agent.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update})
		}
		if n == 1 {
			send(acpsdk.UpdateAgentThoughtText("Checking the change."))
			send(acpsdk.UpdateAgentMessageText("Started the checks; waiting for them to finish."))
			send(acpsdk.StartToolCall("call-bg", "run checks",
				acpsdk.WithStartKind(acpsdk.ToolKindExecute),
				acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress),
				acpsdk.WithStartRawInput(map[string]any{"CommandLine": "run checks", "WaitMsBeforeAsync": 500})))
			send(usageUpdate())
			return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
		}
		send(acpsdk.UpdateAgentMessageText("Reply to the user."))
		send(usageUpdate())
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	driver := New(Config{
		Harness:          domain.HarnessAgy,
		Capabilities:     ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityTools: true},
		Probe:            func(context.Context) error { return nil },
		Launch:           func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "fake"}, nil },
		ToolsOutliveTurn: true,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	driver.useTestProcess(fakeSpawn(agent))
	opened, err := driver.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer opened.Close()
	conv := opened.(*conversation)
	events := opened.Events()
	push := func(update acpsdk.SessionUpdate) {
		t.Helper()
		if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
			SessionId: acpsdk.SessionId(opened.ProviderConversationID()), Update: update,
		}); err != nil {
			t.Fatalf("session/update: %v", err)
		}
	}

	// Turn 1 ends with the command still running in the background.
	turn1 := startTurn(t, opened, "run the checks")
	seen := collectUntil(t, events, func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn1
	})
	seen = append(seen, collectUntil(t, events, func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventControllerState && e.ControllerState == ports.ChatControllerReady
	})...)
	for _, e := range seen {
		if e.ProviderItemID == conv.providerItemID("call-bg") && e.ActivityStatus == domain.ActivityStatusFailed {
			t.Fatalf("a command still running in the background was failed at turn end: %+v", e)
		}
	}
	if tasks, _ := conv.BackgroundTasks(context.Background()); len(tasks) != 1 || tasks[0].ID != "call-bg" || tasks[0].State != "running" ||
		tasks[0].Kind != "shell" || tasks[0].Command != "run checks" {
		t.Fatalf("background tasks after turn end = %+v, want call-bg running", tasks)
	}
	if ok, _ := conv.CanHibernate(context.Background()); ok {
		t.Fatal("session could hibernate while its background command runs")
	}

	// The command finishes, and agy answers it on its own.
	push(acpsdk.UpdateToolCall("call-bg", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted),
		acpsdk.WithUpdateRawOutput(map[string]any{"output": "Command exited with code 0.", "exit_code": 0})))
	push(acpsdk.UpdateAgentThoughtText("The checks finished."))
	push(acpsdk.UpdateAgentMessageText("All checks passed. "))
	push(acpsdk.StartToolCall("call-2", "git status",
		acpsdk.WithStartKind(acpsdk.ToolKindExecute), acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
	push(acpsdk.UpdateToolCall("call-2", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
	push(acpsdk.UpdateAgentMessageText("Nothing else to do."))
	push(usageUpdate())

	cycle1 := collectUntil(t, events, isProviderState(domain.ThreadStatusIdle))
	if tasks, _ := conv.BackgroundTasks(context.Background()); len(tasks) != 1 || tasks[0].State != "completed" {
		t.Fatalf("background tasks after the command finished = %+v, want completed", tasks)
	}
	if !hasEvent(cycle1, isProviderState(domain.ThreadStatusActive)) {
		t.Fatal("the agent's own cycle never reported the agent as working")
	}
	var cycleMessages []ports.ChatEvent
	for _, e := range cycle1 {
		if e.Kind == ports.ChatEventMessageCompleted {
			cycleMessages = append(cycleMessages, e)
		}
	}
	if len(cycleMessages) != 2 ||
		cycleMessages[0].Text != "All checks passed. " || cycleMessages[0].ProviderTurnID != "" ||
		cycleMessages[1].Text != "Nothing else to do." || cycleMessages[1].ProviderTurnID != "" ||
		cycleMessages[0].ProviderItemID == cycleMessages[1].ProviderItemID {
		t.Fatalf("cycle messages = %+v", cycleMessages)
	}
	message1 := cycleMessages[0]
	if strings.HasSuffix(message1.ProviderItemID, "assistant-") || strings.HasSuffix(cycleMessages[1].ProviderItemID, "assistant-") {
		t.Fatalf("cycle messages use the shared turn-less id %q / %q", message1.ProviderItemID, cycleMessages[1].ProviderItemID)
	}
	if !hasEvent(cycle1, func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventActivityCompleted && e.ActivityKind == domain.ActivityKindReasoning &&
			e.ActivityStatus == domain.ActivityStatusCompleted && e.Text == "The checks finished."
	}) {
		t.Fatal("the cycle's reasoning was left running")
	}
	for _, e := range cycle1 {
		if e.ProviderTurnID == turn1 {
			t.Fatalf("the agent's own cycle was attributed to the finished turn: %+v", e)
		}
	}

	// A later cycle is its own message, not more text on the first one.
	push(acpsdk.UpdateAgentMessageText("Second note."))
	push(usageUpdate())
	message2 := settledMessage(t, collectUntil(t, events, isProviderState(domain.ThreadStatusIdle)))
	if message2.ProviderItemID == message1.ProviderItemID || message2.Text != "Second note." {
		t.Fatalf("second cycle message = %+v, first = %+v", message2, message1)
	}

	// A cycle still streaming when the user sends is settled before the turn
	// starts, and the turn's own reply does not join it.
	push(acpsdk.UpdateAgentMessageText("Still looking"))
	open := collectUntil(t, events, func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventMessageDelta })
	openID := open[len(open)-1].ProviderItemID
	turn2 := startTurn(t, opened, "what next?")
	next := collectUntil(t, events, func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventTurnCompleted && e.ProviderTurnID == turn2
	})
	settledAt, startedAt := -1, -1
	for i, e := range next {
		switch {
		case e.Kind == ports.ChatEventMessageCompleted && e.ProviderItemID == openID:
			settledAt = i
			if e.ProviderTurnID != "" || e.Text != "Still looking" {
				t.Fatalf("open cycle settled as %+v", e)
			}
		case e.Kind == ports.ChatEventTurnStarted && e.ProviderTurnID == turn2:
			startedAt = i
		case e.Kind == ports.ChatEventMessageDelta:
			if e.ProviderTurnID != turn2 || e.ProviderItemID == openID {
				t.Fatalf("turn reply leaked into the agent's cycle: %+v", e)
			}
		}
	}
	if settledAt < 0 || startedAt < 0 || settledAt > startedAt {
		t.Fatalf("open cycle settled at %d, turn started at %d: %+v", settledAt, startedAt, next)
	}
}

// A usage_update before a tool call closed the response that asked for the
// tool. The agent answers the tool's result in a new response, so the tool's
// completion must not end the cycle at the short grace; the new response's
// own usage_update does.
func TestACPProviderCycleWaitsForTheResponseAfterAToolCompletes(t *testing.T) {
	setProviderCycleWaits(t, 20*time.Millisecond, time.Hour)
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "s", events: make(chan ports.ChatEvent, 32),
		messages: map[string]string{}, thoughts: map[string]string{},
		nestedMessages: map[string]nestedMessageState{}, tools: map[string]*toolState{},
	}
	update := func(u acpsdk.SessionUpdate) {
		t.Helper()
		if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: u}); err != nil {
			t.Fatal(err)
		}
	}
	update(acpsdk.UpdateAgentMessageText("Checking."))
	update(usageUpdate())
	update(acpsdk.StartToolCall("call-1", "git status",
		acpsdk.WithStartKind(acpsdk.ToolKindExecute), acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
	update(acpsdk.UpdateToolCall("call-1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
	time.Sleep(100 * time.Millisecond)
	var preToolSettled []ports.ChatEvent
	for len(conv.events) > 0 {
		e := <-conv.events
		if isProviderState(domain.ThreadStatusIdle)(e) {
			t.Fatalf("cycle ended before the agent answered its tool: %+v", e)
		}
		if e.Kind == ports.ChatEventMessageCompleted {
			preToolSettled = append(preToolSettled, e)
		}
	}
	if len(preToolSettled) != 1 || preToolSettled[0].Text != "Checking." {
		t.Fatalf("pre-tool settled message = %+v", preToolSettled)
	}
	update(acpsdk.UpdateAgentMessageText(" Clean."))
	update(usageUpdate())
	message := settledMessage(t, collectUntil(t, conv.events, isProviderState(domain.ThreadStatusIdle)))
	if message.Text != " Clean." || message.ProviderItemID == preToolSettled[0].ProviderItemID {
		t.Fatalf("settled message = %+v, pre-tool = %+v", message, preToolSettled[0])
	}
}

// Claude Code reports its own running and idle states; its idle ends the
// cycle, and AO adds no state of its own.
func TestACPProviderCycleEndsOnTheProvidersOwnIdle(t *testing.T) {
	setProviderCycleWaits(t, time.Hour, time.Hour)
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "s", events: make(chan ports.ChatEvent, 32),
		messages: map[string]string{}, thoughts: map[string]string{},
		nestedMessages: map[string]nestedMessageState{}, tools: map[string]*toolState{},
	}
	notify := func(state string) {
		conv.handleNotification(claudeSDKMessageMethod, []byte(`{"sessionId":"s","message":{"type":"system","subtype":"session_state_changed","state":"`+state+`"}}`))
	}
	notify("running")
	if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: acpsdk.UpdateAgentMessageText("hi")}); err != nil {
		t.Fatal(err)
	}
	notify("idle")
	var got []ports.ChatEvent
	for len(conv.events) > 0 {
		got = append(got, <-conv.events)
	}
	kinds := make([]string, 0, len(got))
	for _, e := range got {
		kind := string(e.Kind)
		if e.ThreadState != nil {
			kind += ":" + string(e.ThreadState.Status)
		}
		kinds = append(kinds, kind)
	}
	want := []string{"provider.state:active", string(ports.ChatEventMessageDelta), string(ports.ChatEventMessageCompleted), "provider.state:idle"}
	if strings.Join(kinds, ",") != strings.Join(want, ",") {
		t.Fatalf("events = %v, want %v", kinds, want)
	}
}

// Claude Code can report running and then nothing, and its idle may never come.
// A silent agent is reported idle once its cycle has no open tool, and running
// again when it writes.
func TestACPProviderSilentRunningIsReportedIdle(t *testing.T) {
	setProviderCycleWaits(t, time.Hour, time.Hour)
	oldWait := providerRunningQuietWait
	providerRunningQuietWait = 50 * time.Millisecond
	t.Cleanup(func() { providerRunningQuietWait = oldWait })
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "s", events: make(chan ports.ChatEvent, 32), closing: make(chan struct{}),
		messages: map[string]string{}, thoughts: map[string]string{},
		nestedMessages: map[string]nestedMessageState{}, tools: map[string]*toolState{},
	}
	t.Cleanup(func() {
		conv.mu.Lock()
		conv.stopRunningWatchLocked()
		conv.mu.Unlock()
	})
	notify := func(state string) {
		conv.handleNotification(claudeSDKMessageMethod, []byte(`{"sessionId":"s","message":{"type":"system","subtype":"session_state_changed","state":"`+state+`"}}`))
	}
	update := func(u acpsdk.SessionUpdate) {
		t.Helper()
		if err := conv.processUpdate(acpsdk.SessionNotification{SessionId: "s", Update: u}); err != nil {
			t.Fatal(err)
		}
	}
	states := func(wait time.Duration) []string {
		t.Helper()
		time.Sleep(wait)
		var got []string
		for len(conv.events) > 0 {
			if e := <-conv.events; e.ThreadState != nil {
				got = append(got, string(e.ThreadState.Status))
			}
		}
		return got
	}
	notify("running")
	if got := states(300 * time.Millisecond); strings.Join(got, ",") != "active,idle" {
		t.Fatalf("silent running = %v, want active then idle", got)
	}
	update(acpsdk.StartToolCall("call-1", "sleep 60",
		acpsdk.WithStartKind(acpsdk.ToolKindExecute), acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress)))
	if got := states(300 * time.Millisecond); strings.Join(got, ",") != "active" {
		t.Fatalf("output after the idle = %v, want active, held by the open tool", got)
	}
	update(acpsdk.UpdateToolCall("call-1", acpsdk.WithUpdateStatus(acpsdk.ToolCallStatusCompleted)))
	if got := states(300 * time.Millisecond); strings.Join(got, ",") != "idle" {
		t.Fatalf("after the tool = %v, want idle", got)
	}
	notify("running")
	notify("idle")
	if got := states(300 * time.Millisecond); strings.Join(got, ",") != "active,idle" {
		t.Fatalf("reported idle = %v, want the agent's own states only", got)
	}
}

// A compaction the agent runs between prompts, as when a background task wakes
// it, gets a turn-less row like the rest of its cycle: it runs, then settles on
// the agent's figures, or, left open when the next turn ends the cycle, says no
// result came.
func TestACPProviderCycleCompactionGetsATurnlessRow(t *testing.T) {
	for name, test := range map[string]struct {
		outcome    map[string]any
		exit       bool
		want       string
		structured bool
		during     bool
	}{
		"reported":                             {outcome: map[string]any{"status": "completed", "tokensBefore": 120000.0, "tokensAfter": 30000.0}},
		"structured":                           {structured: true, outcome: map[string]any{"status": "completed", "tokensBefore": 120000.0, "tokensAfter": 30000.0}},
		"message during structured compaction": {structured: true, during: true, outcome: map[string]any{"status": "completed", "tokensBefore": 120000.0, "tokensAfter": 30000.0}},
		"left open":                            {want: "No result reported"},
		// Nothing else would settle the turn-less row once the agent is gone.
		"agent exits": {exit: true, want: "No result reported"},
	} {
		t.Run(name, func(t *testing.T) {
			setProviderCycleWaits(t, 50*time.Millisecond, time.Minute)
			agent, opened := compactionFailureTestDriver(t)
			events := opened.Events()
			push := func(value map[string]any) {
				t.Helper()
				if test.structured {
					status := value["status"]
					if status == "started" {
						status = "in_progress"
					}
					raw, err := json.Marshal(map[string]any{
						"sessionId": opened.ProviderConversationID(),
						"update": map[string]any{
							"sessionUpdate": "compaction_update", "compactionId": "idle-compaction", "status": status,
							"_meta": map[string]any{"jetbrains": map[string]any{"air": map[string]any{
								"contextCompaction": map[string]any{"version": 1, "trigger": "idle", "preTokens": value["tokensBefore"], "postTokens": value["tokensAfter"]},
							}}},
						},
					})
					if err != nil {
						t.Fatal(err)
					}
					if !opened.(*conversation).handleNotification(acpsdk.ClientMethodSessionUpdate, raw) {
						t.Fatal("structured compaction was not handled")
					}
					return
				}
				if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
					SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
					Update: acpsdk.SessionUpdate{SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
						SessionUpdate: "session_info_update",
						Meta:          map[string]any{"opencode/compaction": value},
					}},
				}); err != nil {
					t.Fatalf("session/update: %v", err)
				}
			}
			isCompacted := func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventCompacted }

			push(map[string]any{"status": "started"})
			running := collectUntil(t, events, isCompacted)
			first := running[len(running)-1]
			if first.ActivityStatus != domain.ActivityStatusRunning || first.ProviderTurnID != "" {
				t.Fatalf("first compaction event = %q in turn %q, want a running turn-less row", first.ActivityStatus, first.ProviderTurnID)
			}
			if test.structured && first.ProviderItemID != opened.(*conversation).providerItemID("compaction:idle-compaction") {
				t.Fatalf("compaction identity = %q, want the provider's ID", first.ProviderItemID)
			}
			if test.during {
				agent.mu.Lock()
				agent.customPrompt = func(context.Context, acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
					return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
				}
				agent.mu.Unlock()
				turn := startTurn(t, opened, "next")
				started := collectUntil(t, events, func(event ports.ChatEvent) bool {
					return event.Kind == ports.ChatEventTurnCompleted && event.ProviderTurnID == turn
				})
				for _, event := range started {
					if event.Kind == ports.ChatEventCompacted {
						t.Fatalf("message settled a compaction still running: %+v", event)
					}
				}
			}
			switch {
			case test.outcome != nil:
				push(test.outcome)
			case test.exit:
				_ = opened.(*conversation).proc.stop()
			default:
				startTurn(t, opened, "next")
			}
			settled := collectUntil(t, events, isCompacted)
			last := settled[len(settled)-1]
			if last.ProviderItemID != first.ProviderItemID || last.ProviderTurnID != "" || last.ActivityStatus == domain.ActivityStatusRunning {
				t.Fatalf("settled %q in turn %q on %q, want the same turn-less row settled", last.ActivityStatus, last.ProviderTurnID, last.ProviderItemID)
			}
			if last.Summary != test.want && test.want != "" {
				t.Fatalf("settled summary = %q, want %q", last.Summary, test.want)
			}
			if test.want == "" && !strings.Contains(string(last.Detail), `"tokensReclaimed":90000`) {
				t.Fatalf("settled detail = %s, want the agent's own figures", last.Detail)
			}
			// Only Claude's structured updates say the compaction ran while idle.
			if idle := strings.Contains(string(last.Detail), `"idle":true`); idle != (test.structured && test.outcome != nil) {
				t.Fatalf("settled detail = %s, want the idle mark only where Claude reported it", last.Detail)
			}
		})
	}
}

// Registered as a cleanup before the test opens a driver, so it restores the
// waits only after the driver's goroutines, which read them, have stopped.
func setProviderCycleWaits(t *testing.T, grace, quiet time.Duration) {
	t.Helper()
	oldGrace, oldQuiet := providerCycleSettleGrace, providerCycleQuietWait
	providerCycleSettleGrace, providerCycleQuietWait = grace, quiet
	t.Cleanup(func() { providerCycleSettleGrace, providerCycleQuietWait = oldGrace, oldQuiet })
}

func usageUpdate() acpsdk.SessionUpdate {
	return acpsdk.SessionUpdate{UsageUpdate: &acpsdk.SessionUsageUpdate{SessionUpdate: "usage_update", Used: 10, Size: 100}}
}

func startTurn(t *testing.T, conv ports.ChatConversation, text string) string {
	t.Helper()
	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: text})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if err := conv.(ports.ChatDeferredTurnStarter).StartDeferredTurn(ref.ProviderTurnID); err != nil {
		t.Fatalf("StartDeferredTurn: %v", err)
	}
	return ref.ProviderTurnID
}

func collectUntil(t *testing.T, events <-chan ports.ChatEvent, done func(ports.ChatEvent) bool) []ports.ChatEvent {
	t.Helper()
	var seen []ports.ChatEvent
	for {
		event := nextEvent(t, events)
		seen = append(seen, event)
		if done(event) {
			return seen
		}
	}
}

func isProviderState(status domain.ThreadStatus) func(ports.ChatEvent) bool {
	return func(e ports.ChatEvent) bool {
		return e.Kind == ports.ChatEventProviderState && e.ThreadState != nil && e.ThreadState.Status == status
	}
}

func hasEvent(events []ports.ChatEvent, match func(ports.ChatEvent) bool) bool {
	for _, e := range events {
		if match(e) {
			return true
		}
	}
	return false
}

func settledMessage(t *testing.T, events []ports.ChatEvent) ports.ChatEvent {
	t.Helper()
	for _, e := range events {
		if e.Kind == ports.ChatEventMessageCompleted {
			return e
		}
	}
	t.Fatalf("no settled message in %+v", events)
	return ports.ChatEvent{}
}

// A turn can start, and detach the cycle, after an update entered the cycle
// but before it wrote its text. The text must not land in the turn's maps: it
// goes on the cycle's settled copy and comes back to be settled again whole.
func TestACPProviderCycleTextAfterDetachSettlesWithTheCycle(t *testing.T) {
	c := &conversation{messages: map[string]string{}, thoughts: map[string]string{},
		nestedMessages: map[string]nestedMessageState{}}
	cycle := &providerCycle{id: "cycle-1", items: map[string]bool{}, tools: map[string]bool{}}
	c.cycle = cycle
	if _, late := c.appendItemText(cycle, itemMessage, "assistant-cycle-1", "", "All checks"); late != nil {
		t.Fatalf("open cycle returned a late settle: %+v", late)
	}

	c.mu.Lock()
	ended := c.detachProviderCycleLocked()
	c.messages = map[string]string{} // the turn's fresh maps
	c.thoughts = map[string]string{}
	c.mu.Unlock()
	if got := ended.settled.messages["assistant-cycle-1"]; got != "All checks" {
		t.Fatalf("settled at detach = %q", got)
	}

	existed, late := c.appendItemText(cycle, itemMessage, "assistant-cycle-1", "", " passed.")
	if !existed || late == nil || late.messages["assistant-cycle-1"] != "All checks passed." {
		t.Fatalf("late message = %v, %+v; want the whole text to settle again", existed, late)
	}
	existed, late = c.appendItemText(cycle, itemThought, "thought-cycle-1", "", "thinking")
	if existed || late == nil || late.thoughts["thought-cycle-1"] != "thinking" {
		t.Fatalf("late thought = %v, %+v; want a new item to settle", existed, late)
	}
	if len(c.messages) != 0 || len(c.thoughts) != 0 {
		t.Fatalf("cycle text landed in the turn's maps: %v %v", c.messages, c.thoughts)
	}
}

// A cycle item's events reach the consumer in the order the item changed, even
// when a turn detaches the cycle while an update for it is still emitting. The
// turn's settle waits for that update and completes the item with its text as
// it is then, so the last event is a completion with the whole text: never a
// stale completion after a newer one, nor a delta after the completion.
func TestACPProviderCycleEventsKeepTheOrderItsItemsChanged(t *testing.T) {
	newConv := func() (*conversation, *providerCycle) {
		c := &conversation{events: make(chan ports.ChatEvent, 16), messages: map[string]string{},
			thoughts: map[string]string{}, nestedMessages: map[string]nestedMessageState{}}
		cycle := &providerCycle{id: "cycle-1", items: map[string]bool{}, tools: map[string]bool{}}
		c.cycle = cycle
		return c, cycle
	}
	// startTurn detaches the cycle as StartDeferredTurn does and settles it as
	// runTurn does, in a goroutine of its own.
	startTurn := func(c *conversation) chan struct{} {
		c.mu.Lock()
		ended := c.detachProviderCycleLocked()
		c.messages = map[string]string{}
		c.mu.Unlock()
		done := make(chan struct{})
		go func() { c.settleEndedCycle(ended); close(done) }()
		return done
	}
	delta := func(text string) ports.ChatEvent {
		return ports.ChatEvent{Kind: ports.ChatEventMessageDelta, ProviderItemID: "m", Delta: text}
	}
	received := func(c *conversation, done chan struct{}) []string {
		<-done
		close(c.events)
		var out []string
		for event := range c.events {
			out = append(out, string(event.Kind)+":"+event.Delta+event.Text)
		}
		return out
	}

	t.Run("text after the detach", func(t *testing.T) {
		c, cycle := newConv()
		c.appendItemText(cycle, itemMessage, "m", "", "A")
		c.cycleStateMu.Lock() // an update that entered the cycle before the turn
		done := startTurn(c)
		_, late := c.appendItemText(cycle, itemMessage, "m", "", "B")
		c.emit(delta("B"))
		c.emitSettledCycle(late)
		c.cycleStateMu.Unlock()
		got := received(c, done)
		want := []string{"message.delta:B", "message.completed:AB", "message.completed:AB"}
		if !slices.Equal(got, want) {
			t.Fatalf("events = %q, want %q", got, want)
		}
	})

	t.Run("text before the detach, emitted after it", func(t *testing.T) {
		c, cycle := newConv()
		c.appendItemText(cycle, itemMessage, "m", "", "A")
		c.cycleStateMu.Lock()
		c.appendItemText(cycle, itemMessage, "m", "", "B")
		done := startTurn(c)
		c.emit(delta("B"))
		c.cycleStateMu.Unlock()
		got := received(c, done)
		want := []string{"message.delta:B", "message.completed:AB"}
		if !slices.Equal(got, want) {
			t.Fatalf("events = %q, want %q", got, want)
		}
	})
}

// Stop during AO's own /compact ends the turn before the agent reports the
// compaction failed. That late failure has nothing open between prompts and
// gets no row of its own; a later compaction still gets one.
func TestACPProviderCycleDropsLateCompactionFailure(t *testing.T) {
	setProviderCycleWaits(t, 50*time.Millisecond, time.Minute)
	agent, opened := compactionFailureTestDriver(t)
	events := opened.Events()
	push := func(value map[string]any) {
		t.Helper()
		if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
			SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
			Update: acpsdk.SessionUpdate{SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
				SessionUpdate: "session_info_update",
				Meta:          map[string]any{"opencode/compaction": value},
			}},
		}); err != nil {
			t.Fatalf("session/update: %v", err)
		}
	}
	push(map[string]any{"status": "failed", "error": map[string]any{"message": "API Error: Request was aborted."}})
	// The late failure opens no cycle, so the agent never reads as busy: the
	// next update, a usage report, arrives with no provider state before it.
	if err := agent.conn.SessionUpdate(context.Background(), acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(opened.ProviderConversationID()),
		Update: acpsdk.SessionUpdate{UsageUpdate: &acpsdk.SessionUsageUpdate{
			SessionUpdate: "usage_update", Used: 1000, Size: 200000,
		}},
	}); err != nil {
		t.Fatalf("session/update: %v", err)
	}
	beforeUsage := collectUntil(t, events, func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventUsage })
	if hasEvent(beforeUsage, func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventProviderState }) {
		t.Fatalf("late compaction failure changed the provider state: %+v", beforeUsage)
	}
	push(map[string]any{"status": "started"})
	got := collectUntil(t, events, func(e ports.ChatEvent) bool { return e.Kind == ports.ChatEventCompacted })
	if first := got[len(got)-1]; first.ActivityStatus != domain.ActivityStatusRunning {
		t.Fatalf("first compaction row = %q %q, want the later compaction running", first.ActivityStatus, first.Summary)
	}
}

func TestCompactionFailureText(t *testing.T) {
	for reason, want := range map[string]string{
		"too_few_groups":          "Not enough messages to compact.",
		"some_new_code":           "Compaction failed",
		"":                        "Compaction failed",
		"API Error: rate limited": "API Error: rate limited",
	} {
		if got := compactionFailureText(reason); got != want {
			t.Errorf("compactionFailureText(%q) = %q, want %q", reason, got, want)
		}
	}
}
