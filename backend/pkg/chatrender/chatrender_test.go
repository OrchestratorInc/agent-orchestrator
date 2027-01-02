package chatrender

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/askuser"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/quickreply"
)

// The control plane's tool server offers html_render alone, with the
// daemon's arguments, and publishes the page, images inlined, for the session
// AO_SESSION_ID names.
func TestServeMCPOffersHTMLRenderAndPublishesThroughThePublisher(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "session/1")
	image := filepath.Join(t.TempDir(), "plot.png")
	if err := os.WriteFile(image, []byte("\x89PNG\r\n\x1a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var gotSession string
	var got Request
	publish := func(_ context.Context, sessionID string, req Request) (Response, error) {
		gotSession, got = sessionID, req
		return Response{RenderID: "r1", Path: "/p"}, nil
	}
	call, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "html_render", "arguments": map[string]any{
			"html": `<img src="` + image + `">`, "title": "Plot",
		}},
	})
	replies := serveLines(t, publish,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		string(call),
	)
	var list struct {
		Result struct {
			Tools []struct {
				Name, Description string
				InputSchema       struct {
					Properties map[string]struct{ Description string } `json:"properties"`
				} `json:"inputSchema"`
			}
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(replies[1]), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Result.Tools) != 1 || list.Result.Tools[0].Name != "html_render" {
		t.Fatalf("tools = %+v, want html_render alone", list.Result.Tools)
	}
	// No tool it names is missing, and no desktop app measures the page.
	tool := list.Result.Tools[0]
	if strings.Contains(tool.Description, "html_preview") || strings.Contains(tool.InputSchema.Properties["height"].Description, "desktop") ||
		!strings.Contains(tool.Description, "Call this before replying") {
		t.Fatalf("tool = %+v", tool)
	}
	var result struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct{ Text string }
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(replies[2]), &result); err != nil {
		t.Fatal(err)
	}
	if result.Result.IsError || len(result.Result.Content) != 1 || result.Result.Content[0].Text != ShownText("r1") {
		t.Fatalf("call result = %+v", result.Result)
	}
	if gotSession != "session/1" || got.Title != "Plot" || got.Height != DefaultHeight ||
		!strings.Contains(got.HTML, `src="data:image/png;base64,`) {
		t.Fatalf("published %q %+v", gotSession, got)
	}
}

func serveLines(t *testing.T, publish Publisher, lines ...string) []string {
	t.Helper()
	return exchangeLines(t, func(in io.Reader, out io.Writer) error {
		return ServeMCP(context.Background(), in, out, publish, "test")
	}, lines...)
}

func exchangeLines(t *testing.T, serve func(io.Reader, io.Writer) error, lines ...string) []string {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	go func() {
		_ = serve(inR, outW)
		_ = outW.Close()
	}()
	scanner := bufio.NewScanner(outR)
	scanner.Buffer(make([]byte, 0, 1<<20), 16<<20)
	var replies []string
	for _, line := range lines {
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(line, `"id"`) {
			continue
		}
		for scanner.Scan() {
			if strings.Contains(scanner.Text(), `"id"`) {
				replies = append(replies, scanner.Text())
				break
			}
		}
	}
	_ = inW.Close()
	return replies
}

// artifact is the hosted tool's too: the publisher (ao-cloud-agent, in the
// sandbox) keeps the page in its artifact directory and never sends the flag
// to the control plane, and the agent is told to ao artifact add the file.
func TestServeMCPHandsArtifactToThePublisher(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "session/1")
	var got Request
	publish := func(_ context.Context, _ string, req Request) (Response, error) {
		got = req
		return Response{RenderID: "r1", Path: "/p", ArtifactPath: "/artifacts/Plot.html"}, nil
	}
	call, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "html_render", "arguments": map[string]any{
			"html": `<p>hi</p>`, "title": "Plot", "artifact": true,
		}},
	})
	replies := serveLines(t, publish,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		string(call),
	)
	var list struct {
		Result struct {
			Tools []struct {
				InputSchema struct {
					Properties map[string]struct{ Type string } `json:"properties"`
				} `json:"inputSchema"`
			}
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(replies[1]), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Result.Tools) != 1 || list.Result.Tools[0].InputSchema.Properties["artifact"].Type != "boolean" {
		t.Fatalf("tools = %+v, want html_render with a boolean artifact", list.Result.Tools)
	}
	var result struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct{ Text string }
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(replies[2]), &result); err != nil {
		t.Fatal(err)
	}
	if !got.Artifact {
		t.Fatalf("published %+v, want artifact", got)
	}
	line := ArtifactLine(Response{ArtifactPath: "/artifacts/Plot.html"})
	if result.Result.IsError || len(result.Result.Content) == 0 || line == "" ||
		!strings.Contains(result.Result.Content[len(result.Result.Content)-1].Text, line) {
		t.Fatalf("call result = %+v, want %q", result.Result, line)
	}
}

func TestServeToolsHandsQuickRepliesToTheSuggester(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "session/1")
	var gotSession string
	var got quickreply.Request
	tools := Tools{
		Ask: func(context.Context, string, askuser.Request) (askuser.Response, error) {
			return askuser.Response{}, nil
		},
		Suggest: func(_ context.Context, sessionID string, req quickreply.Request) error {
			gotSession, got = sessionID, req
			return nil
		},
	}
	replies := exchangeLines(t, func(in io.Reader, out io.Writer) error {
		return ServeTools(context.Background(), in, out, tools, "test")
	},
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"suggest_replies","arguments":{"replies":[{"label":"Yes"},{"label":"No"}]}}}`,
	)
	if !strings.Contains(replies[1], `"name":"suggest_replies"`) || !strings.Contains(replies[1], `"name":"ask_user"`) {
		t.Fatalf("tools = %s", replies[1])
	}
	want := []quickreply.Reply{{Label: "Yes", Text: "Yes"}, {Label: "No", Text: "No"}}
	if gotSession != "session/1" || !reflect.DeepEqual(got.Replies, want) || strings.Contains(replies[2], `"isError":true`) {
		t.Fatalf("suggested %q %+v, answered %s", gotSession, got, replies[2])
	}
}
