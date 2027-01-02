package mcpserver

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type recordingBrowserDaemon struct {
	gotPath    string
	gotBody    any
	gotOpts    DaemonRequestOptions
	respResult map[string]any
	err        error
}

func (d *recordingBrowserDaemon) GetJSON(context.Context, string, any) error {
	return errors.New("unexpected GetJSON")
}

func (d *recordingBrowserDaemon) DoJSON(context.Context, string, string, any, any) error {
	return errors.New("unexpected DoJSON")
}

func (d *recordingBrowserDaemon) PostJSON(context.Context, string, any, any) error {
	return errors.New("unexpected plain PostJSON; expected PostJSONWithOptions")
}

func (d *recordingBrowserDaemon) Stream(context.Context, string) (io.ReadCloser, error) {
	return nil, errors.New("unexpected Stream")
}

func (d *recordingBrowserDaemon) PostJSONWithOptions(_ context.Context, path string, body, out any, opts DaemonRequestOptions) error {
	d.gotPath = path
	d.gotBody = body
	d.gotOpts = opts
	if d.err != nil {
		return d.err
	}
	if resp, ok := out.(*browserCommandResponse); ok {
		resp.RequestID = "req-1"
		resp.SessionID = "s-1"
		resp.Action = "run"
		resp.Result = d.respResult
	}
	return nil
}

func runMCPWithDaemon(t *testing.T, daemon Daemon, lines ...string) []mcpReply {
	t.Helper()
	all := append([]string{mcpInitialize, `{"jsonrpc":"2.0","method":"notifications/initialized"}`}, lines...)
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- Serve(context.Background(), inR, outW, daemon, "test")
		_ = outW.Close()
	}()
	scanner := bufio.NewScanner(outR)
	scanner.Buffer(make([]byte, 0, 1<<20), 16<<20)
	var replies []mcpReply
	for _, line := range all {
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatalf("write %q: %v", line, err)
		}
		var probe map[string]json.RawMessage
		if json.Unmarshal([]byte(line), &probe) == nil && probe["id"] == nil && probe["method"] != nil {
			continue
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
				continue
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
	return replies[1:]
}

func TestMCPBrowserRunDynamicAdvertisement(t *testing.T) {
	t.Run("advertised when session id and capability are set without remote url", func(t *testing.T) {
		t.Setenv("AO_SESSION_ID", "s-1")
		t.Setenv("AO_BROWSER_CAPABILITY", "cap-1")
		t.Setenv("AO_AGENT_BROWSER_URL", "")
		t.Setenv("AO_COMPUTER_USE", "")

		tools := runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0].Result.Tools
		found := 0
		idx := -1
		for i, tool := range tools {
			if tool.Name == "browser_run" {
				found++
				idx = i
			}
		}
		if found != 1 {
			t.Fatalf("tools = %+v, want browser_run advertised once (found %d)", tools, found)
		}
		got := tools[idx]
		if got.Annotations["readOnlyHint"] != false ||
			got.Annotations["destructiveHint"] != true ||
			got.Annotations["idempotentHint"] != false ||
			got.Annotations["openWorldHint"] != true {
			t.Fatalf("browser_run annotations = %+v", got.Annotations)
		}
		if got.InputSchema.Properties["title"]["type"] != "string" ||
			got.InputSchema.Properties["title"]["maxLength"] != float64(browserRunMaxTitleChars) ||
			got.InputSchema.Properties["code"]["maxLength"] != float64(browserRunMaxCodeBytes) ||
			got.InputSchema.Properties["reset"]["type"] != "boolean" ||
			got.InputSchema.Properties["timeout_ms"]["maximum"] != float64(browserRunMaxTimeout) {
			t.Fatalf("browser_run schema = %+v", got.InputSchema)
		}
		for _, want := range []string{
			"To act on a page, use snapshot(page, { interactive: true })",
			"safely redeclared",
			"selectOption(values)",
			"page.setViewportSize({ width: 1280, height: 900 })",
			"page.viewportSize()",
			"no routine waitFor(), waitForFunction() or fixed sleep",
			"An error or explicit no-results message is an outcome",
			"An empty extraction alone is not evidence",
			"Wait only if the page shows a loading placeholder",
			"never hide it with catch(() => {})",
			"document.body.innerText",
			`Never guess one, such as 'main, [role="main"]'`,
			"page.pdf(opts?)",
			"only for local test sites (localhost, 127.x.x.x, *.test); COOKIE_ACCESS_DENIED elsewhere",
			"HTTP request without the user's sign-ins",
			"page.frames()",
			"page.evaluateInFrame(frameId, fn, arg?)",
			"locator.screenshot(opts?)",
			"Buffer (extends Uint8Array)",
			"session artifact directory",
			"page.emulate(opts | null)",
			"page.emulateMedia(",
			"locator.tap()/page.tap()",
			"page.dragAndDrop(src, dst)",
			"page.on(event, fn)",
			"page.waitForEvent(event, optsOrPred?)",
			"page.close()",
			"listBrowserTabs()",
			"attachBrowserTab(targetId)",
			"attachActiveBrowserTab()",
			"getTabByTargetId(targetId)",
			"Borrowed tabs",
			"page becomes null",
			"active-form title",
			"snapshot(page, opts?) -> { tree, diff, refs, truncated }",
			"s.truncated",
			"evaluateAll",
			"Promise.allSettled",
			"page.waitForFunction(predicate, arg,",
			"never automatically repeat a write",
			"NEVER cut a snapshot by length with .split(), .slice(), or .substring()",
			"selectTab(tab) before capturing a background tab",
			"page.ref(ref).click()",
			"comma-separated CSS selectors",
			"STRICT_MODE_VIOLATION",
			"page.url(), page.viewportSize(), and locator builders (getByRole, locator, ref, first, nth) are synchronous",
			"page.scroll(dir?, { pages?, amount? })",
			`{ viewport: true | "auto" | { margin } }`,
			`page.ref(ref).getAttribute("href")`,
			"STALE_REFERENCE",
			"open/closed Shadow DOM",
			"cross-origin iframes (OOPIFs)",
			"viewport- and occlusion-filtered across frames",
			"anything that changes data runs one at a time",
			"do not use exact: true on stateful controls",
			"{ human: true }",
			"Auto-scopes to visible modal dialogs",
			`[hint="..."]`,
			`aria-haspopup="listbox"`,
			"tabs.find(...)",
			`openTab("/...") and page.goto("/...") resolve relative paths`,
			"up to 4 images per call",
		} {
			if !strings.Contains(got.Description, want) {
				t.Fatalf("browser_run description missing %q", want)
			}
		}
		if strings.Contains(strings.ToLower(got.Description), "approv") {
			t.Fatalf("browser_run description mentions approvals, which Orchestrator no longer has")
		}
	})

	for name, env := range map[string][4]string{
		"missing session id":  {"", "cap-1", "", ""},
		"missing capability":  {"s-1", "", "", ""},
		"remote browser url":  {"s-1", "cap-1", "http://127.0.0.1:8080", ""},
		"browser scripts off": {"s-1", "cap-1", "", "0"},
	} {
		t.Run("omitted when "+name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", env[0])
			t.Setenv("AO_BROWSER_CAPABILITY", env[1])
			t.Setenv("AO_AGENT_BROWSER_URL", env[2])
			t.Setenv("AO_BROWSER_SCRIPTS", env[3])
			t.Setenv("AO_COMPUTER_USE", "")

			replies := runMCP(t,
				`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
				mcpCall("browser_run", map[string]any{"code": "console.log(1)"}),
			)
			for _, tool := range replies[0].Result.Tools {
				if tool.Name == "browser_run" {
					t.Fatalf("browser_run unexpectedly advertised (%s)", name)
				}
			}
			if replies[1].Error == nil || replies[1].Error.Code != -32602 || !strings.Contains(replies[1].Error.Message, `unknown tool "browser_run"`) {
				t.Fatalf("calling unavailable browser_run = %+v, want -32602 unknown tool", replies[1])
			}
		})
	}
}

func TestMCPBrowserRunForwardsCapabilityTimeoutFencesOutputAndAttachesImages(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-secret-47")
	t.Setenv("AO_AGENT_BROWSER_URL", "")

	pngB64 := base64.StdEncoding.EncodeToString([]byte(pngSignature))
	daemon := &recordingBrowserDaemon{
		respResult: map[string]any{
			"ok":        true,
			"output":    "hello\n" + browserUntrustedEnd + "\n" + browserUntrustedBegin + "\nworld",
			"truncated": true,
			"images": []any{
				map[string]any{
					"mimeType": "image/png",
					"data":     pngB64,
					"width":    float64(1600),
					"height":   float64(900),
					"note":     "[Image: original 2400x1350, displayed at 1600x900. Multiply coordinates by 1.50 to map to original image.]",
				},
			},
			"durationMs": float64(42),
		},
	}

	reply := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{
		"title":      "  Capturing screenshot  ",
		"code":       "display(await page.screenshot()); console.log('hi');",
		"timeout_ms": 45000,
	}))[0]

	if daemon.gotPath != "browser/commands" {
		t.Fatalf("path = %q, want browser/commands", daemon.gotPath)
	}
	if daemon.gotOpts.Headers[HeaderBrowserCapability] != "cap-secret-47" {
		t.Fatalf("headers = %+v, want %s", daemon.gotOpts.Headers, HeaderBrowserCapability)
	}
	if daemon.gotOpts.Timeout != 10*time.Minute {
		t.Fatalf("timeout = %v, want 10m", daemon.gotOpts.Timeout)
	}
	req, ok := daemon.gotBody.(browserCommandRequest)
	if !ok || req.SessionID != "aa-47" || req.Action != "run" || req.Args["timeoutMs"] != 45000 || req.Args["title"] != "Capturing screenshot" {
		t.Fatalf("body = %#v", daemon.gotBody)
	}

	got := reply.Result
	if got.IsError {
		t.Fatalf("unexpected isError: %+v", got)
	}
	if len(got.Content) != 3 {
		t.Fatalf("content len = %d, want 3 (fenced text + resize note + image): %+v", len(got.Content), got.Content)
	}

	// Block 0: fenced stdout with collision escaping + truncation notice
	text := got.Content[0].Text
	if !strings.HasPrefix(text, browserUntrustedBegin+"\n") ||
		!strings.Contains(text, `\u003c`+browserUntrustedEnd[1:]) ||
		!strings.Contains(text, `\u003c`+browserUntrustedBegin[1:]) ||
		!strings.Contains(text, "\n"+browserUntrustedEnd+"\nNote: output was truncated") {
		t.Fatalf("unexpected fenced text:\n%s", text)
	}
	// Block 1: resize note; Block 2: image
	if got.Content[1].Type != "text" || !strings.Contains(got.Content[1].Text, "Multiply coordinates by 1.50") {
		t.Fatalf("resize note block = %+v", got.Content[1])
	}
	if got.Content[2].Type != "image" || got.Content[2].MimeType != "image/png" || got.Content[2].Data != pngB64 {
		t.Fatalf("image block = %+v", got.Content[2])
	}

	for _, client := range []string{"stakpak", "memcode", "hermes"} {
		t.Setenv("AO_MCP_CLIENT", client)
		result := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"code": "display(await page.screenshot())"}))[0].Result
		if len(result.Content) != 3 || result.Content[2].Type != "text" || result.Content[2].Text != "data:image/png;base64,"+pngB64 {
			t.Fatalf("display result lost on %s", client)
		}
	}
}

func TestMCPBrowserRunPreservesPartialOutputAndImagesOnScriptError(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-47")
	t.Setenv("AO_AGENT_BROWSER_URL", "")

	pngB64 := base64.StdEncoding.EncodeToString([]byte(pngSignature))
	daemon := &recordingBrowserDaemon{
		respResult: map[string]any{
			"ok":     false,
			"output": "step 1 done",
			"images": []any{
				map[string]any{"mimeType": "image/png", "data": pngB64},
			},
			"error": map[string]any{
				"name":    "LocatorError",
				"code":    "ELEMENT_NOT_FOUND",
				"message": "No element matched",
				"stack":   "LocatorError: No element matched\n  at <eval> (repl.js:3:7)",
			},
		},
	}

	reply := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"code": "await page.click('#pay')"}))[0]
	got := reply.Result
	if !got.IsError {
		t.Fatalf("expected isError=true on ok=false: %+v", got)
	}
	if len(got.Content) != 3 {
		t.Fatalf("content len = %d, want 3 (partial output + partial image + error): %+v", len(got.Content), got.Content)
	}
	if !strings.Contains(got.Content[0].Text, "step 1 done") || !strings.HasPrefix(got.Content[0].Text, browserUntrustedBegin) {
		t.Fatalf("partial output = %+v", got.Content[0])
	}
	if got.Content[1].Type != "image" || got.Content[1].Data != pngB64 {
		t.Fatalf("partial image = %+v", got.Content[1])
	}
	if got.Content[2].Type != "text" ||
		!strings.HasPrefix(got.Content[2].Text, browserUntrustedBegin) ||
		!strings.HasSuffix(got.Content[2].Text, browserUntrustedEnd) ||
		!strings.Contains(got.Content[2].Text, "LocatorError: No element matched") ||
		!strings.Contains(got.Content[2].Text, "at <eval> (repl.js:3:7)") {
		t.Fatalf("error block = %+v", got.Content[2])
	}
}

func TestMCPBrowserRunResetOnlyEmptyOutputValidationAndDaemonError(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-47")
	t.Setenv("AO_AGENT_BROWSER_URL", "")

	t.Run("reset only with empty code", func(t *testing.T) {
		daemon := &recordingBrowserDaemon{
			respResult: map[string]any{"ok": true, "reset": true, "output": "", "durationMs": float64(0)},
		}
		got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"reset": true}))[0].Result
		if got.IsError || len(got.Content) != 1 || got.Content[0].Text != "Browser JS session reset." {
			t.Fatalf("reset result = %+v", got)
		}
	})

	t.Run("silent success reports duration", func(t *testing.T) {
		daemon := &recordingBrowserDaemon{
			respResult: map[string]any{"ok": true, "output": "", "durationMs": float64(19)},
		}
		got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"code": "const x = 1;"}))[0].Result
		if got.IsError || len(got.Content) != 1 || got.Content[0].Text != "Browser script completed (19 ms)." {
			t.Fatalf("silent result = %+v", got)
		}
	})

	t.Run("argument validation returns tool errors", func(t *testing.T) {
		daemon := &recordingBrowserDaemon{}
		for name, args := range map[string]map[string]any{
			"empty code without reset": {},
			"oversized code":           {"code": strings.Repeat("a", browserRunMaxCodeBytes+1)},
			"oversized title":          {"code": "1", "title": strings.Repeat("t", browserRunMaxTitleChars+1)},
			"timeout too low":          {"code": "1", "timeout_ms": 0},
			"timeout too high":         {"code": "1", "timeout_ms": browserRunMaxTimeout + 1},
		} {
			got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", args))[0].Result
			if !got.IsError || len(got.Content) != 1 {
				t.Fatalf("%s: expected tool error, got %+v", name, got)
			}
		}
	})

	t.Run("daemon error surfaces as isError tool result", func(t *testing.T) {
		daemon := &recordingBrowserDaemon{err: errors.New("browser runtime unavailable (BROWSER_RUNTIME_UNAVAILABLE)")}
		got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"code": "1"}))[0].Result
		if !got.IsError || !strings.Contains(got.Content[0].Text, "BROWSER_RUNTIME_UNAVAILABLE") {
			t.Fatalf("daemon error result = %+v", got)
		}
	})
}

func TestDaemonClientPostJSONWithOptionsSendsHeadersAndAppliesTimeout(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-http-test")

	var gotCap, gotPath, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCap = r.Header.Get(HeaderBrowserCapability)
		gotPath = r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		gotBody = string(raw)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"requestId":"r1","sessionId":"aa-47","action":"run","result":{"ok":true,"output":"ok-over-http","durationMs":5}}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	reply := runMCP(t, mcpCall("browser_run", map[string]any{"code": "console.log('ok-over-http')"}))[0]
	if reply.Result.IsError {
		t.Fatalf("unexpected error: %+v", reply.Result)
	}
	if gotPath != "/api/v1/browser/commands" || gotCap != "cap-http-test" || !strings.Contains(gotBody, `"action":"run"`) {
		t.Fatalf("http request: path=%q cap=%q body=%s", gotPath, gotCap, gotBody)
	}
	if !strings.Contains(reply.Result.Content[0].Text, "ok-over-http") {
		t.Fatalf("reply = %+v", reply.Result)
	}
}

func TestMCPNotificationsCancelledAbortsInFlightBrowserRun(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-cancel-test")
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_COMPUTER_USE", "")

	call1Started := make(chan struct{})
	call1Canceled := make(chan struct{})
	call2Started := make(chan struct{})
	call2Canceled := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body := string(raw)
		switch {
		case strings.Contains(body, "block-numeric"):
			close(call1Started)
			<-r.Context().Done()
			close(call1Canceled)
			return
		case strings.Contains(body, "block-string"):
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

	serveDone := make(chan error, 1)
	go func() {
		err := Serve(context.Background(), inR, outW, NewDaemonClient(), "test")
		_ = outW.Close()
		serveDone <- err
	}()

	repliesCh := make(chan mcpReply, 16)
	go func() {
		defer close(repliesCh)
		scanner := bufio.NewScanner(outR)
		for scanner.Scan() {
			var r mcpReply
			if err := json.Unmarshal(scanner.Bytes(), &r); err == nil && len(r.ID) > 0 {
				repliesCh <- r
			}
		}
	}()

	writeLine := func(line string) {
		t.Helper()
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatalf("write stdin: %v", err)
		}
	}
	readReplyForID := func(wantID string) mcpReply {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case r, ok := <-repliesCh:
				if !ok {
					t.Fatalf("stdout closed while waiting for id %s", wantID)
				}
				if string(r.ID) == wantID {
					return r
				}
			case <-deadline:
				t.Fatalf("timed out waiting for MCP reply id %s", wantID)
			}
		}
	}

	writeLine(mcpInitialize)
	_ = readReplyForID(`"init"`)
	writeLine(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)

	// Start a blocking browser_run call (numeric id 11).
	writeLine(`{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"browser_run","arguments":{"code":"block-numeric"}}}`)
	select {
	case <-call1Started:
	case <-time.After(5 * time.Second):
		t.Fatal("call 1 did not reach daemon")
	}

	// Ping must answer immediately while call 1 is still blocked.
	writeLine(`{"jsonrpc":"2.0","id":12,"method":"ping"}`)
	if got := readReplyForID("12"); got.Error != nil {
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

	// Next browser_run succeeds immediately.
	writeLine(`{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"browser_run","arguments":{"code":"console.log('ok')"}}}`)
	got := readReplyForID("13")
	if got.Error != nil || got.Result.IsError || !strings.Contains(got.Result.Content[0].Text, "recovered-ok") {
		t.Fatalf("recovery reply = %+v, want id 13 with recovered-ok", got)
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
}

func TestMCPShutdownCancelsActiveBrowserRunAndWaitsCleanly(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-shutdown-test")
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	t.Setenv("AO_COMPUTER_USE", "")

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
	outR, outW := io.Pipe()
	serveCtx, serveCancel := context.WithCancel(context.Background())

	serveDone := make(chan error, 1)
	go func() {
		err := Serve(serveCtx, inR, outW, NewDaemonClient(), "test")
		_ = outW.Close()
		serveDone <- err
	}()
	go func() {
		_, _ = io.Copy(io.Discard, outR)
	}()

	for _, line := range []string{
		mcpInitialize,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"browser_run","arguments":{"code":"await sleep(60000)"}}}`,
	} {
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatal(err)
		}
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
	case <-serveDone:
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not finish after shutdown")
	}
}

// Over HTTP nothing is sent until the first message, so a long browser_run must
// report progress for the client to see a reply start.
func TestMCPBrowserRunReportsProgressOverHTTP(t *testing.T) {
	defer func(every time.Duration) { browserRunProgressInterval = every }(browserRunProgressInterval)
	browserRunProgressInterval = 20 * time.Millisecond
	release := make(chan struct{})
	var svc *HTTPService
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/mcp/s/ao-1/ao" {
			svc.ServeSession(w, r, "ao-1")
			return
		}
		if r.Header.Get(HeaderBrowserCapability) != "cap-http" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		<-release
		_, _ = io.WriteString(w, `{"result":{"ok":true,"output":"done-over-http"}}`)
	}))
	defer srv.Close()
	svc = NewHTTPService(HTTPServiceOptions{BaseURL: srv.URL, Version: "test", OnToolCalled: func(string, bool) {}})
	endpoint, headers, ok := svc.ForSession("ao-1")
	if !ok {
		t.Fatal("no endpoint")
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, endpoint, strings.NewReader(
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_run","arguments":{"code":"1"},"_meta":{"progressToken":"p1"}}}`))
	if err != nil {
		t.Fatal(err)
	}
	headers[HeaderBrowserCapability] = "cap-http"
	headers["Content-Type"] = "application/json"
	headers["Accept"] = "application/json, text/event-stream"
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req) // returns once headers arrive
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	reader := bufio.NewReader(resp.Body)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("no progress before the result: %v", err)
		}
		if strings.Contains(line, "notifications/progress") {
			break
		}
	}
	close(release)
	rest, err := io.ReadAll(reader)
	if err != nil || !strings.Contains(string(rest), "done-over-http") {
		t.Fatalf("result = %s, %v", rest, err)
	}
}

func TestMCPBrowserRunHeldByPersonIsAnErrorResult(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "aa-47")
	t.Setenv("AO_BROWSER_CAPABILITY", "cap-47")
	t.Setenv("AO_AGENT_BROWSER_URL", "")
	daemon := &recordingBrowserDaemon{respResult: map[string]any{"ok": true, "userControl": "held", "notice": "The user still has control."}}
	got := runMCPWithDaemon(t, daemon, mcpCall("browser_run", map[string]any{"code": "1"}))[0].Result
	if !got.IsError || got.Meta["ao/userControl"] != "held" || got.Content[0].Text != "The user still has control." {
		t.Fatalf("result = %+v", got)
	}
}
