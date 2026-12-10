package anthropicnative

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func streamEvent(kind, fields string) string {
	return fmt.Sprintf("event: %s\r\ndata: {\"type\":%q%s}\r\n\r\n", kind, kind, fields)
}

var startEvent = streamEvent("message_start", `,"message":{"type":"message","role":"assistant","content":[],"stop_reason":null}`)
var toolStart = streamEvent("content_block_start", `,"index":0,"content_block":{"type":"tool_use","id":"id","name":"lookup","input":{}}`)
var endTool = streamEvent("content_block_stop", `,"index":0`)
var stopReasonEvent = streamEvent("message_delta", `,"delta":{"stop_reason":"tool_use"}`)
var stopEvent = streamEvent("message_stop", "")

func TestStreamMessageDeliversTextBeforeMessageStop(t *testing.T) {
	seen := make(chan string, 8)
	release := make(chan struct{})
	const opaque = `{"type":"redacted_thinking", "data":"opaque", "future":9007199254740993}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct{ Stream bool }
		if r.URL.Path != "/v1/messages" || r.Header.Get("x-api-key") != "fixture" || r.Header.Get("anthropic-beta") != "test" || json.NewDecoder(r.Body).Decode(&payload) != nil || !payload.Stream {
			t.Error("bad streaming request")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, startEvent, ": heartbeat\r\n\r\n", streamEvent("content_block_start", `,"index":0,"content_block":{"type":"text","text":""}`), streamEvent("content_block_delta", `,"index":0,"delta":{"type":"text_delta","text":"early"}`))
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		fmt.Fprint(w, streamEvent("content_block_delta", `,"index":0,"delta":{"type":"text_delta","text":"!"}`), endTool,
			streamEvent("content_block_start", `,"index":1,"content_block":{"type":"thinking","thinking":"","future":9007199254740993}`),
			streamEvent("content_block_delta", `,"index":1,"delta":{"type":"thinking_delta","thinking":"private"}`),
			streamEvent("content_block_delta", `,"index":1,"delta":{"type":"signature_delta","signature":"sig+=="}`),
			streamEvent("content_block_stop", `,"index":1`), streamEvent("content_block_start", `,"index":2,"content_block":`+opaque), streamEvent("content_block_stop", `,"index":2`),
			strings.Replace(toolStart, `"index":0`, `"index":3`, 1),
			streamEvent("content_block_delta", `,"index":3,"delta":{"type":"input_json_delta","partial_json":"{\"n\":"}`),
			streamEvent("content_block_delta", `,"index":3,"delta":{"type":"input_json_delta","partial_json":"9007199254740993}"}`),
			streamEvent("content_block_stop", `,"index":3`), stopReasonEvent, stopEvent)
	}))
	defer srv.Close()
	done := make(chan struct{})
	var msg MessagesResponse
	var err error
	go func() {
		defer close(done)
		msg, err = (MessagesClient{Gateway: srv.URL}).StreamMessage(t.Context(), "fixture", MessagesRequest{Beta: "test"}, func(s string) { seen <- s })
	}()
	select {
	case text := <-seen:
		if text != "early" {
			t.Error("unexpected first delta:", text)
		}
	case <-time.After(3 * time.Second):
		t.Error("did not receive text before message_stop")
	}
	close(release)
	<-done
	if err != nil || msg.Type != "message" || msg.Role != "assistant" || msg.StopReason != "tool_use" || len(msg.Content) != 4 {
		t.Fatalf("bad stream result: %+v %v", msg, err)
	}
	if len(seen) != 1 || <-seen != "!" {
		t.Fatal("unexpected text callbacks")
	}
	var text, signed, tool map[string]json.RawMessage
	if json.Unmarshal(msg.Content[0], &text) != nil || string(text["text"]) != `"early!"` || json.Unmarshal(msg.Content[1], &signed) != nil || string(signed["thinking"]) != `"private"` || string(signed["signature"]) != `"sig+=="` || string(signed["future"]) != "9007199254740993" || string(msg.Content[2]) != opaque || json.Unmarshal(msg.Content[3], &tool) != nil || string(tool["input"]) != `{"n":9007199254740993}` {
		t.Fatalf("lost replay data: %s", msg.Content)
	}
}

func TestStreamMessageAcceptsEmptyWaitFragment(t *testing.T) {
	const waitBlock = `{"type":"tool_use","id":"wait-id","name":"wait","input":{}}`
	stream := startEvent +
		streamEvent("content_block_start", `,"index":0,"content_block":{"type":"text","text":""}`) +
		streamEvent("content_block_delta", `,"index":0,"delta":{"type":"text_delta","text":"pending"}`) + endTool +
		streamEvent("content_block_start", `,"index":1,"content_block":`+waitBlock) +
		streamEvent("content_block_delta", `,"index":1,"delta":{"type":"input_json_delta","partial_json":""}`) +
		streamEvent("content_block_stop", `,"index":1`) + stopReasonEvent + stopEvent
	client := MessagesClient{Transport: messagesRoundTrip(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(stream))}, nil
	})}
	var text string
	got, err := client.StreamMessage(t.Context(), "fixture", MessagesRequest{}, func(delta string) { text += delta })
	if err != nil || text != "pending" || got.StopReason != "tool_use" || len(got.Content) != 2 || string(got.Content[1]) != waitBlock {
		t.Fatalf("argumentless wait after interim text: %v", err)
	}
}

func TestStreamMessageRefusesIncompleteTools(t *testing.T) {
	partial := streamEvent("content_block_delta", `,"index":0,"delta":{"type":"input_json_delta","partial_json":"{\"q\":"}`)
	complete := streamEvent("content_block_delta", `,"index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}`)
	for name, stream := range map[string]string{
		"truncated input":      partial + endTool + stopReasonEvent + stopEvent,
		"missing block stop":   complete + stopReasonEvent + stopEvent,
		"missing message stop": complete + endTool + stopReasonEvent,
		"missing stop reason":  complete + endTool + stopEvent,
		"wrong index":          streamEvent("content_block_stop", `,"index":1`) + stopReasonEvent + stopEvent,
		"provider error":       complete + endTool + streamEvent("error", `,"error":{"message":"fixture"}`),
		"oversized event":      ":" + strings.Repeat("a", maxStreamEventBytes) + "\n\n" + endTool + stopReasonEvent + stopEvent,
		"oversized stream":     strings.Repeat(":"+strings.Repeat("a", 1021)+"\n\n", maxMessagesResponseBytes/1024) + endTool + stopReasonEvent + stopEvent,
	} {
		t.Run(name, func(t *testing.T) {
			client := MessagesClient{Transport: messagesRoundTrip(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(startEvent + toolStart + stream))}, nil
			})}
			got, err := client.StreamMessage(t.Context(), "fixture", MessagesRequest{}, nil)
			if err == nil || strings.Contains(err.Error(), "fixture") || len(got.Content) != 0 {
				t.Fatalf("returned partial reply or provider detail: %+v %v", got, err)
			}
		})
	}
}
