//go:build darwin || linux

package unrealagent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/unreallabsai/unreal-agent/harness/inbox"
	"github.com/unreallabsai/unreal-agent/harness/llm"
	"github.com/unreallabsai/unreal-agent/harness/operation"
	"github.com/unreallabsai/unreal-agent/harness/sessionstore"
	"github.com/unreallabsai/unreal-agent/harness/tool"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeProviderClient struct {
	request   chan llm.Request
	bashFirst bool
}

type writerFunc func([]byte) (int, error)

func (write writerFunc) Write(value []byte) (int, error) { return write(value) }

func (client *fakeProviderClient) Respond(_ context.Context, request llm.Request, _ llm.RequestOptions) (llm.Response, error) {
	client.request <- request
	if client.bashFirst {
		client.bashFirst = false
		return llm.Response{ID: "bash-response", Output: []llm.Item{{Type: llm.ItemToolCall, Data: llm.ToolCall{CallID: "bash-call", Name: tool.BashName, Arguments: `{"command":"printf unreal-foreground"}`}}}}, nil
	}
	return llm.Response{
		ID: "response-1",
		Output: []llm.Item{{
			ProviderID: "message-1",
			Type:       llm.ItemMessage,
			Data:       llm.Message{Role: llm.RoleAssistant, Text: "done"},
		}},
		Usage: llm.Usage{InputTokens: 3, OutputTokens: 1},
	}, nil
}

func (*fakeProviderClient) Close() error { return nil }

func TestProviderRunsPersistentTurnProtocol(t *testing.T) {
	for _, bashFirst := range []bool{false, true} {
		name := "text"
		if bashFirst {
			name = "foreground-bash"
		}
		t.Run(name, func(t *testing.T) { testProviderRunsPersistentTurnProtocol(t, bashFirst) })
	}
}

func testProviderRunsPersistentTurnProtocol(t *testing.T, bashFirst bool) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	inputReader, inputWriter := io.Pipe()
	outputReader, outputWriter := io.Pipe()
	stop := context.AfterFunc(ctx, func() { _ = outputReader.Close(); _ = inputWriter.Close() })
	defer stop()
	client := &fakeProviderClient{request: make(chan llm.Request, 2), bashFirst: bashFirst}
	cfg := providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-session",
		DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	}
	done := make(chan error, 1)
	go func() {
		done <- runProvider(ctx, cfg, inputReader, outputWriter, client, "test-model")
		_ = outputWriter.Close()
	}()

	decoder := json.NewDecoder(outputReader)
	var incoming frame
	if err := decoder.Decode(&incoming); err != nil || incoming.Type != "ready" {
		t.Fatalf("ready frame = (%#v, %v)", incoming, err)
	}
	if err := json.NewEncoder(inputWriter).Encode(command{
		Version: protocolVersion, Type: "turn", RequestID: "request-1",
		ProviderTurnID: "turn-1", MessageID: "message-1", Text: "hello",
	}); err != nil {
		t.Fatal(err)
	}

	seen := map[ports.ChatEventKind]bool{}
	for !seen[ports.ChatEventTurnCompleted] {
		incoming = frame{}
		if err := decoder.Decode(&incoming); err != nil {
			t.Fatal(err)
		}
		if incoming.Type == "event" && incoming.Event != nil {
			seen[incoming.Event.Kind] = true
			if incoming.EventID == "" {
				t.Fatalf("event %#v has no durable id", incoming.Event)
			}
		}
	}
	for _, kind := range []ports.ChatEventKind{
		ports.ChatEventTurnStarted,
		ports.ChatEventMessageDelta,
		ports.ChatEventMessageCompleted,
		ports.ChatEventUsage,
		ports.ChatEventTurnCompleted,
	} {
		if !seen[kind] {
			t.Errorf("missing %s event", kind)
		}
	}
	if bashFirst {
		for _, kind := range []ports.ChatEventKind{ports.ChatEventActivityStarted, ports.ChatEventActivityCompleted} {
			if !seen[kind] {
				t.Errorf("foreground Bash missing %s", kind)
			}
		}
	}
	select {
	case request := <-client.request:
		if request.Model.ID != "test-model" || !requestContainsUserText(request, "hello") {
			t.Errorf("model request = %#v", request)
		}
	default:
		t.Error("model was not called")
	}
	if bashFirst {
		select {
		case request := <-client.request:
			found := false
			for _, item := range request.Input {
				if item.Type != llm.ItemToolResult {
					continue
				}
				result := item.Data.(llm.ToolResult)
				for _, output := range result.Output {
					if result.CallID == "bash-call" && strings.Contains(fmt.Sprint(output.Value), "unreal-foreground") {
						found = true
					}
				}
			}
			if !found {
				t.Fatalf("model did not receive the actual foreground Bash result: %#v", request.Input)
			}
		default:
			t.Fatal("model did not continue after Bash")
		}
	}
	if err := json.NewEncoder(inputWriter).Encode(command{
		Version: protocolVersion, Type: "turn", RequestID: "request-2",
		ProviderTurnID: "turn-1", MessageID: "message-1", Text: "hello",
	}); err != nil {
		t.Fatal(err)
	}
	for incoming.RequestID != "request-2" {
		incoming = frame{}
		if err := decoder.Decode(&incoming); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case duplicate := <-client.request:
		t.Fatalf("duplicate message called model again: %#v", duplicate)
	case <-time.After(100 * time.Millisecond):
	}

	_ = inputWriter.Close()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	matches, err := filepath.Glob(filepath.Join(cfg.DataDir, "agent-runtime", string(domain.HarnessUnreal), "sessions", "*"))
	if err != nil || len(matches) == 0 {
		t.Fatalf("persisted Unreal session files = (%v, %v)", matches, err)
	}
}

func requestContainsUserText(request llm.Request, text string) bool {
	for _, item := range request.Input {
		if item.Type == llm.ItemMessage {
			message := item.Data.(llm.Message)
			if message.Role == llm.RoleUser && message.Text == text {
				return true
			}
		}
	}
	return false
}

type failOnceClient struct {
	fakeProviderClient
	tools  []llm.Item
	failed bool
}

func (client *failOnceClient) Respond(ctx context.Context, request llm.Request, options llm.RequestOptions) (llm.Response, error) {
	if client.tools != nil {
		tools := client.tools
		client.tools = nil
		return llm.Response{ID: "tools-response", Output: tools}, nil
	}
	if !client.failed {
		client.failed = true
		return llm.Response{}, errors.New("invalid_api_key: Incorrect API key provided")
	}
	return client.fakeProviderClient.Respond(ctx, request, options)
}

func TestProviderSettlesFailedModelRequestAndKeepsServing(t *testing.T) {
	tools := []llm.Item{
		{Type: llm.ItemToolCall, Data: llm.ToolCall{CallID: "slow", Name: tool.BashName, Arguments: `{"command":"echo $$ > slow.pid; sleep 60"}`}},
		{Type: llm.ItemToolCall, Data: llm.ToolCall{CallID: "quick", Name: tool.BashName, Arguments: `{"command":"true"}`}},
	}
	t.Run("no tools", func(t *testing.T) { testProviderSettlesFailedModelRequest(t, nil, 100*time.Millisecond) })
	t.Run("command still running", func(t *testing.T) { testProviderSettlesFailedModelRequest(t, tools, 100*time.Millisecond) })
	t.Run("next message at once", func(t *testing.T) { testProviderSettlesFailedModelRequest(t, tools, 0) })
}

func testProviderSettlesFailedModelRequest(t *testing.T, tools []llm.Item, idle time.Duration) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	inputReader, inputWriter := io.Pipe()
	outputReader, outputWriter := io.Pipe()
	stop := context.AfterFunc(ctx, func() { _ = outputReader.Close(); _ = inputWriter.Close() })
	defer stop()
	client := &failOnceClient{fakeProviderClient: fakeProviderClient{request: make(chan llm.Request, 2)}, tools: tools}
	cfg := providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-session",
		DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	}
	done := make(chan error, 1)
	go func() {
		done <- runProvider(ctx, cfg, inputReader, outputWriter, client, "test-model")
		_ = outputWriter.Close()
	}()
	frames := make(chan frame, 64)
	go func() {
		defer close(frames)
		for decoder := json.NewDecoder(outputReader); ; {
			var incoming frame
			if decoder.Decode(&incoming) != nil {
				return
			}
			frames <- incoming
		}
	}()
	runTurn := func(turnID string) (domain.TurnState, string) {
		t.Helper()
		if err := json.NewEncoder(inputWriter).Encode(command{
			Version: protocolVersion, Type: "turn", RequestID: "request-" + turnID,
			ProviderTurnID: turnID, MessageID: "message-" + turnID, Text: turnID,
		}); err != nil {
			t.Fatal(err)
		}
		var state domain.TurnState
		failure := ""
		for incoming := range frames {
			if incoming.Event == nil || incoming.Event.ProviderTurnID != turnID {
				continue
			}
			switch incoming.Event.Kind {
			case ports.ChatEventError:
				failure = incoming.Event.Error
			case ports.ChatEventTurnCompleted:
				state = incoming.Event.TurnState
			case ports.ChatEventControllerState:
				if incoming.Event.ControllerState == ports.ChatControllerReady {
					return state, failure
				}
			}
		}
		t.Fatalf("provider stopped before %s settled", turnID)
		return "", ""
	}

	state, failure := runTurn("turn-1")
	if state != domain.TurnStateFailed || !strings.Contains(failure, "invalid_api_key") {
		t.Fatalf("first turn = (%q, %q), want a failed turn with the provider error", state, failure)
	}
	if tools != nil {
		pid, err := os.ReadFile(filepath.Join(cfg.WorkspacePath, "slow.pid"))
		if err != nil {
			t.Fatal(err)
		}
		if err := exec.Command("kill", "-0", strings.TrimSpace(string(pid))).Run(); err == nil {
			t.Fatal("the command still runs after its turn failed")
		}
	}
	select {
	case <-client.request:
		t.Fatal("the model was called with no active turn")
	case <-time.After(idle):
	}
	if state, failure = runTurn("turn-2"); state != domain.TurnStateCompleted || failure != "" {
		t.Fatalf("second turn = (%q, %q), want a completed turn", state, failure)
	}
	if request := <-client.request; !requestContainsUserText(request, "turn-2") {
		t.Fatal("the second turn's request misses its message")
	}
	_ = inputWriter.Close()
	if err := <-done; err != nil {
		t.Fatalf("provider exit = %v", err)
	}
}

func TestProviderSettlesFailedTurnAfterRestart(t *testing.T) {
	cfg := providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-session",
		DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	}
	client := &failOnceClient{fakeProviderClient: fakeProviderClient{request: make(chan llm.Request, 1)}, tools: []llm.Item{
		{Type: llm.ItemToolCall, Data: llm.ToolCall{CallID: "slow", Name: tool.BashName, Arguments: `{"command":"echo $$ >> slow.pid; sleep 60"}`}},
		{Type: llm.ItemToolCall, Data: llm.ToolCall{CallID: "quick", Name: tool.BashName, Arguments: `{"command":"true"}`}},
	}}
	stopping, stopNow := context.WithTimeout(t.Context(), 5*time.Second)
	defer stopNow()
	stopOnFailure := writerFunc(func(value []byte) (int, error) {
		var outgoing frame
		if json.Unmarshal(value, &outgoing) == nil && outgoing.Event != nil && outgoing.Event.Kind == ports.ChatEventError {
			stopNow()
		}
		return len(value), nil
	})
	firstInput, firstWriter := io.Pipe()
	defer func() { _ = firstWriter.Close() }()
	go func() {
		_ = json.NewEncoder(firstWriter).Encode(command{
			Version: protocolVersion, Type: "turn", RequestID: "request-1",
			ProviderTurnID: "turn-1", MessageID: "message-1", Text: "hello",
		})
	}()
	_ = runProvider(stopping, cfg, firstInput, stopOnFailure, client, "test-model")
	stopped := &providerRuntime{cfg: cfg}
	for deadline := time.Now().Add(time.Second); ; time.Sleep(10 * time.Millisecond) {
		active, err := stopped.readActiveTurn()
		if err == nil && active.Failed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("turn after a shutdown = (%+v, %v), want it kept as failed until its commands are stopped", active, err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	inputReader, inputWriter := io.Pipe()
	outputReader, outputWriter := io.Pipe()
	stop := context.AfterFunc(ctx, func() { _ = outputReader.Close(); _ = inputWriter.Close() })
	defer stop()
	done := make(chan error, 1)
	go func() { done <- runProvider(ctx, cfg, inputReader, outputWriter, client, "test-model") }()
	decoder := json.NewDecoder(outputReader)
	var state domain.TurnState
	for ready := false; !ready; {
		var incoming frame
		if err := decoder.Decode(&incoming); err != nil {
			t.Fatal(err)
		}
		if incoming.Event != nil && incoming.Event.Kind == ports.ChatEventTurnCompleted {
			state = incoming.Event.TurnState
		}
		ready = incoming.Event != nil && incoming.Event.ControllerState == ports.ChatControllerReady
	}
	pids, err := os.ReadFile(filepath.Join(cfg.WorkspacePath, "slow.pid"))
	if err != nil {
		t.Fatal(err)
	}
	running := exec.Command("kill", "-0", strings.TrimSpace(string(pids))).Run() == nil
	if starts := strings.Count(string(pids), "\n"); running || starts != 1 {
		t.Fatalf("command after restart: running = %v, started %d times, want it stopped and not run again", running, starts)
	}
	if state != domain.TurnStateFailed || len(client.request) != 0 {
		t.Fatalf("turn after restart = %q with %d model calls, want failed with none", state, len(client.request))
	}
	_ = inputWriter.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestEventJournalReplaysUntilAcknowledged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.json")
	firstOutput := new(bytes.Buffer)
	journal, err := newEventJournal(path, firstOutput)
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.emit(wireEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "turn-1"}); err != nil {
		t.Fatal(err)
	}
	var persisted frame
	if err := json.NewDecoder(firstOutput).Decode(&persisted); err != nil {
		t.Fatal(err)
	}

	replayOutput := new(bytes.Buffer)
	restarted, err := newEventJournal(path, replayOutput)
	if err != nil {
		t.Fatal(err)
	}
	if err := restarted.replay(); err != nil {
		t.Fatal(err)
	}
	var replayed frame
	if err := json.NewDecoder(replayOutput).Decode(&replayed); err != nil || replayed.EventID != persisted.EventID {
		t.Fatalf("replayed frame = (%#v, %v), want event %q", replayed, err, persisted.EventID)
	}
	if err := restarted.ack(replayed.EventID); err != nil {
		t.Fatal(err)
	}

	afterAck := new(bytes.Buffer)
	restarted, err = newEventJournal(path, afterAck)
	if err != nil {
		t.Fatal(err)
	}
	if err := restarted.replay(); err != nil {
		t.Fatal(err)
	}
	if afterAck.Len() != 0 {
		t.Fatalf("acknowledged event replayed: %s", afterAck.String())
	}
}

func TestEventJournalRunsCompletionBeforePublishingEvent(t *testing.T) {
	completed := false
	journal, err := newEventJournal(filepath.Join(t.TempDir(), "events.json"), writerFunc(func(value []byte) (int, error) {
		if !completed {
			t.Error("event published before durable completion callback")
		}
		return len(value), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.emitAfterPersist(wireEvent{Kind: ports.ChatEventTurnCompleted}, func() error {
		completed = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestProviderRecoveryStateIsScopedToProviderConversation(t *testing.T) {
	dataDir := t.TempDir()
	firstConfig := providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-one",
		DataDir: dataDir, WorkspacePath: t.TempDir(),
	}
	secondConfig := firstConfig
	secondConfig.ProviderConversationID = "provider-two"

	firstRuntime := &providerRuntime{
		cfg: firstConfig,
		active: activeTurnState{
			ProviderTurnID: "stale-turn", MessageID: "stale-message",
		},
	}
	if err := firstRuntime.writeActiveTurn(); err != nil {
		t.Fatal(err)
	}
	secondRuntime := &providerRuntime{cfg: secondConfig}
	active, err := secondRuntime.readActiveTurn()
	if err != nil {
		t.Fatal(err)
	}
	if active.ProviderTurnID != "" || active.MessageID != "" {
		t.Fatalf("new provider conversation inherited active turn %#v", active)
	}

	firstJournal, err := newEventJournal(providerStatePath(firstConfig, "journals"), io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if err := firstJournal.emit(wireEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: "stale-turn"}); err != nil {
		t.Fatal(err)
	}
	secondOutput := new(bytes.Buffer)
	secondJournal, err := newEventJournal(providerStatePath(secondConfig, "journals"), secondOutput)
	if err != nil {
		t.Fatal(err)
	}
	if err := secondJournal.replay(); err != nil {
		t.Fatal(err)
	}
	if secondOutput.Len() != 0 {
		t.Fatalf("new provider conversation replayed stale frames: %s", secondOutput.String())
	}
}

func TestInterruptPreservesCoordinatorFailureForProviderLoop(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	inputs, err := inbox.New(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	coordinatorErr := errors.New("coordinator failed")
	done := make(chan error, 1)
	done <- coordinatorErr
	runtime := &providerRuntime{
		ctx: ctx,
		active: activeTurnState{
			ProviderTurnID: "turn-1", MessageID: "message-1",
		},
		inputs: inputs,
		done:   done,
	}

	if err := runtime.interrupt("turn-1"); !errors.Is(err, coordinatorErr) {
		t.Fatalf("interrupt error = %v, want %v", err, coordinatorErr)
	}
	select {
	case got := <-done:
		if !errors.Is(got, coordinatorErr) {
			t.Fatalf("preserved coordinator error = %v, want %v", got, coordinatorErr)
		}
	default:
		t.Fatal("interrupt consumed the coordinator failure")
	}
}

func TestProviderUsageSurvivesRestart(t *testing.T) {
	cfg := providerConfig{
		AOSessionID: "ao-session", ProviderConversationID: "provider-session",
		DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	}
	first := &providerRuntime{cfg: cfg}
	usage, err := first.recordUsage(llm.Usage{InputTokens: 3, OutputTokens: 2, CachedInputTokens: 1})
	if err != nil {
		t.Fatal(err)
	}
	if usage.InputTokens != 3 || usage.OutputTokens != 2 || usage.CachedTokens != 1 || usage.TotalTokens != 5 {
		t.Fatalf("first usage = %#v", usage)
	}

	restarted := &providerRuntime{cfg: cfg}
	restarted.usage, err = restarted.readUsage()
	if err != nil {
		t.Fatal(err)
	}
	usage, err = restarted.recordUsage(llm.Usage{InputTokens: 4, OutputTokens: 1, CachedInputTokens: 2})
	if err != nil {
		t.Fatal(err)
	}
	if usage.InputTokens != 7 || usage.OutputTokens != 3 || usage.CachedTokens != 3 || usage.TotalTokens != 10 || !usage.TotalsKnown {
		t.Fatalf("restarted cumulative usage = %#v", usage)
	}
}

// Exercise every pair of pinned Unreal operation states, including unknown and
// missing operations. WaitingFor remains populated in final coordinator updates.
func TestToolStatusWaitsForEveryReferencedOperation(t *testing.T) {
	states := []operation.Status{operation.StatusReady, operation.StatusAwaiting, operation.StatusCanceling, operation.StatusCompleted, operation.StatusFailed, operation.StatusCanceled, "unknown"}
	terminal := func(state operation.Status) bool {
		return state == operation.StatusCompleted || state == operation.StatusFailed || state == operation.StatusCanceled
	}
	for _, first := range states {
		for _, second := range states {
			t.Run(string(first)+"/"+string(second), func(t *testing.T) {
				journal, err := newEventJournal(filepath.Join(t.TempDir(), "events.json"), io.Discard)
				if err != nil {
					t.Fatal(err)
				}
				runtime := &providerRuntime{journal: journal, pendingTools: map[string]domain.ActivityKind{"call": domain.ActivityKindCommand}}
				status := sessionstore.ToolCallStatus{CallID: "call", Status: tool.CallStatus{WaitingFor: []operation.ID{"first", "second"}}, Operations: []operation.Operation{{ID: "first", Status: first}, {ID: "second", Status: second}}}
				runtime.observeToolStatus("turn", status)
				if got, want := runtime.hasPendingTools(), !terminal(first) || !terminal(second); got != want {
					t.Fatalf("pending = %v, want %v", got, want)
				}
			})
		}
	}
	t.Run("missing", func(t *testing.T) {
		runtime := &providerRuntime{pendingTools: map[string]domain.ActivityKind{"call": domain.ActivityKindCommand}}
		runtime.observeToolStatus("turn", sessionstore.ToolCallStatus{CallID: "call", Status: tool.CallStatus{WaitingFor: []operation.ID{"missing"}}})
		if !runtime.hasPendingTools() {
			t.Fatal("missing operation must not settle tool")
		}
	})
}
