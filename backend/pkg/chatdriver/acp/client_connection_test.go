package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestExtensionMethodReaderRoutesOnlyConfiguredLegacyMethodsThroughSDK(t *testing.T) {
	clientToAgentR, clientToAgentW := io.Pipe()
	agentToClientR, agentToClientW := io.Pipe()
	conv := &conversation{
		log:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		pending:        make(map[string]*parkedPermission),
		pendingInputs:  make(map[string]*parkedInput),
		capabilities:   make(ports.ChatCapabilities),
		messages:       make(map[string]string),
		thoughts:       make(map[string]string),
		nestedMessages: make(map[string]nestedMessageState),
		tools:          make(map[string]*toolState),
		events:         make(chan ports.ChatEvent, 16),
		activeTurn:     "turn-1",
	}
	extension := func(
		ctx context.Context,
		bridge ClientExtensionBridge,
		method string,
		_ json.RawMessage,
	) (any, bool, error) {
		switch method {
		case "cursor/ask_question":
			response, err := bridge.RequestInput(ctx, ports.ChatInputRequest{
				Mode: ports.ChatInputModeForm, Message: "Need input",
				Schema: map[string]any{
					"type": "object", "properties": map[string]any{
						"mode": map[string]any{"type": "string", "enum": []any{"agent", "plan"}},
					}, "required": []any{"mode"},
				},
			})
			if err != nil {
				return nil, true, err
			}
			return map[string]any{"outcome": map[string]any{
				"outcome": "answered", "value": response.Content["mode"],
			}}, true, nil
		case "cursor/create_plan":
			bridge.UpdatePlan(&domain.ConversationPlan{Steps: []domain.ConversationPlanStep{{
				Text: "Verify", Status: domain.PlanStepPending,
			}}})
			selected, err := bridge.RequestApproval(ctx, ClientApprovalRequest{
				Summary: "Approve Cursor plan", ActivityKind: domain.ActivityKindPlan,
				Decisions: []ports.ChatDecisionOption{{ID: "accept", Label: "Approve"}},
			})
			if err != nil {
				return nil, true, err
			}
			outcome := "cancelled"
			if selected == "accept" {
				outcome = "accepted"
			}
			return map[string]any{"outcome": map[string]any{"outcome": outcome}}, true, nil
		default:
			return nil, false, nil
		}
	}
	conv.extensionFor = extension
	conv.extensionMethods = map[string]string{
		"_cursor/ask_question": "cursor/ask_question",
		"_cursor/create_plan":  "cursor/create_plan",
	}
	peerOutput := newExtensionMethodReader(agentToClientR, map[string]string{
		"cursor/ask_question": "_cursor/ask_question",
		"cursor/create_plan":  "_cursor/create_plan",
	})
	conv.conn = acpsdk.NewClientSideConnection(conv, clientToAgentW, peerOutput)
	reader := bufio.NewReader(clientToAgentR)
	var once sync.Once
	t.Cleanup(func() {
		once.Do(func() {
			_ = clientToAgentW.Close()
			_ = clientToAgentR.Close()
			_ = agentToClientW.Close()
			_ = agentToClientR.Close()
		})
	})

	if _, err := agentToClientW.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"cursor/ask_question","params":{}}` + "\n")); err != nil {
		t.Fatalf("write ask request: %v", err)
	}
	input := nextEvent(t, conv.Events())
	if input.Kind != ports.ChatEventInputRequested || input.Input == nil {
		t.Fatalf("ask event = %#v", input)
	}
	if err := conv.ResolveInput(context.Background(), input.RequestID, ports.ChatInputResponse{
		Action: ports.ChatInputActionAccept, Content: map[string]any{"mode": "agent"},
	}); err != nil {
		t.Fatalf("resolve ask: %v", err)
	}
	resolved := nextEvent(t, conv.Events())
	if resolved.Kind != ports.ChatEventInputResolved {
		t.Fatalf("resolved ask event = %#v", resolved)
	}
	if response := readWireResponse(t, reader); response.ID != 1 || response.Outcome != "answered" {
		t.Fatalf("ask wire response = %#v", response)
	}

	if _, err := agentToClientW.Write([]byte(`{"jsonrpc":"2.0","id":3,"method":"cursor/ask_question","params":{}}` + "\n")); err != nil {
		t.Fatalf("write replayed ask request: %v", err)
	}
	replayedInput := nextEvent(t, conv.Events())
	if replayedInput.Kind != ports.ChatEventInputRequested {
		t.Fatalf("replayed ask event = %#v", replayedInput)
	}
	command, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "method": persistenthost.ACPInteractionCommandMethod,
		"params": persistentInteractionCommand{
			EventID: "acp-host:input", RequestID: replayedInput.RequestID,
			Kind: persistentInteractionInput, ProviderPending: true,
			Input: &ports.ChatInputResponse{
				Action: ports.ChatInputActionAccept, Content: map[string]any{"mode": "plan"},
			},
		},
	})
	if _, err := agentToClientW.Write(append(command, '\n')); err != nil {
		t.Fatalf("write accepted input command: %v", err)
	}
	replayedResolved := nextEvent(t, conv.Events())
	if replayedResolved.Kind != ports.ChatEventInputResolved ||
		replayedResolved.ProviderEventID != "acp-host:input" {
		t.Fatalf("replayed input resolution = %#v", replayedResolved)
	}
	if response := readWireResponse(t, reader); response.ID != 3 || response.Outcome != "answered" {
		t.Fatalf("replayed ask wire response = %#v", response)
	}

	if _, err := agentToClientW.Write([]byte(`{"jsonrpc":"2.0","id":2,"method":"cursor/create_plan","params":{}}` + "\n")); err != nil {
		t.Fatalf("write plan request: %v", err)
	}
	plan := nextEvent(t, conv.Events())
	approval := nextEvent(t, conv.Events())
	if plan.Kind != ports.ChatEventPlanUpdated || approval.Kind != ports.ChatEventApprovalRequested {
		t.Fatalf("plan events = %#v, %#v", plan, approval)
	}
	if err := conv.ResolveRequest(context.Background(), approval.RequestID, ports.ChatDecision{ID: "accept"}); err != nil {
		t.Fatalf("approve plan: %v", err)
	}
	_ = nextEvent(t, conv.Events()) // approval.resolved
	if response := readWireResponse(t, reader); response.ID != 2 || response.Outcome != "accepted" {
		t.Fatalf("plan wire response = %#v", response)
	}

	// JSON-RPC cancellation must unblock the provider request and return Cursor's
	// cancelled outcome instead of leaving the agent parked indefinitely.
	if _, err := agentToClientW.Write([]byte(`{"jsonrpc":"2.0","id":3,"method":"cursor/create_plan","params":{}}` + "\n")); err != nil {
		t.Fatalf("write cancellable plan request: %v", err)
	}
	_ = nextEvent(t, conv.Events()) // plan.updated
	cancellable := nextEvent(t, conv.Events())
	if _, err := agentToClientW.Write([]byte(`{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":3}}` + "\n")); err != nil {
		t.Fatalf("write cancel notification: %v", err)
	}
	resolved = nextEvent(t, conv.Events())
	if resolved.Kind != ports.ChatEventApprovalResolved || resolved.RequestID != cancellable.RequestID {
		t.Fatalf("cancelled approval event = %#v", resolved)
	}
	if response := readWireResponse(t, reader); response.ID != 3 || response.Outcome != "cancelled" {
		t.Fatalf("cancelled plan wire response = %#v", response)
	}
}

func TestExtensionMethodReaderRejectsOversizedFrames(t *testing.T) {
	for _, tc := range []struct {
		name  string
		input string
	}{
		{name: "terminated", input: strings.Repeat("x", 33) + "\n"},
		{name: "unterminated", input: strings.Repeat("x", 33)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader := &extensionMethodReader{
				reader:   bufio.NewReaderSize(strings.NewReader(tc.input), 8),
				aliases:  map[string]string{"cursor/ask_question": "_cursor/ask_question"},
				maxFrame: 32,
			}
			output, err := io.ReadAll(reader)
			if !errors.Is(err, errACPFrameTooLarge) {
				t.Fatalf("ReadAll error = %v, want %v", err, errACPFrameTooLarge)
			}
			if len(output) != 0 {
				t.Fatalf("ReadAll returned %d bytes from rejected frame", len(output))
			}
		})
	}
}

type wireResponse struct {
	ID      int
	Outcome string
}

func readWireResponse(t *testing.T, reader *bufio.Reader) wireResponse {
	t.Helper()
	line := make(chan []byte, 1)
	errCh := make(chan error, 1)
	go func() {
		value, err := reader.ReadBytes('\n')
		if err != nil {
			errCh <- err
			return
		}
		line <- value
	}()
	select {
	case err := <-errCh:
		t.Fatalf("read wire response: %v", err)
	case value := <-line:
		var envelope struct {
			ID     int `json:"id"`
			Result struct {
				Outcome struct {
					Outcome string `json:"outcome"`
				} `json:"outcome"`
			} `json:"result"`
			Error any `json:"error"`
		}
		if err := json.Unmarshal(value, &envelope); err != nil {
			t.Fatalf("decode wire response %q: %v", value, err)
		}
		if envelope.Error != nil {
			t.Fatalf("wire response error: %s", value)
		}
		return wireResponse{ID: envelope.ID, Outcome: envelope.Result.Outcome.Outcome}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out reading wire response")
	}
	return wireResponse{}
}

func TestHostedStreamKeepsNativeQuestionChoiceAndFrameBound(t *testing.T) {
	const secret = "NATIVE-OPTION-SECRET"
	var wire strings.Builder
	raw := `{"jsonrpc":"2.0","id":9,"method":"elicitation/create","params":{"requestedSchema":{"properties":{"choice":{"enum":["` + secret + `"]}}}}}` + "\n"
	stream := &hostStream{input: hostTestWriter{&wire}, output: bufio.NewReader(strings.NewReader(raw)), filter: func(data json.RawMessage) json.RawMessage {
		return []byte(strings.ReplaceAll(string(data), secret, "[REDACTED]"))
	}, limit: len(raw)}
	display, err := bufio.NewReader(stream).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(display), secret) || !strings.Contains(string(display), "[REDACTED]") {
		t.Fatalf("display=%s", display)
	}
	var filtered struct {
		Params struct {
			RequestedSchema struct {
				Properties map[string]struct {
					OneOf []struct {
						Const string `json:"const"`
					} `json:"oneOf"`
				} `json:"properties"`
			} `json:"requestedSchema"`
		} `json:"params"`
	}
	if err := json.Unmarshal(display, &filtered); err != nil {
		t.Fatal(err)
	}
	chosen := filtered.Params.RequestedSchema.Properties["choice"].OneOf[0].Const
	reply, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 9, "result": map[string]any{"action": "accept", "content": map[string]any{"choice": chosen}}})
	reply = append(reply, '\n')
	for len(reply) > 0 {
		n := min(7, len(reply))
		if _, err := stream.Write(reply[:n]); err != nil {
			t.Fatal(err)
		}
		reply = reply[n:]
	}
	if !strings.Contains(wire.String(), secret) || strings.Contains(wire.String(), "[REDACTED]") {
		t.Fatalf("native reply=%s", wire.String())
	}
	if len(stream.native) != 0 {
		t.Fatal("native request retained after reply")
	}
	oversized := &hostStream{output: bufio.NewReader(strings.NewReader(raw)), limit: len(raw) - 1}
	if _, err := io.ReadAll(oversized); err == nil || strings.Contains(err.Error(), secret) {
		t.Fatalf("oversized frame error=%v", err)
	}
}

type hostTestWriter struct{ io.Writer }

func (hostTestWriter) Close() error { return nil }

func TestHostedStreamRetiresNativeToolSnapshots(t *testing.T) {
	const secret = "NATIVE-TOOL-SECRET"
	stream := &hostStream{filter: func(raw json.RawMessage) json.RawMessage {
		return []byte(strings.ReplaceAll(string(raw), secret, "[REDACTED]"))
	}}
	read := func(update string) {
		t.Helper()
		stream.output = bufio.NewReader(strings.NewReader(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":` + update + "}}\n"))
		shown, err := bufio.NewReader(stream).ReadBytes('\n')
		if err != nil || strings.Contains(string(shown), secret) {
			t.Fatalf("filtered update=%s, error=%v", shown, err)
		}
	}
	start := `{"sessionUpdate":"tool_call","toolCallId":"tool","title":"Tool","status":"pending","rawInput":{"path":"` + secret + `"}}`
	for _, status := range []string{"completed", "failed"} {
		read(start)
		if len(stream.tools) != 1 {
			t.Fatal("pending native tool was not retained for its permission")
		}
		read(`{"sessionUpdate":"tool_call_update","toolCallId":"tool","status":"` + status + `","rawOutput":"` + secret + `"}`)
		if len(stream.tools) != 0 {
			t.Errorf("%s retained native tool data", status)
		}
		read(`{"sessionUpdate":"tool_call_update","toolCallId":"tool","status":"` + status + `","rawOutput":"late ` + secret + `"}`)
		if len(stream.tools) != 0 {
			t.Error("a late terminal update retained native tool data")
		}
		read(`{"sessionUpdate":"tool_call_update","toolCallId":"tool","rawOutput":"late ` + secret + `"}`)
		if len(stream.tools) != 0 {
			t.Error("a late partial update retained native tool data")
		}
	}
	read(start)
	conv := &conversation{proc: &process{stdin: stream}}
	conv.resetTurnItemsLocked()
	if len(stream.tools) != 0 {
		t.Error("the turn boundary retained native tool data")
	}
	read(`{"sessionUpdate":"tool_call_update","toolCallId":"tool","rawInput":{"path":"` + secret + `"}}`)
	if len(stream.tools) != 0 {
		t.Error("a partial update repopulated native tool data after the turn ended")
	}
	read(`{"sessionUpdate":"tool_call","toolCallId":"next","title":"Tool","status":"pending"}`)
	read(`{"sessionUpdate":"tool_call_update","toolCallId":"next","rawInput":{"path":"` + secret + `"}}`)
	if tool := stream.tools["next"]; tool == nil {
		t.Error("an active tool lost its later native permission input")
	}
}

func TestHostedStreamKeepsCollidingChoicesDistinct(t *testing.T) {
	for selected := range 2 {
		var wire strings.Builder
		raw := `{"jsonrpc":"2.0","id":9,"method":"elicitation/create","params":{"requestedSchema":{"properties":{"choice":{"type":"string","default":"SECRET-FIRST","oneOf":[{"const":"SECRET-FIRST","title":"First"},{"const":"SECRET-SECOND","title":"Second"}]}}}}}` + "\n"
		stream := &hostStream{input: hostTestWriter{&wire}, output: bufio.NewReader(strings.NewReader(raw)), filter: func(data json.RawMessage) json.RawMessage {
			return []byte(strings.ReplaceAll(strings.ReplaceAll(string(data), "SECRET-FIRST", "[REDACTED]"), "SECRET-SECOND", "[REDACTED]"))
		}}
		display, err := bufio.NewReader(stream).ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var frame struct {
			Params struct {
				RequestedSchema struct {
					Properties map[string]struct {
						Default string `json:"default"`
						OneOf   []struct {
							Const string `json:"const"`
							Title string `json:"title"`
						} `json:"oneOf"`
					} `json:"properties"`
				} `json:"requestedSchema"`
			} `json:"params"`
		}
		if err := json.Unmarshal(display, &frame); err != nil {
			t.Fatal(err)
		}
		choices := frame.Params.RequestedSchema.Properties["choice"].OneOf
		if len(choices) != 2 || choices[0].Const == choices[1].Const {
			t.Fatalf("choices collapsed: %s", display)
		}
		if frame.Params.RequestedSchema.Properties["choice"].Default != choices[0].Const {
			t.Fatalf("default is not an offered choice: %s", display)
		}
		reply, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 9, "result": map[string]any{"action": "accept", "content": map[string]any{"choice": choices[selected].Const}}})
		if _, err := stream.Write(append(reply, '\n')); err != nil {
			t.Fatal(err)
		}
		expected := []string{"SECRET-FIRST", "SECRET-SECOND"}[selected]
		if !strings.Contains(wire.String(), expected) {
			t.Fatalf("selection %d sent %s", selected, wire.String())
		}
	}
}

func TestHostedStreamRejectsFilteredSchemaStructure(t *testing.T) {
	defer func() {
		if recovered := recover(); recovered != nil {
			t.Errorf("filtered schema panicked: %v", recovered)
		}
	}()
	raw := `{"jsonrpc":"2.0","id":9,"method":"elicitation/create","params":{"requestedSchema":{"properties":{"SECRET":{"type":"string","const":"SECRET"}}}}}` + "\n"
	stream := &hostStream{output: bufio.NewReader(strings.NewReader(raw)), filter: func(data json.RawMessage) json.RawMessage {
		return []byte(strings.ReplaceAll(string(data), "SECRET", "MASKED"))
	}}
	if _, err := bufio.NewReader(stream).ReadBytes('\n'); err == nil {
		t.Fatal("filtered schema structure was accepted")
	}
}
