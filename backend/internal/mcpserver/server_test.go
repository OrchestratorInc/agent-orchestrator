package mcpserver

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type mcpReply struct {
	ID     json.RawMessage `json:"id"`
	Result struct {
		ProtocolVersion string                     `json:"protocolVersion"`
		Capabilities    map[string]json.RawMessage `json:"capabilities"`
		ServerInfo      struct{ Name string }      `json:"serverInfo"`
		Tools           []struct {
			Name        string
			InputSchema struct {
				Properties map[string]map[string]any
				Required   []string
			}
			Annotations map[string]any
		} `json:"tools"`
		Content []struct {
			Type, Text, MimeType, Data string
		} `json:"content"`
		IsError bool `json:"isError"`
	} `json:"result"`
	Error *mcpError `json:"error"`
}

// runMCP feeds lines to the server and returns its replies.
func runMCP(t *testing.T, lines ...string) []mcpReply {
	t.Helper()
	var stdout bytes.Buffer
	in := strings.NewReader(strings.Join(lines, "\n") + "\n")
	if err := Serve(context.Background(), in, &stdout, NewDaemonClient(), "test"); err != nil {
		t.Fatalf("Serve: %v", err)
	}
	var replies []mcpReply
	for _, line := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
		var reply mcpReply
		if err := json.Unmarshal([]byte(line), &reply); err != nil {
			t.Fatalf("reply %q: %v", line, err)
		}
		replies = append(replies, reply)
	}
	return replies
}

func mcpCall(tool string, args map[string]any) string {
	params, _ := json.Marshal(map[string]any{"name": tool, "arguments": args})
	return `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":` + string(params) + `}`
}

func TestMCPInitializeNegotiatesTheProtocolVersion(t *testing.T) {
	for client, want := range map[string]string{
		"2025-06-18": "2025-06-18",
		"2025-03-26": "2025-03-26",
		"2024-11-05": "2024-11-05",
		"2099-01-01": "2025-06-18",
	} {
		replies := runMCP(t,
			`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"`+client+`","capabilities":{},"clientInfo":{"name":"codex"}}}`,
			`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
			`{"jsonrpc":"2.0","id":2,"method":"ping"}`)
		// The notification gets no reply.
		if len(replies) != 2 || string(replies[0].ID) != "1" || string(replies[1].ID) != "2" || replies[1].Error != nil {
			t.Fatalf("client %s: replies = %+v", client, replies)
		}
		got := replies[0].Result
		if got.ProtocolVersion != want || got.ServerInfo.Name != "ao" || got.Capabilities["tools"] == nil {
			t.Fatalf("client %s: initialize = %+v", client, got)
		}
	}
}

func TestMCPListsBothTools(t *testing.T) {
	t.Setenv("AO_BROWSER_CAPABILITY", "")
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	tools := runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0].Result.Tools
	if len(tools) != 2+len(catalog) || tools[0].Name != "html_preview" || tools[1].Name != "html_render" {
		t.Fatalf("tools = %+v", tools)
	}
	tools = tools[:2]
	for _, tool := range tools {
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
			"invalid render: a title is required (RENDER_INVALID) [request q1]"},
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

func TestMCPProtocolErrors(t *testing.T) {
	replies := runMCP(t,
		`{"jsonrpc":"2.0","id":1,"method":"resources/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":`,
		mcpCall("rm_rf", nil),
		`[1]`,
		`{"jsonrpc":"2.0","id":3,"method":5}`)
	if len(replies) != 5 {
		t.Fatalf("replies = %+v", replies)
	}
	for i, want := range []struct {
		id   string
		code int
	}{{"1", -32601}, {"null", -32700}, {"7", -32602}, {"null", -32600}, {"3", -32600}} {
		if got := replies[i]; string(got.ID) != want.id || got.Error == nil || got.Error.Code != want.code {
			t.Errorf("reply %d = id %s error %+v, want id %s code %d", i, got.ID, got.Error, want.id, want.code)
		}
	}
}

func TestMCPNotificationsCancelledAbortsInFlightBrowserRunAndSuppressesReply(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-cancel-test")
	t.Setenv("AO_AGENT_BROWSER_URL", "")

	call1Started := make(chan struct{})
	call1Canceled := make(chan struct{})
	call2Started := make(chan struct{})
	call2Canceled := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/browser/commands" {
			http.NotFound(w, r)
			return
		}
		var req browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		code, _ := req.Args["code"].(string)
		switch code {
		case "block-numeric":
			close(call1Started)
			<-r.Context().Done()
			close(call1Canceled)
			return
		case "block-string":
			close(call2Started)
			<-r.Context().Done()
			close(call2Canceled)
			return
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"requestId":"r-ok","sessionId":"aa-47","action":"run","result":{"ok":true,"output":"recovered-ok","durationMs":3}}`)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	serveCtx, serveCancel := context.WithCancel(context.Background())
	defer serveCancel()

	serveDone := make(chan error, 1)
	go func() {
		err := Serve(serveCtx, inR, outW, NewDaemonClient(), "test")
		_ = outW.Close()
		serveDone <- err
	}()

	repliesCh := make(chan mcpReply, 16)
	go func() {
		scanner := bufio.NewScanner(outR)
		for scanner.Scan() {
			var r mcpReply
			if err := json.Unmarshal(scanner.Bytes(), &r); err == nil {
				repliesCh <- r
			}
		}
		close(repliesCh)
	}()

	writeLine := func(line string) {
		t.Helper()
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatalf("write stdin: %v", err)
		}
	}
	readReply := func() mcpReply {
		t.Helper()
		select {
		case r, ok := <-repliesCh:
			if !ok {
				t.Fatal("stdout closed unexpectedly")
			}
			return r
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for MCP reply")
			return mcpReply{}
		}
	}

	// Start a blocking browser_run call (numeric id 11).
	writeLine(`{"jsonrpc":"2.0","id": 11 ,"method":"tools/call","params":{"name":"browser_run","arguments":{"code":"block-numeric"}}}`)
	select {
	case <-call1Started:
	case <-time.After(5 * time.Second):
		t.Fatal("call 1 did not reach daemon")
	}

	// Synchronous ping must answer immediately while call 1 is still blocked.
	writeLine(`{"jsonrpc":"2.0","id":12,"method":"ping"}`)
	if got := readReply(); string(got.ID) != "12" || got.Error != nil {
		t.Fatalf("ping reply while tools/call in flight = %+v", got)
	}

	// Cancel id 11 via notifications/cancelled: HTTP POST context aborts immediately.
	writeLine(`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":11,"reason":"user stop"}}`)
	select {
	case <-call1Canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("notifications/cancelled did not abort in-flight HTTP request for id 11")
	}

	// Start a second blocking call with a string ID, then cancel it with the same string ID.
	writeLine(`{"jsonrpc":"2.0","id":"req-str","method":"tools/call","params":{"name":"browser_run","arguments":{"code":"block-string"}}}`)
	select {
	case <-call2Started:
	case <-time.After(5 * time.Second):
		t.Fatal("call 2 did not reach daemon")
	}
	writeLine(`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"req-str"}}`)
	select {
	case <-call2Canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("notifications/cancelled did not abort in-flight HTTP request for string id")
	}

	// Next browser_run succeeds immediately, and neither canceled request emitted a reply.
	writeLine(`{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"browser_run","arguments":{"code":"console.log('ok')"}}}`)
	got := readReply()
	if string(got.ID) != "13" || got.Error != nil || got.Result.IsError || !strings.Contains(got.Result.Content[0].Text, "recovered-ok") {
		t.Fatalf("recovery reply = %+v, want id 13 with recovered-ok (no canceled reply)", got)
	}

	_ = inW.Close()
	select {
	case err := <-serveDone:
		if err != nil {
			t.Fatalf("Serve returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not exit cleanly on EOF")
	}
	for extra := range repliesCh {
		t.Fatalf("unexpected extra reply after cancelled calls: %+v", extra)
	}
}

func TestMCPShutdownCancelsActiveCallsAndWaitsCleanly(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-shutdown-test")
	t.Setenv("AO_AGENT_BROWSER_URL", "")

	started := make(chan struct{})
	canceled := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		close(started)
		<-r.Context().Done()
		close(canceled)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	inR, inW := io.Pipe()
	var stdout bytes.Buffer
	serveCtx, serveCancel := context.WithCancel(context.Background())

	serveDone := make(chan error, 1)
	go func() {
		serveDone <- Serve(serveCtx, inR, &stdout, NewDaemonClient(), "test")
	}()

	if _, err := io.WriteString(inW, `{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"browser_run","arguments":{"code":"await sleep(60000)"}}}`+"\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("call did not reach daemon")
	}

	// Cancel server context (shutdown) and close stdin.
	serveCancel()
	_ = inW.Close()

	select {
	case <-canceled:
	case <-time.After(5 * time.Second):
		t.Fatal("shutdown did not cancel active tools/call HTTP context")
	}
	select {
	case err := <-serveDone:
		if err != nil {
			t.Fatalf("Serve returned error on shutdown: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not finish after shutdown")
	}
	if strings.TrimSpace(stdout.String()) != "" {
		t.Fatalf("expected no reply written after shutdown cancel, got %q", stdout.String())
	}
}
