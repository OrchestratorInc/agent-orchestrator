package mcpserver

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/quickreply"
)

type mcpReply struct {
	ID     json.RawMessage `json:"id"`
	Result struct {
		ProtocolVersion string                     `json:"protocolVersion"`
		Capabilities    map[string]json.RawMessage `json:"capabilities"`
		ServerInfo      struct{ Name string }      `json:"serverInfo"`
		Tools           []mcpListedTool            `json:"tools"`
		Content         []struct {
			Type, Text, MimeType, Data string
		} `json:"content"`
		Meta              map[string]any  `json:"_meta"`
		IsError           bool            `json:"isError"`
		StructuredContent json.RawMessage `json:"structuredContent"`
	} `json:"result"`
	Error *mcpError `json:"error"`
}

const mcpInitialize = `{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test"}}}`

// runMCP initializes a session the way a harness does, then sends each line
// and waits for its reply before sending the next. Notifications from the
// server (no id) are skipped.
func runMCP(t *testing.T, lines ...string) []mcpReply {
	t.Helper()
	return serveMCPLines(t, append([]string{mcpInitialize, `{"jsonrpc":"2.0","method":"notifications/initialized"}`}, lines...))[1:]
}

// serveMCPLines runs Serve over pipes and returns one reply per line that
// carries an id, in order.
func serveMCPLines(t *testing.T, lines []string) []mcpReply {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- Serve(context.Background(), inR, outW, NewDaemonClient(), "test")
		_ = outW.Close()
	}()
	scanner := bufio.NewScanner(outR)
	scanner.Buffer(make([]byte, 0, 1<<20), 16<<20)
	var replies []mcpReply
	for _, line := range lines {
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatalf("write %q: %v", line, err)
		}
		var probe map[string]json.RawMessage
		if json.Unmarshal([]byte(line), &probe) == nil && probe["id"] == nil && probe["method"] != nil {
			continue // a notification gets no reply
		}
		for {
			if !scanner.Scan() {
				t.Fatalf("no reply to %q: %v", line, scanner.Err())
			}
			var reply mcpReply
			if err := json.Unmarshal(scanner.Bytes(), &reply); err != nil {
				t.Fatalf("reply %q: %v", scanner.Text(), err)
			}
			if reply.ID == nil {
				continue // a server notification, such as tools/list_changed
			}
			replies = append(replies, reply)
			break
		}
	}
	_ = inW.Close()
	go func() { _, _ = io.Copy(io.Discard, outR) }()
	if err := <-done; err != nil {
		t.Fatalf("Serve: %v", err)
	}
	return replies
}

type mcpListedTool struct {
	Name        string
	Description string
	InputSchema struct {
		Properties map[string]map[string]any
		Required   []string
	}
	Annotations  map[string]any
	OutputSchema map[string]any
}

// withoutCatalog drops the catalog and canvas tools from a tools/list answer.
func withoutCatalog(tools []mcpListedTool) []mcpListedTool {
	return slices.DeleteFunc(slices.Clone(tools), func(tool mcpListedTool) bool { return isCatalogTool(tool.Name) || isCanvasTool(tool.Name) })
}

func mcpCall(tool string, args map[string]any) string {
	params, _ := json.Marshal(map[string]any{"name": tool, "arguments": args})
	return `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":` + string(params) + `}`
}

func TestMCPInitializeNegotiatesTheProtocolVersion(t *testing.T) {
	// An unknown version gets one the SDK supports; "" accepts any of them.
	for client, want := range map[string]string{
		"2025-11-25": "2025-11-25",
		"2025-06-18": "2025-06-18",
		"2025-03-26": "2025-03-26",
		"2024-11-05": "2024-11-05",
		"2099-01-01": "",
	} {
		replies := serveMCPLines(t, []string{
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"` + client + `","capabilities":{},"clientInfo":{"name":"codex"}}}`,
			`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
			`{"jsonrpc":"2.0","id":2,"method":"ping"}`,
		})
		// The notification gets no reply.
		if len(replies) != 2 || string(replies[0].ID) != "1" || string(replies[1].ID) != "2" || replies[1].Error != nil {
			t.Fatalf("client %s: replies = %+v", client, replies)
		}
		got := replies[0].Result
		if want == "" && slices.Contains(mcp.SupportedProtocolVersions(), got.ProtocolVersion) {
			want = got.ProtocolVersion
		}
		if got.ProtocolVersion != want || got.ServerInfo.Name != "ao" || got.Capabilities["tools"] == nil {
			t.Fatalf("client %s: initialize = %+v", client, got)
		}
		// Only tools: no logging, prompts, or resources.
		if len(got.Capabilities) != 1 {
			t.Fatalf("client %s: capabilities = %v, want only tools", client, got.Capabilities)
		}
	}
}

func TestMCPListsBothTools(t *testing.T) {
	t.Setenv("AO_BROWSER_CAPABILITY", "")
	t.Setenv("AO_SESSION_ID", "aa-47")
	all := runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0].Result.Tools
	tools := withoutCatalog(all)
	if len(all) != 5+len(catalog)+len(canvasTools) || len(tools) != 5 || tools[0].Name != "ask_user" || tools[1].Name != "html_preview" || tools[2].Name != "html_render" || tools[3].Name != "media_post" || tools[4].Name != "request_secret" {
		t.Fatalf("tools = %+v", all)
	}
	canvasNames := []string{}
	for _, tool := range all {
		if isCanvasTool(tool.Name) {
			canvasNames = append(canvasNames, tool.Name)
		}
	}
	if len(canvasNames) != len(canvasTools) {
		t.Fatalf("canvas tools = %v, want all %d", canvasNames, len(canvasTools))
	}
	for _, tool := range tools {
		// Harnesses such as Antigravity ACP drop MCP tools whose description exceeds 2,048 chars.
		if tool.Description == "" || len(tool.Description) > 2048 {
			t.Errorf("%s description is %d chars, want 1..2048", tool.Name, len(tool.Description))
		}
	}
	items, _ := tools[0].InputSchema.Properties["questions"]["items"].(map[string]any)
	fields, _ := items["properties"].(map[string]any)
	reviewPR, _ := fields["reviewPr"].(map[string]any)
	if ask := tools[0]; ask.Annotations["readOnlyHint"] != true || !slices.Equal(ask.InputSchema.Required, []string{"questions"}) ||
		reviewPR["type"] != "string" || strings.Contains(fmt.Sprint(askuser.InputSchema()), "reviewPr") {
		t.Errorf("ask_user = %+v", ask)
	}
	tools = tools[1:]
	for _, tool := range tools[:2] {
		// html_render can write an artifact file, so only html_preview is read-only.
		preview := tool.Name == "html_preview"
		want := map[string]any{"readOnlyHint": preview, "destructiveHint": false, "openWorldHint": true,
			"idempotentHint": preview}
		for key, value := range want {
			if tool.Annotations[key] != value {
				t.Errorf("%s %s = %v, want %v", tool.Name, key, tool.Annotations[key], value)
			}
		}
		if html := tool.InputSchema.Properties["html"]; html["maxLength"] != float64(512_000) || html["minLength"] != float64(1) {
			t.Errorf("%s html schema = %v", tool.Name, html)
		}
	}
	if got := tools[0].InputSchema.Required; !slices.Equal(got, []string{"html"}) || tools[0].InputSchema.Properties["width"] == nil {
		t.Errorf("html_preview schema: required %q, properties %v", got, tools[0].InputSchema.Properties)
	}
	if got := tools[1].InputSchema.Required; !slices.Equal(got, []string{"html", "title"}) || tools[1].InputSchema.Properties["height"] == nil ||
		tools[1].InputSchema.Properties["artifact"]["type"] != "boolean" {
		t.Errorf("html_render schema: required %q, properties %v", got, tools[1].InputSchema.Properties)
	}
	if got := tools[2].InputSchema.Required; !slices.Equal(got, []string{"path"}) || tools[2].InputSchema.Properties["caption"] == nil ||
		tools[2].InputSchema.Properties["artifact"]["type"] != "boolean" {
		t.Errorf("media_post schema: required %q, properties %v", got, tools[2].InputSchema.Properties)
	}
}

func TestMCPHTMLRenderPublishesThePageWithItsImages(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := renderServer(t, http.StatusCreated,
		`{"renderId":"r1","activityId":"a1","path":"/api/v1/sessions/aa-47/renders/r1"}`)
	writeRunFileFor(t, cfg, srv)
	shot := writeImage(t, t.TempDir(), "shot.png", pngSignature)

	reply := runMCP(t, mcpCall("html_render", map[string]any{"html": `<img src="` + shot + `">`, "title": "Turns"}))[0]
	if capture.method != http.MethodPost || capture.path != "/api/v1/sessions/aa-47/renders" {
		t.Fatalf("hit %s %s", capture.method, capture.path)
	}
	var req RenderRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if want := (RenderRequest{HTML: `<img src="data:image/png;base64,iVBORw0KGgo=">`, Title: "Turns", Height: 400}); req != want {
		t.Fatalf("request = %+v, want %+v", req, want)
	}
	if got := reply.Result; got.IsError || len(got.Content) != 1 || got.Content[0].Text != ShownText("r1") {
		t.Fatalf("result = %+v", got)
	}
}

// A harness may start the server with exactly the env AO hands it (session,
// run file, data dir) and no $HOME; a tool call must still reach the daemon.
func TestMCPToolCallNeedsNoHome(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	t.Setenv("AO_PORT", "")
	t.Setenv("HOME", "")
	srv, capture := renderServer(t, http.StatusCreated,
		`{"renderId":"r1","activityId":"a1","path":"/api/v1/sessions/aa-47/renders/r1"}`)
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("html_render", map[string]any{"html": "<p>hi</p>", "title": "Turns"}))[0]
	if reply.Result.IsError || capture.path != "/api/v1/sessions/aa-47/renders" {
		t.Fatalf("result = %+v, hit %s", reply.Result, capture.path)
	}
}

func TestMCPHTMLRenderWithArtifactNamesTheFileOrTheError(t *testing.T) {
	for _, tc := range []struct{ name, resp, want string }{
		{"kept", `{"renderId":"r1","artifactPath":"/ao/artifacts/aa-47/Turns.html"}`, ShownText("r1") + "\nsaved as artifact: /ao/artifacts/aa-47/Turns.html\nto list it as an artifact, run: ao artifact add '/ao/artifacts/aa-47/Turns.html'"},
		{"kept with shell characters", `{"renderId":"r1","artifactPath":"/ao/artifacts/aa-47/Ada's $1M.html"}`,
			ShownText("r1") + "\nsaved as artifact: /ao/artifacts/aa-47/Ada's $1M.html\nto list it as an artifact, run: ao artifact add '/ao/artifacts/aa-47/Ada'\\''s $1M.html'"},
		{"not kept", `{"renderId":"r1","artifactError":"save render artifact: disk full"}`,
			ShownText("r1") + "\nwarning: not saved as artifact: save render artifact: disk full"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "aa-47")
			cfg := setConfigEnv(t)
			srv, capture := renderServer(t, http.StatusCreated, tc.resp)
			writeRunFileFor(t, cfg, srv)

			got := runMCP(t, mcpCall("html_render", map[string]any{"html": "<p>x</p>", "title": "Turns", "artifact": true}))[0].Result
			var req RenderRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil || !req.Artifact {
				t.Fatalf("request = %s, want artifact", capture.body)
			}
			if got.IsError || len(got.Content) != 1 || got.Content[0].Text != tc.want {
				t.Fatalf("result = %+v, want %q", got, tc.want)
			}
		})
	}
}

func TestMCPHTMLPreviewReturnsTheScreenshotAndReport(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := renderServer(t, http.StatusOK,
		`{"screenshot":{"mimeType":"image/png","data":"iVBORw0KGgo=","width":390,"height":412},"contentHeight":412,`+
			`"consoleMessages":[{"level":"error","text":"d3 is not defined"}]}`)
	writeRunFileFor(t, cfg, srv)
	gone := filepath.Join(t.TempDir(), "gone.png")

	got := runMCP(t, mcpCall("html_preview", map[string]any{"html": `<img src="` + gone + `">`, "width": 390}))[0].Result
	if capture.path != "/api/v1/sessions/aa-47/renders/check" || !strings.Contains(capture.body, `"width":390`) {
		t.Fatalf("hit %s with %s", capture.path, capture.body)
	}
	if got.IsError || len(got.Content) != 2 || got.Content[0].Type != "image" || got.Content[0].MimeType != "image/png" ||
		got.Content[0].Data != "iVBORw0KGgo=" {
		t.Fatalf("result = %+v", got)
	}
	// JSON-encoded, so a Windows path's backslashes are escaped as in the report.
	goneJSON, _ := json.Marshal(gone)
	want := `{"width":390,"contentHeight":412,"consoleMessages":[{"level":"error","text":"d3 is not defined"}],"missingImages":[` + string(goneJSON) + `]}`
	if got.Content[1].Type != "text" || got.Content[1].Text != want {
		t.Fatalf("report = %s, want %s", got.Content[1].Text, want)
	}
}

// A check that ran without network says so, so the agent knows why remote
// resources did not load.
func TestMCPHTMLPreviewSaysWhenTheCheckRanWithoutNetwork(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, _ := renderServer(t, http.StatusOK,
		`{"screenshot":{"mimeType":"image/png","data":"iVBORw0KGgo=","width":720,"height":120},"contentHeight":120,"consoleMessages":[],"network":"none"}`)
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("html_preview", map[string]any{"html": "<p>x</p>"}))[0]
	if len(reply.Result.Content) != 2 || !strings.Contains(reply.Result.Content[1].Text, CheckOfflineNote) {
		t.Fatalf("result = %+v, want the offline note", reply.Result)
	}
}

func TestMCPToolFailuresAreToolResults(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	cfg := setConfigEnv(t)
	srv, capture := renderServer(t, http.StatusBadRequest,
		`{"message":"invalid render: a title is required","code":"RENDER_INVALID","requestId":"q1"}`)
	writeRunFileFor(t, cfg, srv)
	gone := filepath.Join(t.TempDir(), "gone.png")

	cases := []struct {
		name string
		call string
		want string
	}{
		{"daemon 4xx", mcpCall("html_render", map[string]any{"html": "<p>x</p>"}),
			"invalid render: a title is required (RENDER_INVALID)"},
		{"missing image", mcpCall("html_render", map[string]any{"html": `<img src="` + gone + `">`, "title": "x"}),
			"Cannot inline these local images: " + gone + ". Check their paths, permissions, and image formats."},
		{"html over the cap", mcpCall("html_preview", map[string]any{"html": strings.Repeat("a", maxMCPHTMLChars+1)}),
			"html is too long; the limit is 512000 characters and 1048576 bytes"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			capture.called = false
			reply := runMCP(t, tc.call)[0]
			if reply.Error != nil || !reply.Result.IsError || len(reply.Result.Content) != 1 || reply.Result.Content[0].Text != tc.want {
				t.Fatalf("reply = %+v, want tool error %q", reply, tc.want)
			}
			if tc.name != "daemon 4xx" && capture.called {
				t.Fatal("called the daemon")
			}
		})
	}
}

func TestMCPSendsALongQuestionBackOnceThenShowsIt(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-long-question")
	cfg := setConfigEnv(t)
	var asked, down atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/conversation/questions") {
			asked.Store(true)
			if down.Load() {
				http.Error(w, "down", http.StatusServiceUnavailable)
				return
			}
		}
		_, _ = w.Write([]byte(`{"status":"pending","requestId":"q1"}`))
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	ask := mcpCall("ask_user", map[string]any{"questions": []any{map[string]any{"question": strings.Repeat("why ", 100) + "?"}}})
	for call, step := range []struct{ down, sent, shown bool }{
		{},
		{sent: true, shown: true},
		{},
		{down: true, sent: true},
		{sent: true, shown: true},
		{},
	} {
		asked.Store(false)
		down.Store(step.down)
		reply := runMCP(t, ask)[0]
		if reply.Error != nil || reply.Result.IsError == step.shown || asked.Load() != step.sent {
			t.Fatalf("call %d: sent = %v, reply = %+v, want %+v", call+1, asked.Load(), reply, step)
		}
	}
}

func TestMCPProtocolErrors(t *testing.T) {
	replies := runMCP(t,
		`{"jsonrpc":"2.0","id":1,"method":"rm/rf"}`,
		mcpCall("rm_rf", nil))
	for i, want := range []struct {
		id   string
		code int
	}{{"1", -32601}, {"7", -32602}} {
		if got := replies[i]; string(got.ID) != want.id || got.Error == nil || got.Error.Code != want.code {
			t.Errorf("reply %d = id %s error %+v, want id %s code %d", i, got.ID, got.Error, want.id, want.code)
		}
	}
}

// A frame that is not a JSON-RPC message ends the session with an error, as
// the MCP SDK does for every stdio server; the harness restarts it.
func TestMCPMalformedFrameEndsTheSession(t *testing.T) {
	for _, frame := range []string{`{"jsonrpc":"2.0","id":2,"method":`, `[1]`, `{"jsonrpc":"2.0","id":3,"method":5}`} {
		in := strings.NewReader(mcpInitialize + "\n" + frame + "\n")
		if err := Serve(context.Background(), in, io.Discard, NewDaemonClient(), "test"); err == nil {
			t.Errorf("Serve(%s) = nil, want an error", frame)
		}
	}
}

func TestMCPBrowserNeedsSessionCapability(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "ao-1")
	t.Setenv("AO_COMPUTER_USE", "")
	for _, capability := range []string{"", "test-capability"} {
		t.Setenv("AO_BROWSER_CAPABILITY", capability)
		tools := runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0].Result.Tools
		if slices.ContainsFunc(tools, func(tool mcpListedTool) bool { return tool.Name == "browser" }) != (capability != "") {
			t.Fatalf("browser visibility with capability = %t", capability != "")
		}
	}
	for _, action := range []string{"--help", "chrome", "target", "batch"} {
		reply := runMCP(t, mcpCall("browser", map[string]any{"action": action}))[0]
		if !reply.Result.IsError {
			t.Fatalf("accepted non-page action %q", action)
		}
	}
}

func TestMCPOffersQuickRepliesOnlyToAnOrchestratorsOwnChat(t *testing.T) {
	const path = "/api/v1/sessions/ao-1/conversation/quick-replies"
	daemon := startFakeDaemon(t, map[string]func() (int, string){"POST " + path: fixed(http.StatusNoContent, "")})
	list := func() []string {
		var names []string
		for _, tool := range withoutCatalog(runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0].Result.Tools) {
			if len(tool.Description) > 2048 {
				t.Errorf("%s description is %d chars, want at most 2048", tool.Name, len(tool.Description))
			}
			names = append(names, tool.Name)
		}
		return names
	}
	t.Setenv(config.EnvQuickReplies, "")
	if names := list(); slices.Contains(names, quickreply.ToolName) {
		t.Fatalf("tools without quick replies = %v", names)
	}
	t.Setenv(config.EnvQuickReplies, "1")
	if names := list(); !slices.Contains(names, quickreply.ToolName) || !slices.Contains(names, askuser.ToolName) {
		t.Fatalf("tools with quick replies = %v, want suggest_replies beside ask_user", names)
	}

	call := func(replies string) mcpReply {
		return runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"suggest_replies","arguments":{"replies":`+replies+`}}}`)[0]
	}
	if got := call(`[{"label":"Only one"}]`); !got.Result.IsError || len(daemon.seen()) != 0 {
		t.Fatalf("one reply = %+v, daemon saw %+v; want it refused before the daemon", got.Result, daemon.seen())
	}
	if got := call(`[{"label":"Not now"},{"label":"Merge it","text":"Yes, merge it.","recommended":true}]`); got.Result.IsError || got.Result.Content[0].Text != quickreply.ResultText {
		t.Fatalf("call = %+v", got.Result)
	}
	const want = `{"replies":[{"label":"Merge it","text":"Yes, merge it.","recommended":true},{"label":"Not now","text":"Not now"}]}`
	if body := strings.TrimSpace(daemon.last(t, http.MethodPost, path).body); body != want {
		t.Fatalf("daemon got %s, want %s", body, want)
	}
}
