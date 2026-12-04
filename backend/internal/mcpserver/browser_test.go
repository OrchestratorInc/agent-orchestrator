package mcpserver

import (
	"bytes"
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
	var stdout bytes.Buffer
	in := strings.NewReader(strings.Join(lines, "\n") + "\n")
	if err := Serve(context.Background(), in, &stdout, daemon, "test"); err != nil {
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
			"Start with snapshot(page)",
			"safely redeclared",
			"selectOption(values)",
			"page.setViewportSize({ width: 1280, height: 900 })",
			"page.viewportSize()",
			"NEVER add await sleep(1000)",
			"document.body.innerText",
			`{ selector: "main" }`,
			"page.pdf(opts?)",
			"page.cookies(urls?)",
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
			"filechooser",
			"page.close()",
			"listBrowserTabs()",
			"attachBrowserTab(targetId)",
			"attachActiveBrowserTab()",
			"getTabByTargetId(targetId)",
			"borrowed",
			"page becomes null",
			"active-form title",
			"confirm/prompt dialogs",
			"file uploads",
			"non-GET fetch()",
			"credential fills",
			"page scripts run without prompting",
			"snapshot(page, opts?) -> { tree, diff, refs }",
			"s.tree always holds the full tree (or pass { full: true })",
			"const s1, const s2",
			"NEVER truncate or filter snapshots with .split(), .slice(), or .substring()",
		} {
			if !strings.Contains(browserRunToolDescription, want) {
				t.Fatalf("browser_run description missing %q", want)
			}
		}
		if strings.Contains(browserRunToolDescription, "dialogs, page scripts") {
			t.Fatalf("browser_run description should not claim page scripts pause for approval")
		}
	})

	for name, env := range map[string][3]string{
		"missing session id": {"", "cap-1", ""},
		"missing capability": {"s-1", "", ""},
		"remote browser url": {"s-1", "cap-1", "http://127.0.0.1:8080"},
	} {
		t.Run("omitted when "+name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", env[0])
			t.Setenv("AO_BROWSER_CAPABILITY", env[1])
			t.Setenv("AO_AGENT_BROWSER_URL", env[2])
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
	if daemon.gotOpts.Headers[browserCapabilityHeader] != "cap-secret-47" {
		t.Fatalf("headers = %+v, want %s", daemon.gotOpts.Headers, browserCapabilityHeader)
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
				"name":    "ApprovalError",
				"code":    "APPROVAL_DENIED",
				"message": "User denied action",
				"stack":   "ApprovalError: User denied action\n  at <eval> (repl.js:3:7)",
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
		!strings.Contains(got.Content[2].Text, "ApprovalError: User denied action") ||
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
		gotCap = r.Header.Get(browserCapabilityHeader)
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
