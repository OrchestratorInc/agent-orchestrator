package persistenthost

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestACPRelayCapturesIndependentForkForReconnect(t *testing.T) {
	for _, childID := range []string{"child", "", "parent"} {
		t.Run(childID, func(t *testing.T) {
			relay := newTestACPRelay(t)
			provider := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/fork","params":{"sessionId":"parent","cwd":"/tmp"}}`+"\n"), 1)
			result, _ := json.Marshal(map[string]any{"sessionId": childID, "configOptions": []any{}})
			relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, provider)+`,"result":`+string(result)+`}`+"\n"), 1, true)
			state := relay.snapshot()
			if childID == "child" {
				if state.SessionID != "child" || len(state.SessionResult) == 0 {
					t.Fatalf("lost child reconnect state: %+v", state)
				}
			} else if state.SessionID != "" || len(state.SessionResult) != 0 {
				t.Fatalf("malformed fork adopted parent ownership: %+v", state)
			}
		})
	}
}

func TestACPRelayRetainsAvailableCommandsForReconnect(t *testing.T) {
	relay := newTestACPRelay(t)
	provider := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, provider)+`,"result":{"sessionId":"live"}}`+"\n"), 1, true)

	update := func(session, name string) {
		frame := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + session +
			`","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"` + name + `","description":"d"}]}}}` + "\n"
		if forwarded, retained := relayProviderFrame(t, relay, []byte(frame), 1, true); retained || len(forwarded) == 0 {
			t.Fatalf("catalog update was not forwarded: retained=%v frame=%q", retained, forwarded)
		}
	}
	update("live", "review")
	update("live", "compact")
	if got := string(relay.snapshot().AvailableCommands); got != `[{"name":"compact","description":"d"}]` {
		t.Fatalf("retained catalog = %s", got)
	}

	// A catalog for a session the host does not own, such as a loaded subagent
	// session, must not be handed to the controller that reattaches to the live
	// one, nor replace the live one's.
	update("other", "stale")
	if got := string(relay.snapshot().AvailableCommands); got != `[{"name":"compact","description":"d"}]` {
		t.Fatalf("foreign catalog replaced the live one: %s", got)
	}
}

func TestACPRelayKeepsItsSessionAcrossAChildSessionLoad(t *testing.T) {
	relay := newTestACPRelay(t)
	provider := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, provider)+`,"result":{"sessionId":"live"}}`+"\n"), 1, true)
	sessionResult := string(relay.snapshot().SessionResult)

	load := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"child","cwd":"/tmp","mcpServers":[],"_meta":{"`+ACPChildSessionMetaKey+`":true}}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, load)+`,"result":{"sessionId":"child"}}`+"\n"), 1, true)
	if state := relay.snapshot(); state.SessionID != "live" || string(state.SessionResult) != sessionResult {
		t.Fatalf("a child session load took the host's session: %+v", state)
	}

	// An unmarked load is the conversation's own, as before.
	reload := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":3,"method":"session/load","params":{"sessionId":"other","cwd":"/tmp","mcpServers":[]}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, reload)+`,"result":{}}`+"\n"), 1, true)
	if state := relay.snapshot(); state.SessionID != "other" {
		t.Fatalf("session/load = %q, want other", state.SessionID)
	}
}

func TestACPRelayRetainsBrowserCapabilityForReconnect(t *testing.T) {
	relay := newTestACPRelay(t)
	open := `{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[` +
		`{"name":"linear","type":"http","url":"http://127.0.0.1:1/mcp/s/s1/connectors/linear","headers":[{"name":"X-AO-Browser-Capability","value":"wrong"}]},` +
		`{"name":"ao","type":"http","url":"http://127.0.0.1:1/mcp/s/s1/ao","headers":[{"name":"Authorization","value":"Bearer hmac"},{"name":"X-AO-Browser-Capability","value":"cap-live"}]}` +
		`]}}` + "\n"
	provider := relayClientFrame(t, relay, []byte(open), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, provider)+`,"result":{"sessionId":"live"}}`+"\n"), 1, true)
	if state := relay.snapshot(); state.BrowserCapability != "cap-live" || state.AOMCPURL != "http://127.0.0.1:1/mcp/s/s1/ao" {
		t.Fatalf("snapshot = cap:%q url:%q, want cap-live and http://127.0.0.1:1/mcp/s/s1/ao", state.BrowserCapability, state.AOMCPURL)
	}

	childLoad := `{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"child","cwd":"/tmp","mcpServers":[{"name":"ao","type":"http","url":"http://127.0.0.1:1/mcp/s/child/ao","headers":[{"name":"X-AO-Browser-Capability","value":"child-cap"}]}],"_meta":{"` + ACPChildSessionMetaKey + `":true}}}` + "\n"
	load := relayClientFrame(t, relay, []byte(childLoad), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, load)+`,"result":{"sessionId":"child"}}`+"\n"), 1, true)
	if state := relay.snapshot(); state.BrowserCapability != "cap-live" || state.AOMCPURL != "http://127.0.0.1:1/mcp/s/s1/ao" {
		t.Fatalf("child load overwrote state = cap:%q url:%q", state.BrowserCapability, state.AOMCPURL)
	}
}

// A controller's state for the live session, such as the subagents Grok
// announced, is kept for the controller that reattaches after a daemon
// restart, and never reaches the agent.
func TestACPRelayKeepsClientStateForReconnect(t *testing.T) {
	relay := newTestACPRelay(t)
	provider := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, provider)+`,"result":{"sessionId":"live"}}`+"\n"), 1, true)
	if state := relay.snapshot(); !state.KeepsClientState || len(state.ClientState) != 0 {
		t.Fatalf("fresh snapshot = keeps %v, state %s; want it kept and empty", state.KeepsClientState, state.ClientState)
	}

	keep := func(session, state string) {
		t.Helper()
		frame := `{"jsonrpc":"2.0","method":"` + ACPClientStateMethod + `","params":{"sessionId":"` + session + `","state":` + state + `}}` + "\n"
		relayed, err := relay.clientFrame(context.Background(), []byte(frame), 1)
		if err != nil {
			t.Fatal(err)
		}
		if len(relayed.provider) != 0 || len(relayed.client) != 0 {
			t.Fatalf("client state was answered or forwarded: provider=%q client=%q", relayed.provider, relayed.client)
		}
	}
	keep("live", `{"announcedSubagents":[{"session":"child-1"}]}`)
	keep("live", `{"announcedSubagents":[{"session":"child-2"}]}`)
	if got := string(relay.snapshot().ClientState); got != `{"announcedSubagents":[{"session":"child-2"}]}` {
		t.Fatalf("kept state = %s; want the latest", got)
	}

	// A state for a session the host no longer owns is not handed back.
	keep("other", `{"announcedSubagents":[]}`)
	if got := relay.snapshot().ClientState; len(got) != 0 {
		t.Fatalf("foreign state leaked into snapshot: %s", got)
	}
}

func TestACPRelayReclaimsPromptAcrossAttachment(t *testing.T) {
	relay := newTestACPRelay(t)

	providerInit := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`+"\n"), 1)
	initID := frameID(t, providerInit)
	clientInit, journaled := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+initID+`,"result":{"protocolVersion":1,"agentCapabilities":{},"agentInfo":{"name":"fake","version":"1"}}}`+"\n"), 1, true)
	if journaled || frameID(t, clientInit) != "1" {
		t.Fatalf("initialize relay = journaled:%v frame:%s", journaled, clientInit)
	}

	providerSession := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}`+"\n"), 1)
	sessionID := frameID(t, providerSession)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+sessionID+`,"result":{"sessionId":"session-live"}}`+"\n"), 1, true)

	providerPrompt := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"session-live","prompt":[]}}`+"\n"), 1)
	promptID := frameID(t, providerPrompt)

	update, journaled := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"agent_message_chunk":{"content":{"type":"text","text":"survived"}}}}}`+"\n"), 1, true)
	if !journaled || !strings.Contains(string(update), ACPEventIDMetaKey) {
		t.Fatalf("prompt update = journaled:%v frame:%s", journaled, update)
	}

	response, journaled := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+promptID+`,"result":{"stopReason":"end_turn"}}`+"\n"), 1, true)
	if !journaled || frameID(t, response) != "3" || !strings.Contains(string(response), ACPEventIDMetaKey) {
		t.Fatalf("prompt response = journaled:%v frame:%s", journaled, response)
	}

	state := relay.snapshot()
	if state.SessionID != "session-live" || state.ActivePrompt ||
		state.PendingResultEventID == "" || len(state.InitializeResult) == 0 {
		t.Fatalf("reconnect state = %+v", state)
	}
	replay := relayReplayFrames(t, relay)
	if len(replay) != 2 || !strings.Contains(string(replay[0]), "session/update") ||
		!strings.Contains(string(replay[1]), ACPPromptResultMethod) {
		t.Fatalf("replay frames = %q", replay)
	}

	// A new SDK starts its local request IDs over. The host still allocates a
	// fresh provider-side ID, so it cannot collide with the old prompt.
	providerNext := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/set_mode","params":{}}`+"\n"), 2)
	if nextID := frameID(t, providerNext); nextID == "1" || nextID == promptID {
		t.Fatalf("replacement request reused provider id %s", nextID)
	}

	if frame := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"_ao/persistent_prompt_ack","params":{"eventId":"wrong"}}`+"\n"), 2); len(frame) != 0 {
		t.Fatalf("private ack leaked to provider: %s", frame)
	}
	if replay := relayReplayFrames(t, relay); len(replay) != 2 {
		t.Fatalf("mismatched ack discarded %d replay frames", len(replay))
	}
	ack, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "method": ACPPromptAckMethod,
		"params": map[string]string{"eventId": state.PendingResultEventID},
	})
	if frame := relayClientFrame(t, relay, append(ack, '\n'), 2); len(frame) != 0 {
		t.Fatalf("private ack leaked to provider: %s", frame)
	}
	if replay := relayReplayFrames(t, relay); len(replay) != 0 {
		t.Fatalf("acknowledged replay retained %d frames", len(replay))
	}
}

func TestACPRelayTracksActiveCompactionPrompt(t *testing.T) {
	relay := newTestACPRelay(t)

	// Start /compact prompt
	providerPrompt := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"session-live","prompt":[{"type":"text","text":"/compact"}]}}`+"\n"), 1)
	promptID := frameID(t, providerPrompt)

	state := relay.snapshot()
	if !state.ActivePrompt {
		t.Fatal("ActivePrompt = false, want true")
	}
	if !state.ActiveCompaction {
		t.Fatal("ActiveCompaction = false, want true for /compact prompt")
	}

	// Complete prompt
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+promptID+`,"result":{"stopReason":"end_turn"}}`+"\n"), 1, true)

	stateAfter := relay.snapshot()
	if stateAfter.ActivePrompt {
		t.Fatal("ActivePrompt = true, want false after completion")
	}
	if stateAfter.ActiveCompaction {
		t.Fatal("ActiveCompaction = true, want false after completion")
	}
}

func TestACPRelayGivesReplayedProviderRequestStableIdentity(t *testing.T) {
	relay := newTestACPRelay(t)
	frame := []byte(`{"jsonrpc":"2.0","id":"permission-7","method":"session/request_permission","params":{"sessionId":"s","options":[]}}` + "\n")
	first, _ := relayProviderFrame(t, relay, frame, 1, true)
	second, _ := relayProviderFrame(t, relay, frame, 2, true)
	firstID := frameMetaString(t, first, ACPRequestIDMetaKey)
	secondID := frameMetaString(t, second, ACPRequestIDMetaKey)
	if firstID == "" || firstID != secondID {
		t.Fatalf("stable request identities = %q, %q", firstID, secondID)
	}
	relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":"permission-7","result":{"outcome":"cancelled"}}`+"\n"), 2)
	third, _ := relayProviderFrame(t, relay, frame, 2, true)
	thirdID := frameMetaString(t, third, ACPRequestIDMetaKey)
	if thirdID == firstID {
		t.Fatalf("reused provider wire id retained completed interaction identity %q", thirdID)
	}
}

func TestACPRelayAcceptsInteractionCommandIdempotently(t *testing.T) {
	relay := newTestACPRelay(t)
	prompt := relayClientFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{}}`+"\n"), 1)
	request, _ := relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":"permission-7","method":"session/request_permission","params":{}}`+"\n"),
		1, true)
	requestID := frameMetaString(t, request, ACPRequestIDMetaKey)
	command := func(id int, decision string) acpClientFrames {
		t.Helper()
		frame, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": id, "method": ACPInteractionCommandMethod,
			"params": map[string]any{
				"requestId": requestID, "kind": "approval",
				"decision": map[string]string{"id": decision},
			},
		})
		result, err := relay.clientFrame(context.Background(), append(frame, '\n'), 1)
		if err != nil {
			t.Fatal(err)
		}
		if len(result.provider) != 0 {
			t.Fatalf("private command leaked to provider: %s", result.provider)
		}
		return result
	}
	eventID := frameResultString(t, command(10, "allow").client, "eventId")
	if eventID == "" || frameResultString(t, command(11, "allow").client, "eventId") != eventID {
		t.Fatal("identical command was not acknowledged with one stable event id")
	}
	if changed := command(12, "reject").client; !bytes.Contains(changed, []byte(`"error"`)) {
		t.Fatalf("changed command was accepted: %s", changed)
	}

	replay := relayReplayFrames(t, relay)
	if len(replay) != 2 || !bytes.Contains(replay[1], []byte(`"providerPending":true`)) {
		t.Fatalf("pending interaction replay = %q", replay)
	}
	relayClientFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":"permission-7","result":{"outcome":"cancelled"}}`+"\n"), 1)
	replay = relayReplayFrames(t, relay)
	if len(replay) != 1 || !bytes.Contains(replay[0], []byte(`"providerPending":false`)) {
		t.Fatalf("settled interaction replay = %q", replay)
	}
	relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":`+frameID(t, prompt)+`,"result":{"stopReason":"end_turn"}}`+"\n"),
		1, true)
}

func TestACPRelayPreservesInteractionCausalityAcrossReplay(t *testing.T) {
	relay := newTestACPRelay(t)
	prompt := relayClientFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{}}`+"\n"), 1)
	relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","method":"session/update","params":{"marker":"before"}}`+"\n"),
		1, true)
	request, _ := relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":"permission-7","method":"session/request_permission","params":{}}`+"\n"),
		1, true)
	requestID := frameMetaString(t, request, ACPRequestIDMetaKey)
	command := []byte(`{"jsonrpc":"2.0","id":10,"method":"` + ACPInteractionCommandMethod +
		`","params":{"requestId":"` + requestID + `","kind":"approval","decision":{"id":"allow"}}}` + "\n")
	if _, err := relay.clientFrame(context.Background(), command, 1); err != nil {
		t.Fatal(err)
	}
	relayClientFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":"permission-7","result":{"outcome":"selected"}}`+"\n"), 1)
	relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","method":"session/update","params":{"marker":"after"}}`+"\n"),
		1, true)
	relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":`+frameID(t, prompt)+`,"result":{"stopReason":"end_turn"}}`+"\n"),
		1, true)

	replay := relayReplayFrames(t, relay)
	if len(replay) != 4 || !bytes.Contains(replay[0], []byte(`"marker":"before"`)) ||
		!bytes.Contains(replay[1], []byte(ACPInteractionCommandMethod)) ||
		!bytes.Contains(replay[2], []byte(`"marker":"after"`)) ||
		!bytes.Contains(replay[3], []byte(ACPPromptResultMethod)) {
		t.Fatalf("causal replay order = %q", replay)
	}
}

func TestACPRelayReplaysProviderCancellationAfterItsRequest(t *testing.T) {
	relay := newTestACPRelay(t)
	relayClientFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{}}`+"\n"), 1)
	relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":"permission-7","method":"session/request_permission","params":{}}`+"\n"),
		1, true)
	relayProviderFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":"permission-7"}}`+"\n"),
		1, true)

	replay := relayReplayFrames(t, relay)
	if len(replay) != 2 || !bytes.Contains(replay[0], []byte("session/request_permission")) ||
		!bytes.Contains(replay[1], []byte("$/cancel_request")) {
		t.Fatalf("request/cancellation replay order = %q", replay)
	}
}

func TestACPRelayRewritesClientCancellationToProviderRequestID(t *testing.T) {
	relay := newTestACPRelay(t)
	relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":99,"method":"initialize","params":{}}`+"\n"), 7)
	request := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{}}`+"\n"), 7)
	providerID := frameID(t, request)
	cancel := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"$/cancel_request","params":{"requestId":1}}`+"\n"), 7)
	var envelope struct {
		Params struct {
			RequestID json.RawMessage `json:"requestId"`
		} `json:"params"`
	}
	if err := json.Unmarshal(cancel, &envelope); err != nil {
		t.Fatal(err)
	}
	if string(envelope.Params.RequestID) != providerID {
		t.Fatalf("cancel target = %s, want provider id %s", envelope.Params.RequestID, providerID)
	}
}

func TestACPRelayDeduplicatesSessionCancelAcrossAttachments(t *testing.T) {
	relay := newTestACPRelay(t)
	prompt := relayClientFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{}}`+"\n"), 1)
	cancel := []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s"}}` + "\n")
	if frame := relayClientFrame(t, relay, cancel, 1); len(frame) == 0 {
		t.Fatal("first session/cancel was suppressed")
	}
	if frame := relayClientFrame(t, relay, cancel, 2); len(frame) != 0 {
		t.Fatalf("duplicate session/cancel crossed attachment boundary: %s", frame)
	}

	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, prompt)+`,"result":{"stopReason":"cancelled"}}`+"\n"), 2, true)
	ack, _ := json.Marshal(map[string]any{"method": ACPPromptAckMethod, "params": map[string]string{"eventId": relay.snapshot().PendingResultEventID}})
	relayClientFrame(t, relay, ack, 2)
	relayClientFrame(t, relay,
		[]byte(`{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{}}`+"\n"), 2)
	if frame := relayClientFrame(t, relay, cancel, 2); len(frame) == 0 {
		t.Fatal("new prompt inherited prior cancellation")
	}
}

func newTestACPRelay(t *testing.T) *acpRelay {
	t.Helper()
	relay, err := newACPRelay(context.Background(), filepath.Join(t.TempDir(), "prompt.journal"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.close(context.Background()) })
	return relay
}

func relayReplayFrames(t *testing.T, relay *acpRelay) [][]byte {
	t.Helper()
	var replay bytes.Buffer
	if err := relay.replayTo(context.Background(), &replay); err != nil {
		t.Fatal(err)
	}
	lines := bytes.SplitAfter(replay.Bytes(), []byte{'\n'})
	frames := make([][]byte, 0, len(lines))
	for _, line := range lines {
		if len(line) > 0 {
			frames = append(frames, append([]byte(nil), line...))
		}
	}
	return frames
}

func relayClientFrame(t *testing.T, relay *acpRelay, frame []byte, generation uint64) []byte {
	t.Helper()
	rewritten, err := relay.clientFrame(context.Background(), frame, generation)
	if err != nil {
		t.Fatal(err)
	}
	return rewritten.provider
}

func relayProviderFrame(
	t *testing.T,
	relay *acpRelay,
	frame []byte,
	generation uint64,
	attached bool,
) ([]byte, bool) {
	t.Helper()
	rewritten, retainedByACP, err := relay.providerFrame(context.Background(), frame, generation, attached)
	if err != nil {
		t.Fatal(err)
	}
	return rewritten, retainedByACP
}

func frameID(t *testing.T, frame []byte) string {
	t.Helper()
	var envelope struct {
		ID json.RawMessage `json:"id"`
	}
	if err := json.Unmarshal(frame, &envelope); err != nil {
		t.Fatalf("decode frame %q: %v", frame, err)
	}
	return string(envelope.ID)
}

func frameMetaString(t *testing.T, frame []byte, key string) string {
	t.Helper()
	var envelope struct {
		Params struct {
			Meta map[string]any `json:"_meta"`
		} `json:"params"`
	}
	if err := json.Unmarshal(frame, &envelope); err != nil {
		t.Fatalf("decode frame %q: %v", frame, err)
	}
	value, _ := envelope.Params.Meta[key].(string)
	return value
}

func frameResultString(t *testing.T, frame []byte, key string) string {
	t.Helper()
	var envelope struct {
		Result map[string]string `json:"result"`
	}
	if err := json.Unmarshal(frame, &envelope); err != nil {
		t.Fatalf("decode frame %q: %v", frame, err)
	}
	return envelope.Result[key]
}

func TestACPRelaySettlesStalledPrompt(t *testing.T) {
	relay, promptID := startStallTestPrompt(t)

	// A prompt whose adapter is still producing output never trips the watchdog.
	update, _ := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"agent_message_chunk":{"content":{"type":"text","text":"working"}}}}}`+"\n"), 1, true)
	if !strings.Contains(string(update), ACPEventIDMetaKey) {
		t.Fatalf("prompt update not journaled: %s", update)
	}
	if frame := failStalled(t, relay, 1, time.Now()).client; frame != nil {
		t.Fatalf("fresh prompt tripped the stall watchdog: %s", frame)
	}

	stalledAt := time.Now().Add(2 * promptStallTimeout)
	first := failStalled(t, relay, 1, stalledAt)
	// The adapter still owns the turn; the watchdog cancels it and keeps the
	// prompt active until the adapter answers or the grace runs out.
	if want := `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"session-live"}}` + "\n"; string(first.provider) != want {
		t.Fatalf("adapter frame = %s, want %s", first.provider, want)
	}
	if first.client != nil || !relay.snapshot().ActivePrompt {
		t.Fatalf("watchdog settled the prompt before the adapter answered the cancel: %+v", first)
	}
	if frames := failStalled(t, relay, 1, stalledAt.Add(promptStallCancelGrace/2)); frames.client != nil || frames.provider != nil {
		t.Fatalf("watchdog acted again inside the cancel grace: %+v", frames)
	}

	// A wedged adapter never answers: the relay settles the prompt without it.
	response := failStalled(t, relay, 1, stalledAt.Add(promptStallCancelGrace)).client
	if response == nil || frameID(t, response) != promptID {
		t.Fatalf("stalled prompt response = %s", response)
	}
	var failure struct {
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(response, &failure); err != nil {
		t.Fatalf("decode stalled response %q: %v", response, err)
	}
	if failure.Error.Code != -32603 || !strings.Contains(failure.Error.Message, "provider stopped responding") {
		t.Fatalf("stalled response error = %+v", failure.Error)
	}
	// An adapter that ignored the cancel may still emit, so the failure must not
	// carry the marker that releases the controller's queue.
	if strings.Contains(string(response), ACPPromptStalledDataKey) {
		t.Fatalf("wedged-adapter failure carries the %s marker: %s", ACPPromptStalledDataKey, response)
	}

	state := relay.snapshot()
	if state.ActivePrompt || state.PendingResultEventID == "" {
		t.Fatalf("post-stall state = %+v", state)
	}
	replay := relayReplayFrames(t, relay)
	if len(replay) == 0 || !strings.Contains(string(replay[len(replay)-1]), ACPPromptResultMethod) {
		t.Fatalf("stall completion missing from replay: %d frames", len(replay))
	}

	// The adapter's own answer to the failed prompt arrives late. It must not
	// reach the controller under the relay's provider id.
	if late, _ := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+promptID+`,"result":{"stopReason":"cancelled"}}`+"\n"), 1, true); len(late) != 0 {
		t.Fatalf("late adapter response leaked: %s", late)
	}

	// The turn is terminal: the watchdog must not fire again, and once the
	// controller acknowledges the synthetic completion, the session accepts a
	// new prompt instead of refusing it as still-active.
	if frame := failStalled(t, relay, 1, time.Now().Add(2*promptStallTimeout)).client; frame != nil {
		t.Fatalf("settled stall fired twice: %s", frame)
	}
	ack, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "method": ACPPromptAckMethod,
		"params": map[string]string{"eventId": state.PendingResultEventID},
	})
	if frame := relayClientFrame(t, relay, append(ack, '\n'), 1); len(frame) != 0 {
		t.Fatalf("private ack leaked to provider: %s", frame)
	}
	if provider := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"session-live","prompt":[]}}`+"\n"), 1); len(provider) == 0 {
		t.Fatalf("session refused a new prompt after the stall settlement")
	}
}

// A restarted daemon adopts the running turn and waits for its completion, so
// the watchdog must still cover a prompt an earlier controller sent.
func TestACPRelaySettlesStalledPromptAfterReattach(t *testing.T) {
	relay, _ := startStallTestPrompt(t)

	stalledAt := time.Now().Add(2 * promptStallTimeout)
	failStalled(t, relay, 2, stalledAt)
	frame := failStalled(t, relay, 2, stalledAt.Add(promptStallCancelGrace)).client
	if !strings.Contains(string(frame), ACPPromptResultMethod) || !strings.Contains(string(frame), "provider stopped responding") {
		t.Fatalf("reattached controller got %s, want the private prompt result carrying the failure", frame)
	}
}

// A turn parked on a permission or elicitation is silent by design; the
// daemon waits up to approvalWait for a permission, and without limit for a
// question.
func TestACPRelayStallWatchdogWaitsOnTheClient(t *testing.T) {
	relay, _ := startStallTestPrompt(t)
	permission, _ := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"session-live","toolCall":{"toolCallId":"t1"},"options":[]}}`+"\n"), 1, true)

	if frame := failStalled(t, relay, 1, time.Now().Add(2*promptStallTimeout)).client; frame != nil {
		t.Fatalf("watchdog failed a prompt waiting on the user: %s", frame)
	}

	// The user answers long after the request: the adapter resumes from here.
	relay.lastActivityAt = time.Now().Add(-time.Hour)
	relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, permission)+`,"result":{"outcome":{"outcome":"selected","optionId":"allow"}}}`+"\n"), 1)
	if frame := failStalled(t, relay, 1, time.Now().Add(promptStallTimeout/2)).client; frame != nil {
		t.Fatalf("watchdog counted the wait for the user as adapter silence: %s", frame)
	}
	if frames := failStalled(t, relay, 1, time.Now().Add(2*promptStallTimeout)); frames.provider == nil {
		t.Fatal("watchdog ignored adapter silence after the user answered")
	}
}

func TestACPRelayStallWatchdogWaitsOnARunningTool(t *testing.T) {
	relay, promptID := startStallTestPrompt(t)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"sessionUpdate":"tool_call","toolCallId":"watch","title":"gh run watch","kind":"execute"}}}`+"\n"), 1, true)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"sessionUpdate":"tool_call_update","toolCallId":"watch","title":"gh run watch"}}}`+"\n"), 1, true)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"sessionUpdate":"tool_call","toolCallId":"read","status":"completed"}}}`+"\n"), 1, true)

	if frames := failStalled(t, relay, 1, time.Now().Add(6*promptStallTimeout)); frames.client != nil || frames.provider != nil {
		t.Fatalf("watchdog cancelled a turn with a running tool: %+v", frames)
	}

	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"sessionUpdate":"tool_call_update","toolCallId":"watch","status":"completed"}}}`+"\n"), 1, true)
	if frames := failStalled(t, relay, 1, time.Now().Add(promptStallTimeout/2)); frames.provider != nil {
		t.Fatalf("watchdog counted the tool's run time as adapter silence: %+v", frames)
	}
	if frames := failStalled(t, relay, 1, time.Now().Add(2*promptStallTimeout)); frames.provider == nil {
		t.Fatal("watchdog ignored adapter silence after the tool finished")
	}

	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"sessionUpdate":"tool_call","toolCallId":"orphan","status":"in_progress"}}}`+"\n"), 1, true)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+promptID+`,"result":{"stopReason":"cancelled"}}`+"\n"), 1, true)
	ack, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "method": ACPPromptAckMethod,
		"params": map[string]string{"eventId": relay.snapshot().PendingResultEventID},
	})
	relayClientFrame(t, relay, append(ack, '\n'), 1)
	relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"session-live","prompt":[]}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"sessionUpdate":"tool_call_update","toolCallId":"orphan","status":"in_progress"}}}`+"\n"), 1, true)
	if frames := failStalled(t, relay, 1, time.Now().Add(2*promptStallTimeout)); frames.provider == nil {
		t.Fatal("a tool from the previous turn kept the watchdog off")
	}
}

func TestACPRelayStallWatchdogStopsWaitingOnAToolAfterStop(t *testing.T) {
	relay, _ := startStallTestPrompt(t)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"sessionUpdate":"tool_call","toolCallId":"watch","status":"in_progress"}}}`+"\n"), 1, true)
	relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"session-live"}}`+"\n"), 1)
	if frames := failStalled(t, relay, 1, time.Now().Add(promptStallTimeout/2)); frames.provider != nil {
		t.Fatalf("watchdog acted before the adapter was silent for the timeout: %+v", frames)
	}
	if frames := failStalled(t, relay, 1, time.Now().Add(2*promptStallTimeout)); frames.provider == nil {
		t.Fatal("an adapter that ignored Stop with a tool open was never recovered")
	}
}

// The adapter keeps emitting from the cancelled turn until it answers. That
// output belongs to the stalled prompt, and the answer ends it with the stall
// failure, so the next prompt starts on a quiet adapter.
func TestACPRelayStalledPromptEndsWhenTheAdapterAnswersTheCancel(t *testing.T) {
	relay, promptID := startStallTestPrompt(t)
	stalledAt := time.Now().Add(2 * promptStallTimeout)
	if first := failStalled(t, relay, 1, stalledAt); len(first.provider) == 0 {
		t.Fatal("watchdog did not cancel the stalled prompt")
	}

	late, _ := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"session-live","update":{"agent_message_chunk":{"content":{"type":"text","text":"tail of the old turn"}}}}}`+"\n"), 1, true)
	if !strings.Contains(string(late), ACPEventIDMetaKey) || !relay.snapshot().ActivePrompt {
		t.Fatalf("output after the cancel left the stalled prompt: active=%v frame=%s", relay.snapshot().ActivePrompt, late)
	}

	// The answer arrives as a plain cancelled result; the turn still ends as a stall.
	answer, _ := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+promptID+`,"result":{"stopReason":"cancelled"}}`+"\n"), 1, true)
	if !strings.Contains(string(answer), `"`+ACPPromptStalledDataKey+`":true`) || strings.Contains(string(answer), "cancelled") {
		t.Fatalf("answer to the cancelled prompt = %s, want the stall failure", answer)
	}
	state := relay.snapshot()
	if state.ActivePrompt || state.PendingResultEventID == "" {
		t.Fatalf("post-answer state = %+v", state)
	}
	if frames := failStalled(t, relay, 1, stalledAt.Add(2*promptStallCancelGrace)); frames.client != nil || frames.provider != nil {
		t.Fatalf("watchdog acted after the adapter answered: %+v", frames)
	}
	if len(relay.abandonedPrompts) != 0 {
		t.Fatalf("an answered prompt must not be marked abandoned: %v", relay.abandonedPrompts)
	}
}

// Answering a side-channel RPC (such as background-task polling every few
// seconds while the session is open) proves only that the adapter's event loop
// is alive, not that the active prompt is making progress. Those responses must
// not reset the stall watchdog.
func TestACPRelayStallWatchdogIgnoresNonPromptRPCResponses(t *testing.T) {
	relay, _ := startStallTestPrompt(t)

	// Pretend the prompt has already been silent for longer than promptStallTimeout.
	stale := time.Now().Add(-2 * promptStallTimeout)
	relay.lastActivityAt = stale

	// Client polls _ao/session/background_tasks and the adapter responds.
	poll := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":99,"method":"_ao/session/background_tasks","params":{"sessionId":"session-live"}}`+"\n"), 1)
	if len(poll) == 0 {
		t.Fatal("background-tasks poll was not forwarded")
	}
	resp, _ := relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, poll)+`,"result":{"tasks":[]}}`+"\n"), 1, true)
	if len(resp) == 0 {
		t.Fatal("background-tasks response was not forwarded")
	}

	if !relay.lastActivityAt.Equal(stale) {
		t.Fatalf("non-prompt RPC response reset lastActivityAt: got %v, want %v", relay.lastActivityAt, stale)
	}
	if first := failStalled(t, relay, 1, time.Now()); len(first.provider) == 0 {
		t.Fatal("non-prompt RPC response prevented stall watchdog from firing")
	}
}

func startStallTestPrompt(t *testing.T) (*acpRelay, string) {
	t.Helper()
	relay := newTestACPRelay(t)
	providerInit := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, providerInit)+`,"result":{"protocolVersion":1}}`+"\n"), 1, true)
	providerSession := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}`+"\n"), 1)
	relayProviderFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":`+frameID(t, providerSession)+`,"result":{"sessionId":"session-live"}}`+"\n"), 1, true)
	providerPrompt := relayClientFrame(t, relay, []byte(`{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"session-live","prompt":[]}}`+"\n"), 1)
	return relay, frameID(t, providerPrompt)
}

func failStalled(t *testing.T, relay *acpRelay, generation uint64, now time.Time) acpClientFrames {
	t.Helper()
	frames, err := relay.failStalledPrompt(context.Background(), generation, true, now)
	if err != nil {
		t.Fatal(err)
	}
	return frames
}
