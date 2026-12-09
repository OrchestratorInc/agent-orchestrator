package bridgeacp

import (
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
func (r *recordedSink) ToolFinished(id, output string, failed bool) {
	status := "ok"
	if failed {
		status = "failed"
	}
	r.events = append(r.events, "done:"+id+":"+status+":"+output)
}
func (r *recordedSink) NativeSession(id string) { r.nativeID = id }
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
