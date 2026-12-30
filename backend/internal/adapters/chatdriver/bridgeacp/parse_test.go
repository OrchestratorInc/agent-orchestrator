package bridgeacp

import (
	"encoding/json"
	"io"
	"reflect"
	"strings"
	"testing"
)

type recordedSink struct {
	events   []string
	nativeID string
	failure  string
}

func (r *recordedSink) Text(text string)    { r.events = append(r.events, "text:"+text) }
func (r *recordedSink) Thought(text string) { r.events = append(r.events, "thought:"+text) }
func (r *recordedSink) ToolStarted(id, title string, _ any) {
	r.events = append(r.events, "tool:"+id+":"+title)
}
func (r *recordedSink) ToolRetitled(id, title string) {
	r.events = append(r.events, "title:"+id+":"+title)
}
func (r *recordedSink) ToolFinished(id, output string, failed bool, _ ...toolImage) {
	status := "ok"
	if failed {
		status = "failed"
	}
	r.events = append(r.events, "done:"+id+":"+status+":"+output)
}
func (r *recordedSink) NativeSession(id string) { r.nativeID = id }
func (r *recordedSink) DeviceReached()          {}
func (r *recordedSink) Failed(message string)   { r.failure = message }

func TestParseClaudeStreamJSON(t *testing.T) {
	output := strings.Join([]string{
		`{"type":"system","subtype":"init","session_id":"T-1"}`,
		`{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Hi. "},{"type":"tool_use","id":"tu1","name":"Bash","input":{"cmd":"ls"}}]},"session_id":"T-1"}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":[{"type":"text","text":"a.go"}]}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"text","text":"Done."}]}}`,
		`{"type":"result","subtype":"success","result":"Hi. Done.","session_id":"T-1","is_error":false}`,
	}, "\n")
	sink := &recordedSink{}
	if err := Parse(strings.NewReader(output), FormatJSONLines, sink); err != nil {
		t.Fatal(err)
	}
	want := []string{"thought:hmm", "text:Hi. ", "tool:tu1:Bash", "done:tu1:ok:a.go", "text:Done."}
	if !reflect.DeepEqual(sink.events, want) {
		t.Fatalf("events = %#v, want %#v", sink.events, want)
	}
	if sink.nativeID != "T-1" || sink.failure != "" {
		t.Fatalf("native = %q failure = %q", sink.nativeID, sink.failure)
	}
}

func TestParseResultOnlyWhenNothingStreamed(t *testing.T) {
	sink := &recordedSink{}
	output := `{"type":"result","result":"only answer","session_id":"s"}`
	if err := Parse(strings.NewReader(output), FormatJSONLines, sink); err != nil {
		t.Fatal(err)
	}
	if want := []string{"text:only answer"}; !reflect.DeepEqual(sink.events, want) {
		t.Fatalf("events = %#v, want %#v", sink.events, want)
	}
}

func TestParseFailedResult(t *testing.T) {
	sink := &recordedSink{}
	output := `{"type":"result","is_error":true,"result":"rate limited"}`
	if err := Parse(strings.NewReader(output), FormatJSONLines, sink); err != nil {
		t.Fatal(err)
	}
	if sink.failure != "rate limited" {
		t.Fatalf("failure = %q", sink.failure)
	}
}

func TestParseGenericDeltaEvents(t *testing.T) {
	output := strings.Join([]string{
		`{"type":"session.started","sessionId":"abc"}`,
		`{"type":"text_delta","delta":"Hel"}`,
		`{"type":"text_delta","delta":"lo"}`,
		`{"type":"tool_call","id":"c1","name":"read_file","arguments":{"path":"x"}}`,
		`{"type":"tool_result","id":"c1","output":"contents"}`,
		`{"type":"message","role":"assistant","text":"Hello"}`,
		`not json at all`,
	}, "\n")
	sink := &recordedSink{}
	if err := Parse(strings.NewReader(output), FormatJSONLines, sink); err != nil {
		t.Fatal(err)
	}
	want := []string{"text:Hel", "text:lo", "tool:c1:read_file", "done:c1:ok:contents", "text:not json at all\n"}
	if !reflect.DeepEqual(sink.events, want) {
		t.Fatalf("events = %#v, want %#v", sink.events, want)
	}
	if sink.nativeID != "abc" {
		t.Fatalf("native = %q", sink.nativeID)
	}
}

func TestParseJSONDocumentWithTrailingTerminalNoise(t *testing.T) {
	// Mastra Code prints terminal reset sequences after its JSON result.
	output := `{"status":"completed","text":"answer","threadId":"th-1"}` + "\n\x1b[?2004l\x1b[<u\x1b[?25h\n"
	sink := &recordedSink{}
	if err := Parse(strings.NewReader(output), FormatJSONDocument, sink); err != nil {
		t.Fatal(err)
	}
	if want := []string{"text:answer"}; !reflect.DeepEqual(sink.events, want) {
		t.Fatalf("events = %#v, want %#v", sink.events, want)
	}
	if sink.nativeID != "th-1" {
		t.Fatalf("native = %q", sink.nativeID)
	}
}

func TestParseJSONDocumentFailures(t *testing.T) {
	for name, output := range map[string]string{
		"continue": `{"status":"error","message":"The request failed"}`,
		"mastra":   `{"status":"error","text":"","error":{"name":"Error","message":"missing key"}}`,
	} {
		sink := &recordedSink{}
		if err := Parse(strings.NewReader(output), FormatJSONDocument, sink); err != nil {
			t.Fatal(err)
		}
		if sink.failure == "" || len(sink.events) != 0 {
			t.Fatalf("%s: failure = %q events = %#v", name, sink.failure, sink.events)
		}
	}
}

func TestParseText(t *testing.T) {
	sink := &recordedSink{}
	if err := Parse(strings.NewReader("one\ntwo\n"), FormatText, sink); err != nil {
		t.Fatal(err)
	}
	if want := []string{"text:one\n", "text:two\n"}; !reflect.DeepEqual(sink.events, want) {
		t.Fatalf("events = %#v, want %#v", sink.events, want)
	}
}

// Recorded from codewhale 0.10.1 `exec --output-format stream-json`.
func TestParseCodewhaleExecStream(t *testing.T) {
	output := strings.Join([]string{
		`{"type":"content","content":"KI","schema_version":1,"schema":"codewhale.exec-stream"}`,
		`{"type":"content","content":"WI","schema_version":1,"schema":"codewhale.exec-stream"}`,
		`{"type":"session_capture","content":"<redacted:transcript>","saved_session_id":"94ac8f04-1","schema_version":1,"schema":"codewhale.exec-stream"}`,
		`{"type":"done","schema_version":1,"schema":"codewhale.exec-stream"}`,
	}, "\n")
	sink := &recordedSink{}
	if err := Parse(strings.NewReader(output), FormatJSONLines, sink); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sink.events, []string{"text:KI", "text:WI"}) || sink.nativeID != "94ac8f04-1" {
		t.Fatalf("events = %#v native = %q", sink.events, sink.nativeID)
	}
}

// Tau prints Pi's events (tau_agent/events.py, 0.4.13).
func TestParsePerplexityEvents(t *testing.T) {
	sink := &recordedSink{}
	stream := `{"type":"session.started","thread_id":"93e8326d-08bb-4c33-97c5-5488b5f9881d"}
{"type":"item.completed","item":{"id":"k/user","kind":"user_message","text":"hi"}}
{"type":"item.started","item":{"id":"k/s1","kind":"step","title":"Running ls","tool_name":"bash","status":"pending","detail":{"kind":"command","text":"ls"}}}
{"type":"item.updated","item":{"id":"k/s1","kind":"step","title":"Running ls","tool_name":"bash","status":"pending"}}
{"type":"item.updated","item":{"id":"k/s1","kind":"step","title":"Ran ls","tool_name":"bash","status":"pending"}}
{"type":"item.completed","item":{"id":"k/s1","kind":"step","title":"Ran ls","tool_name":"bash","status":"failed","detail":[{"kind":"command","text":"ls"},{"kind":"output","header":"Output","text":"no such file"}]}}
{"type":"item.started","item":{"id":"k/answer","kind":"answer_markdown","markdown":"- Apple"}}
{"type":"item.completed","item":{"id":"k/answer","kind":"answer_markdown","markdown":"- Banana"}}
{"type":"interaction.requested","kind":"questions","questions":[{"prompt":"Which one?","options":[{"label":"Blue","description":"Calm"},{"label":"Red"}]}]}
{"type":"error","error":"the session asked a question","code":"interaction_required"}`
	if err := Parse(strings.NewReader(stream), FormatPerplexityEvents, sink); err != nil {
		t.Fatal(err)
	}
	want := []string{"tool:k/s1:Running ls", "title:k/s1:Ran ls", "done:k/s1:failed:no such file", "text:- Banana", "text:\n\nWhich one?\n- Blue: Calm\n- Red"}
	if !reflect.DeepEqual(sink.events, want) || sink.nativeID != "93e8326d-08bb-4c33-97c5-5488b5f9881d" || sink.failure != "" {
		t.Fatalf("events = %q, id = %q, failure = %q", sink.events, sink.nativeID, sink.failure)
	}
	if input := perplexityStepInput("bash", json.RawMessage(`{"kind":"command","text":"ls"}`)); !reflect.DeepEqual(input, map[string]any{"command": "ls"}) {
		t.Fatalf("step input = %v", input)
	}
	asked := &recordedSink{}
	nested := `{"type":"interaction.requested","questions":[{"prompt":"Which one?"}]}
{"type":"turn.failed","error":{"code":"interaction_required","message":"waiting"}}`
	if err := Parse(strings.NewReader(nested), FormatPerplexityEvents, asked); err != nil || asked.failure != "" {
		t.Fatalf("a question failed the turn: %q, %v", asked.failure, err)
	}
	for _, line := range []string{`{"type":"error","error":"out of credits","code":"credits"}`, `{"type":"turn.failed","error":{"code":"credits","message":"out of credits"}}`} {
		failed := &recordedSink{}
		if err := Parse(strings.NewReader(line), FormatPerplexityEvents, failed); err != nil || failed.failure != "out of credits" {
			t.Fatalf("%s: failure = %q, %v", line, failed.failure, err)
		}
	}
}

func TestParsePiEvents(t *testing.T) {
	output := strings.Join([]string{
		`{"type":"agent_start"}`,
		`{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}`,
		`{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}`,
		`{"type":"message_start","message":{"role":"assistant","content":[]}}`,
		`{"type":"message_update","message":{"role":"assistant"},"assistantMessageEvent":{"type":"thinking_delta","delta":"hmm"}}`,
		`{"type":"message_update","message":{"role":"assistant"},"assistantMessageEvent":{"type":"text_delta","delta":"Hi. "}}`,
		`{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hi. "}],"stopReason":"toolUse"}}`,
		`{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{"command":"ls"}}`,
		`{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","result":{"content":[{"type":"text","text":"a.go"}]},"isError":false}`,
		`{"type":"message_start","message":{"role":"assistant","content":[]}}`,
		`{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Done."}],"stopReason":"stop"}}`,
		`{"type":"agent_end","messages":[]}`,
	}, "\n")
	sink := &recordedSink{}
	if err := Parse(strings.NewReader(output), FormatPiEvents, sink); err != nil {
		t.Fatal(err)
	}
	want := []string{"thought:hmm", "text:Hi. ", "tool:c1:bash", "done:c1:ok:a.go", "text:Done."}
	if !reflect.DeepEqual(sink.events, want) {
		t.Fatalf("events = %#v, want %#v", sink.events, want)
	}

	failed := &recordedSink{}
	_ = Parse(strings.NewReader(`{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"no API key"}}`), FormatPiEvents, failed)
	if failed.failure != "no API key" {
		t.Fatalf("failure = %q", failed.failure)
	}
}

func TestParsePiDoesNotRepeatStreamedReasoning(t *testing.T) {
	output := strings.Join([]string{
		`{"type":"message_start","message":{"role":"assistant","content":[]}}`,
		`{"type":"message_update","message":{"role":"assistant"},"assistantMessageEvent":{"type":"thinking_delta","delta":"hmm"}}`,
		`{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Done."}],"stopReason":"stop"}}`,
	}, "\n")
	sink := &recordedSink{}
	if err := Parse(strings.NewReader(output), FormatPiEvents, sink); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sink.events, []string{"thought:hmm", "text:Done."}) {
		t.Fatalf("events = %#v", sink.events)
	}
}

func TestParseRefusesAnOversizedDocument(t *testing.T) {
	if err := Parse(io.LimitReader(zeros{}, maxDocument+10), FormatJSONDocument, &recordedSink{}); err == nil {
		t.Fatal("an oversized document must fail")
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = ' '
	}
	return len(p), nil
}

// Recorded from Continue with --format json and Kimi: the model's own JSON object, with none of the known fields.
func TestParseJSONDocumentShowsAnUnknownShape(t *testing.T) {
	sink := &recordedSink{}
	if err := Parse(strings.NewReader(`{"reply":"MANGO-7"}`), FormatJSONDocument, sink); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sink.events, []string{`text:{"reply":"MANGO-7"}`}) {
		t.Fatalf("events = %#v", sink.events)
	}
}
