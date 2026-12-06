package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func runBrowserCLITest(
	t *testing.T,
	daemonHandler http.HandlerFunc,
	stdin io.Reader,
	args ...string,
) (string, string, error) {
	t.Helper()
	setBrowserIdentity(t)
	cfg := setConfigEnv(t)
	if daemonHandler != nil {
		srv := httptest.NewServer(daemonHandler)
		t.Cleanup(srv.Close)
		writeRunFileFor(t, cfg, srv)
	}
	var out, errOut bytes.Buffer
	deps := Deps{
		Out:          &out,
		Err:          &errOut,
		ProcessAlive: func(int) bool { return true },
	}
	root := NewRootCommand(deps)
	if stdin != nil {
		root.SetIn(stdin)
	} else {
		root.SetIn(strings.NewReader(""))
	}
	root.SetArgs(append([]string{"browser", "run"}, args...))
	err := root.Execute()
	return out.String(), errOut.String(), err
}

func TestBrowserRunInputSourcesAndOutputFormatting(t *testing.T) {
	var lastReq browserCommandRequestDTO
	daemon := func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/browser/commands" {
			http.Error(w, "unexpected path "+r.URL.Path, http.StatusNotFound)
			return
		}
		lastReq = browserCommandRequestDTO{}
		_ = json.NewDecoder(r.Body).Decode(&lastReq)
		w.Header().Set("Content-Type", "application/json")
		result := map[string]any{
			"ok":                       true,
			"output":                   "hello from page",
			"logs":                     []any{map[string]any{"level": "log", "text": "hello from page"}},
			"truncated":                false,
			"durationMs":               42,
			"untrustedExternalContent": true,
		}
		if reset, _ := lastReq.Args["reset"].(bool); reset && lastReq.Args["code"] == nil {
			result["reset"] = true
			result["output"] = ""
			result["durationMs"] = 0
		}
		_ = json.NewEncoder(w).Encode(browserCommandResponseDTO{
			RequestID: "req-run-1",
			SessionID: lastReq.SessionID,
			Action:    lastReq.Action,
			Result:    result,
		})
	}

	// 1. Inline --code wraps output in untrusted markers and forwards trimmed --title.
	out, _, err := runBrowserCLITest(t, daemon, nil, "--title", "  Searching showtimes  ", "--code", "console.log('hi')", "--timeout", "15000")
	if err != nil {
		t.Fatalf("--code err = %v", err)
	}
	if lastReq.Action != "run" || lastReq.Args["code"] != "console.log('hi')" || lastReq.Args["title"] != "Searching showtimes" || numberInt(lastReq.Args["timeoutMs"]) != 15000 {
		t.Fatalf("unexpected request = %+v", lastReq)
	}
	if !strings.Contains(out, browserUntrustedBegin) || !strings.Contains(out, "hello from page") || !strings.Contains(out, browserUntrustedEnd) {
		t.Fatalf("output missing untrusted markers:\n%s", out)
	}

	// 2. Script file path.
	scriptFile := filepath.Join(t.TempDir(), "flow.js")
	if err := os.WriteFile(scriptFile, []byte("console.log('from-file');\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := runBrowserCLITest(t, daemon, nil, scriptFile); err != nil {
		t.Fatalf("file path err = %v", err)
	}
	if lastReq.Args["code"] != "console.log('from-file');\n" {
		t.Fatalf("file code = %#v", lastReq.Args["code"])
	}

	// 3. Piped stdin and explicit "-".
	if _, _, err := runBrowserCLITest(t, daemon, strings.NewReader("console.log('stdin')"), "-"); err != nil {
		t.Fatalf("dash stdin err = %v", err)
	}
	if lastReq.Args["code"] != "console.log('stdin')" {
		t.Fatalf("dash stdin code = %#v", lastReq.Args["code"])
	}

	// 4. --reset alone in a TTY resets without hanging.
	prevTTY := browserRunStdinIsTerminal
	browserRunStdinIsTerminal = func(io.Reader) bool { return true }
	t.Cleanup(func() { browserRunStdinIsTerminal = prevTTY })

	out, _, err = runBrowserCLITest(t, daemon, nil, "--reset")
	if err != nil {
		t.Fatalf("--reset alone err = %v", err)
	}
	if lastReq.Args["reset"] != true || lastReq.Args["code"] != nil {
		t.Fatalf("--reset alone args = %#v", lastReq.Args)
	}
	if !strings.Contains(out, "Browser JS session reset.") {
		t.Fatalf("--reset alone out = %q", out)
	}

	// 4b. --reset alone with a non-TTY open pipe does NOT read stdin or hang.
	browserRunStdinIsTerminal = func(io.Reader) bool { return false }
	pr, pw := io.Pipe()
	t.Cleanup(func() {
		_ = pw.Close()
		_ = pr.Close()
	})
	out, _, err = runBrowserCLITest(t, daemon, pr, "--reset")
	if err != nil {
		t.Fatalf("--reset non-tty open pipe err = %v", err)
	}
	if lastReq.Args["reset"] != true || lastReq.Args["code"] != nil {
		t.Fatalf("--reset non-tty open pipe args = %#v", lastReq.Args)
	}
	if !strings.Contains(out, "Browser JS session reset.") {
		t.Fatalf("--reset non-tty open pipe out = %q", out)
	}

	// 4c. --reset with explicit "-" reads stdin and sends both reset and code.
	if _, _, err := runBrowserCLITest(t, daemon, strings.NewReader("console.log('reset-dash')"), "--reset", "-"); err != nil {
		t.Fatalf("--reset - err = %v", err)
	}
	if lastReq.Args["reset"] != true || lastReq.Args["code"] != "console.log('reset-dash')" {
		t.Fatalf("--reset - args = %#v", lastReq.Args)
	}

	// 5. --reset with --code sends both.
	if _, _, err := runBrowserCLITest(t, daemon, nil, "--reset", "--code", "console.log('fresh')"); err != nil {
		t.Fatalf("--reset --code err = %v", err)
	}
	if lastReq.Args["reset"] != true || lastReq.Args["code"] != "console.log('fresh')" {
		t.Fatalf("--reset --code args = %#v", lastReq.Args)
	}

	// 6. --json prints full browserCommandResponseDTO with untrustedExternalContent.
	out, _, err = runBrowserCLITest(t, daemon, nil, "--json", "--code", "console.log('json')")
	if err != nil {
		t.Fatalf("--json err = %v", err)
	}
	var decoded browserCommandResponseDTO
	if err := json.Unmarshal([]byte(out), &decoded); err != nil {
		t.Fatalf("decode --json: %v\n%s", err, out)
	}
	if decoded.Action != "run" || decoded.Result["untrustedExternalContent"] != true {
		t.Fatalf("decoded json = %+v", decoded)
	}
}

func TestBrowserRunUsageErrorsAndRemoteGuard(t *testing.T) {
	assertUsageError := func(name string, err error) {
		t.Helper()
		var ue usageError
		if !errors.As(err, &ue) {
			t.Fatalf("%s: err = %v (%T), want usageError (exit 2)", name, err, err)
		}
	}

	// Conflicting --code + file.
	_, _, err := runBrowserCLITest(t, nil, nil, "--code", "1", "script.js")
	assertUsageError("conflicting sources", err)

	// TTY with no code and no --reset.
	prevTTY := browserRunStdinIsTerminal
	browserRunStdinIsTerminal = func(io.Reader) bool { return true }
	t.Cleanup(func() { browserRunStdinIsTerminal = prevTTY })
	_, _, err = runBrowserCLITest(t, nil, nil)
	assertUsageError("tty no input", err)
	browserRunStdinIsTerminal = prevTTY

	// Invalid --timeout values.
	for _, bad := range []string{"0", "-10", "120001"} {
		_, _, err = runBrowserCLITest(t, nil, nil, "--code", "1", "--timeout", bad)
		assertUsageError("bad timeout "+bad, err)
	}

	// Oversized --title fails with usageError.
	_, _, err = runBrowserCLITest(t, nil, nil, "--code", "1", "--title", strings.Repeat("t", maxBrowserRunTitleChars+1))
	assertUsageError("oversized title", err)

	// Script exceeding 512 KiB.
	huge := strings.Repeat("a", maxBrowserRunScriptBytes+1)
	_, _, err = runBrowserCLITest(t, nil, strings.NewReader(huge))
	assertUsageError("oversized script", err)

	// AO_AGENT_BROWSER_URL rejects ao browser run clearly without contacting daemon.
	t.Setenv(envAgentBrowserURL, "http://127.0.0.1:9333")
	_, _, err = runBrowserCLITest(t, nil, nil, "--code", "1")
	if err == nil || !strings.Contains(err.Error(), "AO_AGENT_BROWSER_URL") || !strings.Contains(err.Error(), "ao browser batch") {
		t.Fatalf("remote guard err = %v", err)
	}
}

func TestBrowserRunScriptErrorsTruncationAndDaemonEnvelope(t *testing.T) {
	// Script failure prints captured output first, notes truncation, and returns error (exit 1).
	scriptFailDaemon := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(browserCommandResponseDTO{
			RequestID: "req-fail-1",
			SessionID: "ao-1",
			Action:    "run",
			Result: map[string]any{
				"ok":        false,
				"output":    "step 1 done",
				"truncated": true,
				"error": map[string]any{
					"name":    "ApprovalError",
					"code":    "APPROVAL_DENIED",
					"message": "The user denied clicking Place order",
					"stack":   "ApprovalError: The user denied clicking Place order\n    at <repl>:3:1",
				},
				"durationMs":               88,
				"untrustedExternalContent": true,
			},
		})
	}
	out, _, err := runBrowserCLITest(t, scriptFailDaemon, nil, "--code", "await page.click('e1')")
	if err == nil {
		t.Fatal("expected script error, got nil")
	}
	var ue usageError
	if errors.As(err, &ue) {
		t.Fatalf("script failure must exit 1, not usageError (exit 2): %v", err)
	}
	if !strings.Contains(out, "step 1 done") || !strings.Contains(out, browserUntrustedBegin) || !strings.Contains(out, "truncated") {
		t.Fatalf("captured output missing before error:\n%s", out)
	}
	if !strings.Contains(err.Error(), "ApprovalError: The user denied clicking Place order") || !strings.Contains(err.Error(), "<repl>:3:1") {
		t.Fatalf("formatted script error = %v", err)
	}

	// Empty success output prints duration summary.
	emptySuccessDaemon := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(browserCommandResponseDTO{
			RequestID: "req-ok-empty",
			SessionID: "ao-1",
			Action:    "run",
			Result: map[string]any{
				"ok":                       true,
				"output":                   "",
				"truncated":                false,
				"durationMs":               125,
				"untrustedExternalContent": true,
			},
		})
	}
	out, _, err = runBrowserCLITest(t, emptySuccessDaemon, nil, "--code", "1 + 1")
	if err != nil || !strings.Contains(out, "Browser script completed (125 ms).") {
		t.Fatalf("empty output result = %q err=%v", out, err)
	}

	// Daemon error envelope passes through cleanly with request ID and code.
	envelopeDaemon := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"bad_request","code":"BROWSER_REPL_CHROME_UNSUPPORTED","message":"ao browser run currently supports the Orchestrator Browser panel","requestId":"req-env-7"}`))
	}
	_, _, err = runBrowserCLITest(t, envelopeDaemon, nil, "--code", "1")
	if err == nil || !strings.Contains(err.Error(), "BROWSER_REPL_CHROME_UNSUPPORTED") || !strings.Contains(err.Error(), "req-env-7") {
		t.Fatalf("daemon error envelope = %v", err)
	}
}

func TestBrowserRunDisplayImagesSummaryAndJSON(t *testing.T) {
	const rawB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	note := "[Image: original 2400x1200, displayed at 1600x800. Multiply coordinates by 1.50 to map to original image.]"
	imageDaemon := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(browserCommandResponseDTO{
			RequestID: "req-img-1",
			SessionID: "ao-1",
			Action:    "run",
			Result: map[string]any{
				"ok":     true,
				"output": "captured view",
				"images": []any{
					map[string]any{
						"mimeType": "image/png",
						"data":     rawB64,
						"width":    1600,
						"height":   800,
						"note":     note,
					},
				},
				"truncated":                false,
				"durationMs":               33,
				"untrustedExternalContent": true,
			},
		})
	}

	out, _, err := runBrowserCLITest(t, imageDaemon, nil, "--code", "display(await page.screenshot())")
	if err != nil {
		t.Fatalf("plain run with images: %v", err)
	}
	if !strings.Contains(out, "[displayed image: image/png 1600x800]") || !strings.Contains(out, note) {
		t.Fatalf("plain output missing image summary:\n%s", out)
	}
	if strings.Contains(out, rawB64) {
		t.Fatalf("plain output leaked raw base64:\n%s", out)
	}

	jsonOut, _, err := runBrowserCLITest(t, imageDaemon, nil, "--json", "--code", "display(await page.screenshot())")
	if err != nil {
		t.Fatalf("--json run with images: %v", err)
	}
	if !strings.Contains(jsonOut, rawB64) {
		t.Fatalf("--json output should preserve images payload:\n%s", jsonOut)
	}
}
