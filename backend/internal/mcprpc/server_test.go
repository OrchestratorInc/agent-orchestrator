package mcprpc

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

type fakeTools struct {
	tools  []Tool
	called string
	args   string
	result Result
	err    error
}

func (f *fakeTools) List(context.Context) []Tool { return f.tools }

func (f *fakeTools) Call(_ context.Context, name string, args json.RawMessage) (Result, error) {
	f.called, f.args = name, string(args)
	return f.result, f.err
}

func roundTrip(t *testing.T, s *Server, body string) map[string]any {
	t.Helper()
	resp := s.Handle(context.Background(), []byte(body))
	if resp == nil {
		t.Fatalf("Handle(%s) = nil, want a response", body)
	}
	raw, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func errorCode(t *testing.T, out map[string]any) int {
	t.Helper()
	e, ok := out["error"].(map[string]any)
	if !ok {
		t.Fatalf("response has no error: %v", out)
	}
	code, ok := e["code"].(float64)
	if !ok {
		t.Fatalf("error has no numeric code: %v", e)
	}
	return int(code)
}

func TestHandleProtocolErrors(t *testing.T) {
	s := &Server{Name: "ao", Version: "test", Tools: &fakeTools{}}
	for _, tc := range []struct {
		name, body string
		code       int
		id         any
	}{
		{name: "not json", body: `{"jsonrpc":`, code: CodeParseError, id: nil},
		{name: "batch", body: `[{"jsonrpc":"2.0","id":1,"method":"ping"}]`, code: CodeInvalidRequest, id: nil},
		{name: "broken batch", body: `[{`, code: CodeParseError, id: nil},
		{name: "wrong version", body: `{"jsonrpc":"1.0","id":1,"method":"ping"}`, code: CodeInvalidRequest, id: float64(1)},
		{name: "object id", body: `{"jsonrpc":"2.0","id":{},"method":"ping"}`, code: CodeInvalidRequest, id: nil},
		{name: "wrong shape", body: `{"jsonrpc":"2.0","id":"a","method":3}`, code: CodeInvalidRequest, id: "a"},
		{name: "unknown method", body: `{"jsonrpc":"2.0","id":"x","method":"resources/list"}`, code: CodeMethodNotFound, id: "x"},
		{name: "call without name", body: `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{}}`, code: CodeInvalidParams, id: float64(2)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := roundTrip(t, s, tc.body)
			if got := errorCode(t, out); got != tc.code {
				t.Fatalf("code = %d, want %d (%v)", got, tc.code, out)
			}
			if out["id"] != tc.id {
				t.Fatalf("id = %#v, want %#v", out["id"], tc.id)
			}
		})
	}
}

func TestHandleNotificationsAndResponsesGetNoReply(t *testing.T) {
	s := &Server{Tools: &fakeTools{}}
	for _, body := range []string{
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}`,
		`{"jsonrpc":"2.0","id":7,"result":{}}`,
	} {
		if resp := s.Handle(context.Background(), []byte(body)); resp != nil {
			t.Fatalf("Handle(%s) = %+v, want no reply", body, resp)
		}
	}
}

func TestInitializeNegotiatesVersion(t *testing.T) {
	s := &Server{Name: "ao", Version: "1.2.3", Instructions: "hello", Tools: &fakeTools{}}
	for _, tc := range []struct{ asked, want string }{
		{asked: "2025-06-18", want: "2025-06-18"},
		{asked: "2025-03-26", want: "2025-03-26"},
		{asked: "2099-01-01", want: ProtocolVersions[0]},
		{asked: "", want: ProtocolVersions[0]},
	} {
		out := roundTrip(t, s, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"`+tc.asked+`","capabilities":{}}}`)
		result := out["result"].(map[string]any)
		if result["protocolVersion"] != tc.want {
			t.Fatalf("asked %q: version = %v, want %s", tc.asked, result["protocolVersion"], tc.want)
		}
		info := result["serverInfo"].(map[string]any)
		if info["name"] != "ao" || info["version"] != "1.2.3" || result["instructions"] != "hello" {
			t.Fatalf("result = %v", result)
		}
		if _, ok := result["capabilities"].(map[string]any)["tools"]; !ok {
			t.Fatalf("capabilities lack tools: %v", result)
		}
	}
}

func TestPingAndToolsList(t *testing.T) {
	s := &Server{Tools: &fakeTools{}}
	if out := roundTrip(t, s, `{"jsonrpc":"2.0","id":1,"method":"ping"}`); out["result"] == nil {
		t.Fatalf("ping result missing: %v", out)
	}
	out := roundTrip(t, s, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	tools, ok := out["result"].(map[string]any)["tools"].([]any)
	if !ok || len(tools) != 0 {
		t.Fatalf("empty registry must list [] not null: %v", out)
	}
	s.Tools = &fakeTools{tools: []Tool{{Name: "status", Description: "d", InputSchema: map[string]any{"type": "object"}}}}
	out = roundTrip(t, s, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	tools = out["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 1 || tools[0].(map[string]any)["name"] != "status" {
		t.Fatalf("tools = %v", tools)
	}
}

func TestToolsCall(t *testing.T) {
	ft := &fakeTools{result: TextResult("ok", map[string]any{"n": 1})}
	s := &Server{Tools: ft}
	out := roundTrip(t, s, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"status"}}`)
	if ft.called != "status" || ft.args != "{}" {
		t.Fatalf("called %q with %q; missing arguments must arrive as {}", ft.called, ft.args)
	}
	result := out["result"].(map[string]any)
	if result["isError"] != nil || result["structuredContent"].(map[string]any)["n"] != float64(1) {
		t.Fatalf("result = %v", result)
	}

	ft.result = ErrorResult("session not found")
	out = roundTrip(t, s, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"session_get","arguments":{"session":"x"}}}`)
	result = out["result"].(map[string]any)
	if result["isError"] != true || out["error"] != nil {
		t.Fatalf("a tool failure must be an isError result, not a protocol error: %v", out)
	}
	if ft.args != `{"session":"x"}` {
		t.Fatalf("args = %s", ft.args)
	}

	ft.err = ErrUnknownTool
	if code := errorCode(t, roundTrip(t, s, `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"nope"}}`)); code != CodeInvalidParams {
		t.Fatalf("unknown tool code = %d", code)
	}
	ft.err = errors.New("boom")
	if code := errorCode(t, roundTrip(t, s, `{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"x"}}`)); code != CodeInternalError {
		t.Fatalf("internal error code = %d", code)
	}
}
