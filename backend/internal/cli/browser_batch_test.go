package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// batchBrowserServer records every browser command in order and answers each
// action with respond(action, args), defaulting to {"ok":true}.
type batchBrowserServer struct {
	mu       sync.Mutex
	requests []browserCommandRequestDTO
	respond  func(body browserCommandRequestDTO) (status int, result string)
	// invoked records the CLI-usage events the CLI reported.
	invoked []map[string]string
}

func (s *batchBrowserServer) actions() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.requests))
	for _, r := range s.requests {
		out = append(out, r.Action)
	}
	return out
}

func startBatchBrowserServer(t *testing.T, s *batchBrowserServer) Deps {
	t.Helper()
	setBrowserIdentity(t)
	// A developer's own remote browser must not receive desktop test steps.
	t.Setenv(envAgentBrowserURL, "")
	t.Setenv(envAgentBrowserToken, "")
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/internal/telemetry/cli-invoked" {
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			s.mu.Lock()
			s.invoked = append(s.invoked, body)
			s.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/browser/engine-commands" {
			// A command in the engine's own syntax: recorded as action
			// "engine" with its words in Args["argv"].
			var body struct {
				Args []string `json:"args"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode engine command: %v", err)
			}
			s.mu.Lock()
			s.requests = append(s.requests, browserCommandRequestDTO{Action: "engine", Args: map[string]any{"argv": body.Args}})
			s.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"output":"true\n"}`)
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/browser/commands" {
			http.NotFound(w, r)
			return
		}
		var body browserCommandRequestDTO
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode command: %v", err)
		}
		s.mu.Lock()
		s.requests = append(s.requests, body)
		s.mu.Unlock()
		status, result := http.StatusOK, `{"ok":true}`
		if body.Action == "snapshot" {
			result = `{"text":"button Sign in [ref=e9]"}`
		}
		if body.Action == "get" {
			result = `{"value":"Order #42 total $19.99"}`
		}
		if s.respond != nil {
			if st, res := s.respond(body); res != "" {
				status, result = st, res
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if status != http.StatusOK {
			_, _ = io.WriteString(w, result)
			return
		}
		_, _ = io.WriteString(w, `{"requestId":"r1","sessionId":"ao-1","action":"`+body.Action+`","result":`+result+`}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	return Deps{ProcessAlive: func(int) bool { return true }}
}

func TestParseBrowserBatchLinesQuotesAndJSON(t *testing.T) {
	steps, err := parseBrowserBatch(`
# log in
open http://localhost:5173/login
act "Email address" --action fill --value 'ada@example.test'
ao browser act Sign\ in --expect-text "Welcome, \"Ada\""
`)
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{
		{"open", "http://localhost:5173/login"},
		{"act", "Email address", "--action", "fill", "--value", "ada@example.test"},
		{"act", "Sign in", "--expect-text", `Welcome, "Ada"`},
	}
	if !reflect.DeepEqual(steps, want) {
		t.Fatalf("steps = %#v", steps)
	}

	steps, err = parseBrowserBatch(`[["fill","e2","a b"], "click e3", ["get","text"]]`)
	if err != nil {
		t.Fatal(err)
	}
	want = [][]string{{"fill", "e2", "a b"}, {"click", "e3"}, {"get", "text"}}
	if !reflect.DeepEqual(steps, want) {
		t.Fatalf("json steps = %#v", steps)
	}

	if steps, err := parseBrowserBatch(`[["act","Name","--action","fill","--value",""]]`); err != nil || steps[0][5] != "" {
		t.Fatalf("explicit empty value: steps=%#v err=%v", steps, err)
	}

	steps, err = parseBrowserBatch(`wait --text "C:\Users\d+" "a\b" "say \"hi\" \\ ok" 'x\y' plain\ word`)
	if err != nil {
		t.Fatal(err)
	}
	want = [][]string{{"wait", "--text", `C:\Users\d+`, `a\b`, `say "hi" \ ok`, `x\y`, "plain word"}}
	if !reflect.DeepEqual(steps, want) {
		t.Fatalf("backslashes in quotes: %#v", steps)
	}

	for name, input := range map[string]string{
		"empty":         "  \n# only a comment\n",
		"unterminated":  `act "Sign in`,
		"bad json":      `[["click", 3]]`,
		"empty step":    `[[]]`,
		"null argument": `[["act","Name","--action","fill","--value",null]]`,
		"too many":      strings.Repeat("snapshot\n", maxBrowserBatchSteps+1),
	} {
		if _, err := parseBrowserBatch(input); err == nil {
			t.Errorf("%s: expected a parse error", name)
		}
	}
}

func TestBrowserBatchValidatesEveryStepBeforeRunningAny(t *testing.T) {
	for name, steps := range map[string]string{
		"unknown command":         "open http://x\nclik e3",
		"unknown flag":            "open http://x\nnetwork start --durashun 5",
		"retired act":             "open http://x\nact Save",
		"arg count":               "open http://x\nfill e2",
		"json on a step":          "open http://x\nsnapshot --json",
		"nested batch":            "open http://x\nbatch -",
		"chrome setup":            "open http://x\nchrome setup",
		"flag before batch":       "open http://x\n--json=false batch --steps 'click e1'",
		"flag before chrome":      "open http://x\n--json=false chrome setup",
		"batch flag before batch": "open http://x\n--verbose batch --steps 'click e1'",
		"json with value":         "open http://x\nsnapshot --json=true",
		"help command":            "open http://x\nhelp click",
		"help flag":               "open http://x\nclick e1 --help",
		"tab usage":               "click e1\ntab new a b",
		"dialog usage":            "click e1\ndialog maybe",
		"wait conditions":         "click e1\nwait --text a --url b",
		"snapshot full":           "click e1\nsnapshot --full",
		"screenshot base64":       "click e1\nscreenshot --base64",
		"network duration":        "click e1\nnetwork start --duration 0",
	} {
		t.Run(name, func(t *testing.T) {
			server := &batchBrowserServer{}
			deps := startBatchBrowserServer(t, server)
			_, _, err := executeCLI(t, deps, "browser", "batch", "--steps", steps)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "step 2") {
				t.Fatalf("err = %v (exit %d)", err, ExitCode(err))
			}
			if got := server.actions(); len(got) != 0 {
				t.Fatalf("a step ran before validation finished: %v", got)
			}
		})
	}
}

func TestBrowserBatchRunsStepsInOrderWithCompactOutput(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	out, errOut, err := executeCLI(t, deps, "browser", "batch", "--steps", strings.Join([]string{
		"open http://localhost:5173/login",
		`fill @e2 "ada@example.test"`,
		`find role button click --name "Sign in"`,
		"get text",
	}, "\n"))
	if err != nil {
		t.Fatalf("err=%v stderr=%s out=%s", err, errOut, out)
	}
	if got, want := server.actions(), []string{"open", "fill", "engine", "get"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("actions = %v, want %v", got, want)
	}
	// A ref step reaches the daemon as Orchestrator's action; a locator step
	// reaches the panel as written.
	if server.requests[1].Args["ref"] != "e2" || fmt.Sprint(server.requests[2].Args["argv"]) != "[find role button click --name Sign in]" {
		t.Fatalf("requests = %+v", server.requests)
	}
	for _, want := range []string{
		"Batch completed: 4/4 steps ok",
		"[1] ok: open http://localhost:5173/login\n",
		"[2] ok: fill @e2 <redacted>\n",
		`[3] ok: find role button click --name "Sign in"`,
		"[4] ok: get text\n<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>\nOrder #42 total $19.99\n<<<END UNTRUSTED EXTERNAL CONTENT>>>",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
	// Mutating steps do not echo their own output, and a successful batch
	// takes no snapshot by default.
	if strings.Contains(out, "Browser fill completed") || strings.Contains(out, "Final snapshot") {
		t.Fatalf("output is not compact:\n%s", out)
	}
}

func TestBrowserBatchStopsAtFirstFailure(t *testing.T) {
	server := &batchBrowserServer{respond: func(b browserCommandRequestDTO) (int, string) {
		if b.Action == "click" {
			return http.StatusConflict, `{"error":"conflict","code":"STALE_REF","message":"element reference e3 is stale"}`
		}
		return 0, ""
	}}
	deps := startBatchBrowserServer(t, server)
	out, _, err := executeCLI(t, deps, "browser", "batch", "--steps",
		"open http://localhost:5173/login\nclick @e3\nclick e5\nget text")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "step 2 of 4") {
		t.Fatalf("err = %v\n%s", err, out)
	}
	// Steps after the failure never reach the browser; the failure snapshot
	// does, so the agent can recover in its next call.
	if got, want := server.actions(), []string{"open", "click", "snapshot"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("actions = %v, want %v", got, want)
	}
	if server.requests[2].Args["interactive"] != true {
		t.Fatalf("failure snapshot args = %#v", server.requests[2].Args)
	}
	for _, want := range []string{
		"Batch stopped at step 2 of 4: 1 ok, 1 failed, 2 not run",
		"[2] FAILED: click @e3",
		"stale",
		"[3] not run: click e5",
		"[4] not run: get text",
		"Final snapshot (interactive):\n<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>\nbutton Sign in [ref=e9]",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
}

func TestBrowserBatchSnapshotModesAndVerbose(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	out, _, err := executeCLI(t, deps, "browser", "batch", "--snapshot", "always", "--verbose", "--steps", "click e1")
	if err != nil {
		t.Fatal(err)
	}
	if got := server.actions(); !reflect.DeepEqual(got, []string{"click", "snapshot"}) {
		t.Fatalf("always: actions = %v", got)
	}
	if !strings.Contains(out, "[1] ok: click e1\nBrowser click completed.") || !strings.Contains(out, "Final snapshot") {
		t.Fatalf("always/verbose output:\n%s", out)
	}

	failing := &batchBrowserServer{respond: func(browserCommandRequestDTO) (int, string) {
		return http.StatusBadGateway, `{"error":"bad_gateway","code":"BROWSER_UNAVAILABLE","message":"runtime gone"}`
	}}
	deps = startBatchBrowserServer(t, failing)
	out, _, err = executeCLI(t, deps, "browser", "batch", "--snapshot", "never", "--steps", "click e1")
	if err == nil || strings.Contains(out, "Final snapshot") {
		t.Fatalf("never: err=%v\n%s", err, out)
	}
	if got := failing.actions(); !reflect.DeepEqual(got, []string{"click"}) {
		t.Fatalf("never: actions = %v", got)
	}

	if _, _, err := executeCLI(t, deps, "browser", "batch", "--snapshot", "sometimes", "--steps", "click e1"); ExitCode(err) != 2 {
		t.Fatalf("bad --snapshot err = %v", err)
	}
}

func TestBrowserBatchJSONOutput(t *testing.T) {
	server := &batchBrowserServer{respond: func(b browserCommandRequestDTO) (int, string) {
		if b.Action == "check" {
			return http.StatusConflict, `{"error":"conflict","code":"STALE_REF","message":"element reference e4 is stale"}`
		}
		return 0, ""
	}}
	deps := startBatchBrowserServer(t, server)
	out, _, err := executeCLI(t, deps, "browser", "--json", "batch", "--steps", `[["get","url"],["check","@e4"],["click","e1"]]`)
	if err == nil {
		t.Fatal("expected failure")
	}
	var result browserBatchResult
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatalf("decode %q: %v", out, err)
	}
	if result.OK || result.Total != 3 || result.Completed != 1 || result.FailedStep != 2 {
		t.Fatalf("result = %+v", result)
	}
	statuses := []string{result.Steps[0].Status, result.Steps[1].Status, result.Steps[2].Status}
	if !reflect.DeepEqual(statuses, []string{"ok", "failed", "skipped"}) || !strings.Contains(result.Steps[1].Error, "stale") {
		t.Fatalf("steps = %+v", result.Steps)
	}
	if !strings.Contains(result.Snapshot, "button Sign in [ref=e9]") {
		t.Fatalf("snapshot = %q", result.Snapshot)
	}
}

func TestBrowserBatchReadsFileAndStdin(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	path := filepath.Join(t.TempDir(), "steps.txt")
	if err := os.WriteFile(path, []byte("click e1\nclick e2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLI(t, deps, "browser", "batch", path); err != nil {
		t.Fatal(err)
	}
	deps.In = strings.NewReader("ao browser click e3\n")
	if _, _, err := executeCLI(t, deps, "browser", "batch"); err != nil {
		t.Fatal(err)
	}
	var refs []any
	for _, r := range server.requests {
		refs = append(refs, r.Args["ref"])
	}
	if !reflect.DeepEqual(refs, []any{"e1", "e2", "e3"}) {
		t.Fatalf("refs = %v", refs)
	}
}

func TestBrowserBatchForwardsEachStepToRemoteBrowser(t *testing.T) {
	var mu sync.Mutex
	var forwarded [][]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body remoteBrowserRequest
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		forwarded = append(forwarded, body.Args)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if body.Args[0] == "click" {
			_, _ = io.WriteString(w, `{"output":"","error":"element e7 not found"}`)
			return
		}
		_, _ = io.WriteString(w, `{"output":"https://example.com/\n"}`)
	}))
	t.Cleanup(srv.Close)
	t.Setenv(envAgentBrowserURL, srv.URL)
	t.Setenv(envAgentBrowserToken, "remote-token")

	out, _, err := executeCLIRoot(t, Deps{HTTPClient: srv.Client()}, "browser", "batch", "--steps", "get url\ntab list\nclick e7\nget title")
	if err == nil || !strings.Contains(out, "element e7 not found") || !strings.Contains(out, "[4] not run: get title") {
		t.Fatalf("err=%v out=%s", err, out)
	}
	want := [][]string{{"get", "url"}, {"tab", "list"}, {"click", "e7"}, {"snapshot", "--interactive"}}
	if !reflect.DeepEqual(forwarded, want) {
		t.Fatalf("forwarded = %#v", forwarded)
	}
}

func TestBrowserBatchRemoteStillRejectsNonPageSteps(t *testing.T) {
	t.Setenv(envAgentBrowserURL, "http://127.0.0.1:1")
	t.Setenv(envAgentBrowserToken, "remote-token")
	for _, steps := range []string{"get url\nbatch -", "get url\n--verbose batch -"} {
		_, _, err := executeCLIRoot(t, Deps{}, "browser", "batch", "--steps", steps)
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "step 2") {
			t.Fatalf("%q: err = %v", steps, err)
		}
	}
}

// An approval gate in the browser service refuses a step with
// BROWSER_ACTION_DENIED; the batch must stop there and name the step.
func TestBrowserBatchStopsAtDeniedStep(t *testing.T) {
	server := &batchBrowserServer{respond: func(b browserCommandRequestDTO) (int, string) {
		if b.Action == "click" {
			return http.StatusForbidden, `{"error":"forbidden","code":"BROWSER_ACTION_DENIED","message":"The user denied this browser action"}`
		}
		return 0, ""
	}}
	deps := startBatchBrowserServer(t, server)
	out, _, err := executeCLI(t, deps, "browser", "batch", "--snapshot", "never", "--steps", "fill e2 ada\nclick e3\nget text body")
	if err == nil || !strings.Contains(err.Error(), "step 2 of 3") {
		t.Fatalf("err = %v\n%s", err, out)
	}
	if got := server.actions(); !reflect.DeepEqual(got, []string{"fill", "click"}) {
		t.Fatalf("actions = %v", got)
	}
	if !strings.Contains(out, "[2] FAILED: click e3\n    error: The user denied this browser action (BROWSER_ACTION_DENIED)") ||
		!strings.Contains(out, "[3] not run: get text body") {
		t.Fatalf("output:\n%s", out)
	}
}

func TestBrowserBatchAllowsHelpAsData(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	_, _, err := executeCLI(t, deps, "browser", "batch", "--steps",
		"fill e2 help\nfind label Help fill help\nwait --text help")
	if err != nil {
		t.Fatal(err)
	}
	if got := server.actions(); !reflect.DeepEqual(got, []string{"fill", "engine", "wait"}) {
		t.Fatalf("actions = %v", got)
	}
}

func TestBrowserBatchPrintsRemoteTabList(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"output":"t1 Example https://example.com/\n"}`)
	}))
	t.Cleanup(srv.Close)
	t.Setenv(envAgentBrowserURL, srv.URL)
	t.Setenv(envAgentBrowserToken, "remote-token")
	out, _, err := executeCLIRoot(t, Deps{HTTPClient: srv.Client()}, "browser", "batch", "--steps", "tab list\ntab new")
	if err != nil {
		t.Fatal(err)
	}
	// Remote steps print any non-empty output, so both steps show theirs.
	if strings.Count(out, "t1 Example https://example.com/") != 2 {
		t.Fatalf("each remote step's output should print once:\n%s", out)
	}
}

// lockedBuffer lets the fake daemon read what the CLI has printed so far.
type lockedBuffer struct {
	mu  sync.Mutex
	buf strings.Builder
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// A slow step must not hide the steps that already ran: if the harness kills
// the batch mid-way, the agent still sees which steps touched the page.
func TestBrowserBatchStreamsEachStepAsItFinishes(t *testing.T) {
	out := &lockedBuffer{}
	var seenAtStep2 string
	server := &batchBrowserServer{respond: func(b browserCommandRequestDTO) (int, string) {
		if b.Action == "wait" {
			seenAtStep2 = out.String()
		}
		return 0, ""
	}}
	deps := startBatchBrowserServer(t, server)
	deps.Out = out
	deps.Err = &lockedBuffer{}
	cmd := NewRootCommand(deps)
	cmd.SetArgs([]string{"browser", "batch", "--steps", "click e1\nwait --text Saved\nget text body"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(seenAtStep2, "[1] ok: click e1") || strings.Contains(seenAtStep2, "[2]") {
		t.Fatalf("output when step 2 started:\n%q", seenAtStep2)
	}
	final := out.String()
	last, summary := strings.Index(final, "[3] ok"), strings.Index(final, "Batch completed: 3/3 steps ok")
	if last < 0 || summary < 0 || last > summary {
		t.Fatalf("summary should come after the steps:\n%s", final)
	}
}

func TestBrowserBatchRefusesTerminalStdin(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	restore := browserBatchStdinIsTerminal
	browserBatchStdinIsTerminal = func(io.Reader) bool { return true }
	t.Cleanup(func() { browserBatchStdinIsTerminal = restore })
	_, _, err := executeCLI(t, deps, "browser", "batch")
	if ExitCode(err) != 2 || !strings.Contains(err.Error(), "--steps") {
		t.Fatalf("err = %v", err)
	}
	if got := server.actions(); len(got) != 0 {
		t.Fatalf("actions = %v", got)
	}
}

func TestBrowserBatchStepsFlagWinsEvenWhenEmpty(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	path := filepath.Join(t.TempDir(), "steps.txt")
	if err := os.WriteFile(path, []byte("click e1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeCLI(t, deps, "browser", "batch", "--steps=", path); ExitCode(err) != 2 {
		t.Fatalf("--steps= with a file: err = %v", err)
	}
	deps.In = strings.NewReader("click e2\n")
	if _, _, err := executeCLI(t, deps, "browser", "batch", "--steps="); ExitCode(err) != 2 {
		t.Fatalf("--steps= alone: err = %v", err)
	}
	if got := server.actions(); len(got) != 0 {
		t.Fatalf("actions = %v", got)
	}
}

// Fill and type values can be credentials: they reach the browser unchanged
// but never appear in the batch report, its JSON, or validation errors.
func TestBrowserBatchRedactsTypedValues(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	steps := "fill e2 s3cret-pw\ntype e3 s3cret-pw\nfind label Password fill s3cret-pw\nclick e4"
	out, _, err := executeCLI(t, deps, "browser", "batch", "--verbose", "--steps", steps)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, "s3cret-pw") || !strings.Contains(out, "[1] ok: fill e2 <redacted>") ||
		!strings.Contains(out, "find label Password fill <redacted>") {
		t.Fatalf("output:\n%s", out)
	}
	if server.requests[0].Args["text"] != "s3cret-pw" || fmt.Sprint(server.requests[2].Args["argv"]) != "[find label Password fill s3cret-pw]" {
		t.Fatalf("the browser must still get the real value: %#v", server.requests)
	}
	jsonOut, _, err := executeCLI(t, deps, "browser", "--json", "batch", "--steps", steps)
	if err != nil || strings.Contains(jsonOut, "s3cret-pw") {
		t.Fatalf("json err=%v out=%s", err, jsonOut)
	}
	_, _, err = executeCLI(t, deps, "browser", "batch", "--steps", "fill e2 s3cret-pw\nclik e3\nfill e4 s3cret-pw extra")
	if err == nil || strings.Contains(err.Error(), "s3cret-pw") {
		t.Fatalf("validation error = %v", err)
	}
	if got := browserBatchReportArgs([]string{"fill", "e2", "-pa55"}); got[2] != browserBatchRedacted {
		t.Fatalf("a dash-leading value must be redacted too: %#v", got)
	}
	for _, tc := range []struct{ step, want []string }{
		{[]string{"find", "label", "Password", "fill", "hunter2"}, []string{"find", "label", "Password", "fill", browserBatchRedacted}},
		{[]string{"find", "role", "textbox", "type", "hunter2", "--exact"}, []string{"find", "role", "textbox", "type", browserBatchRedacted, browserBatchRedacted}},
		{[]string{"find", "text", "Sign in", "click"}, []string{"find", "text", "Sign in", "click"}},
		{[]string{"find", "nth", "0", "input[type=password]", "fill", "hunter2"}, []string{"find", "nth", "0", "input[type=password]", "fill", browserBatchRedacted}},
		{[]string{"find", "role", "textbox", "--name", "Password", "fill", "hunter2"}, []string{"find", "role", "textbox", "--name", "Password", "fill", browserBatchRedacted}},
		{[]string{"find", "role", "textbox", "--name=Password", "--exact", "type", "hunter2"}, []string{"find", "role", "textbox", "--name=Password", "--exact", "type", browserBatchRedacted}},
		{[]string{"find", "label", "fill", "click"}, []string{"find", "label", "fill", "click"}},
		{[]string{"set", "credentials", "ada", "hunter2"}, []string{"set", "credentials", browserBatchRedacted, browserBatchRedacted}},
	} {
		if got := browserBatchReportArgs(tc.step); !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("%v: got %#v", tc.step, got)
		}
	}
	for _, step := range [][]string{{"keyboard", "type", "hunter2"}, {"keyboard", "inserttext", "hunter2"}} {
		if got := browserBatchReportArgs(step); got[2] != browserBatchRedacted || got[1] != step[1] {
			t.Fatalf("remote keyboard text must be redacted: %#v", got)
		}
	}
}

// A flag-parse error quotes the offending token; for a typed value that token
// is the secret, so the error must not repeat it.
func TestBrowserBatchValidationErrorsHideTypedValues(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	for _, steps := range []string{
		"fill e2 -s3cretpw",
		"type e2 --s3cretpw",
		"type e2 ok -s3cretpw",
	} {
		_, _, err := executeCLI(t, deps, "browser", "batch", "--steps", steps)
		if ExitCode(err) != 2 || strings.Contains(err.Error(), "s3cretpw") || !strings.Contains(err.Error(), "--") {
			t.Fatalf("%q: err = %v", steps, err)
		}
	}
	// Errors that do not echo the value keep their detail.
	_, _, err := executeCLI(t, deps, "browser", "batch", "--steps", "fill e2")
	if err == nil || !strings.Contains(err.Error(), "usage: fill <ref> <text>") {
		t.Fatalf("arg count err = %v", err)
	}
}

func TestBrowserBatchReportMasksURLCredentials(t *testing.T) {
	got := browserBatchReportArgs([]string{"open", "https://ada:hunter2@example.test/path?q=1"})
	if strings.Contains(got[1], "hunter2") || strings.Contains(got[1], "ada") || !strings.Contains(got[1], "example.test/path?q=1") {
		t.Fatalf("report = %#v", got)
	}
	if got := browserBatchReportArgs([]string{"open", "https://example.test/a@b"}); got[1] != "https://example.test/a@b" {
		t.Fatalf("a URL without credentials must stay as is: %#v", got)
	}
}

func TestBrowserBatchEchoEscapesControlCharacters(t *testing.T) {
	got := browserBatchEcho([]string{"get", "text", "a\nb\x1b"})
	if strings.ContainsAny(got, "\n\x1b") || !strings.Contains(got, `"a\nb\x1b"`) {
		t.Fatalf("echo = %q", got)
	}
}

// Remote query commands (is, eval, cookies, storage, diff, ...) answer in their
// output; a bare "ok" would hide whether the answer was true or false.
func TestBrowserBatchRemotePrintsEveryStepOutput(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body remoteBrowserRequest
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"output":"answer-for-`+body.Args[0]+`\n"}`)
	}))
	t.Cleanup(srv.Close)
	t.Setenv(envAgentBrowserURL, srv.URL)
	t.Setenv(envAgentBrowserToken, "remote-token")
	out, _, err := executeCLIRoot(t, Deps{HTTPClient: srv.Client()}, "browser", "batch", "--steps", "is visible @e3\neval document.title\ncookies")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"[1] ok: is visible @e3\nanswer-for-is", "[2] ok: eval document.title\nanswer-for-eval", "[3] ok: cookies\nanswer-for-cookies"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q:\n%s", want, out)
		}
	}
}

// A failed remote step shows its error once, not again as output.
func TestBrowserBatchRemoteErrorPrintedOnce(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"output":"","error":"element e7 not found"}`)
	}))
	t.Cleanup(srv.Close)
	t.Setenv(envAgentBrowserURL, srv.URL)
	t.Setenv(envAgentBrowserToken, "remote-token")
	out, _, _ := executeCLIRoot(t, Deps{HTTPClient: srv.Client()}, "browser", "batch", "--snapshot", "never", "--steps", "click e7")
	if n := strings.Count(out, "element e7 not found"); n != 1 {
		t.Fatalf("error printed %d times:\n%s", n, out)
	}
}

func TestBrowserBatchRejectsScreenshotBase64WithDirectHint(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	for _, args := range [][]string{
		{"browser", "batch", "--steps", "screenshot --base64"},
		{"browser", "--json", "batch", "--steps", "screenshot --base64"},
	} {
		_, _, err := executeCLI(t, deps, args...)
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "screenshot path") {
			t.Fatalf("%v: err = %v", args, err)
		}
	}
}

func TestBrowserBatchUnknownCommandNamesOnlyTheCommandWord(t *testing.T) {
	server := &batchBrowserServer{}
	deps := startBatchBrowserServer(t, server)
	_, _, err := executeCLI(t, deps, "browser", "batch", "--steps", "fil e2 hunter2")
	if err == nil || strings.Contains(err.Error(), "hunter2") || !strings.Contains(err.Error(), `"fil"`) {
		t.Fatalf("err = %v", err)
	}
}

// When the browser did not answer, asking it again for a snapshot only doubles
// the wait before the summary line.
func TestBrowserBatchSkipsRecoverySnapshotWhenBrowserDidNotRespond(t *testing.T) {
	t.Setenv(envAgentBrowserURL, "http://127.0.0.1:1")
	t.Setenv(envAgentBrowserToken, "remote-token")
	out, _, err := executeCLIRoot(t, Deps{}, "browser", "batch", "--steps", "click e1\nclick e2")
	if err == nil || !strings.Contains(out, "Final snapshot skipped") || strings.Contains(out, "snapshot unavailable") {
		t.Fatalf("err=%v out:\n%s", err, out)
	}
}

// A step waiting for the user's approval must say so on the batch's stderr
// while it waits, not after the step ends.
func TestBrowserBatchStreamsApprovalHintWhileStepWaits(t *testing.T) {
	previous := approvalHintDelay
	approvalHintDelay = 20 * time.Millisecond
	t.Cleanup(func() { approvalHintDelay = previous })
	errOut := &lockedBuffer{}
	var seenWhileWaiting string
	server := &batchBrowserServer{respond: func(b browserCommandRequestDTO) (int, string) {
		if b.Action == "click" {
			time.Sleep(300 * time.Millisecond)
			seenWhileWaiting = errOut.String()
		}
		return 0, ""
	}}
	deps := startBatchBrowserServer(t, server)
	out := &lockedBuffer{}
	deps.Out, deps.Err = out, errOut
	cmd := NewRootCommand(deps)
	cmd.SetArgs([]string{"browser", "batch", "--steps", "click e1"})
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(seenWhileWaiting, "waiting for the user's approval") {
		t.Fatalf("stderr while the step waited: %q", seenWhileWaiting)
	}
	if strings.Contains(out.String(), "still waiting") {
		t.Fatalf("the hint belongs on stderr, not in the step output:\n%s", out.String())
	}
}

// "Did not respond" is decided by error type, not by the message wording.
func TestBrowserBatchNoResponseMatchesTypedErrorsOnly(t *testing.T) {
	typed := fmt.Errorf("step failed: %w", remoteBrowserUnreachableError{baseURL: "http://x", err: errors.New("dial tcp: refused")})
	if !browserBatchNoResponse(typed) {
		t.Fatalf("a wrapped unreachable error must count as no response: %v", typed)
	}
	if browserBatchNoResponse(errors.New("the page said the server is unreachable")) {
		t.Fatal("an answered error must not be matched by its text")
	}
}
