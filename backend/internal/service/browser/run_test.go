package browser

import (
	"context"
	"encoding/json"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type protocolRuntime struct {
	status   browserruntime.Status
	lastAct  string
	lastArgs map[string]interface{}
	execErr  error
}

func (r *protocolRuntime) Status() browserruntime.Status {
	return r.status
}

func (r *protocolRuntime) Execute(
	_ context.Context,
	_ domain.SessionID,
	action string,
	args map[string]interface{},
) (browserruntime.Result, error) {
	r.lastAct = action
	r.lastArgs = args
	if r.execErr != nil {
		return browserruntime.Result{}, r.execErr
	}
	return browserruntime.Result{RequestID: "run-1", Value: map[string]interface{}{"ok": true}}, nil
}

func newRunTestService(t *testing.T, rt runtime, projectID domain.ProjectID) (*Service, string) {
	t.Helper()
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	svc := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:        "s1",
		ProjectID: projectID,
		Metadata: domain.SessionMetadata{
			BrowserCapabilityVerifier: verifier,
			ArtifactDir:               filepath.Join(t.TempDir(), "artifacts"),
		},
	}}}, rt, authority)
	return svc, token
}

func TestRunActionValidationTargetAndProtocolGuards(t *testing.T) {
	panel := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	chrome := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	svc, token := newRunTestService(t, panel, "proj-auth")
	targets, err := OpenTargetStore(filepath.Join(t.TempDir(), "targets.json"))
	if err != nil {
		t.Fatal(err)
	}
	svc.UseChrome(chrome, targets, nil)

	// Valid run stamps authoritative _projectId and _artifactDir and strips caller spoofs.
	_, action, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{
		"title":        "  Searching showtimes  ",
		"code":         "console.log(1)",
		"timeoutMs":    5000,
		"projectId":    "spoofed-project",
		"_projectId":   "spoofed-internal-project",
		"artifactDir":  "/etc/spoofed",
		"_artifactDir": "/tmp/spoofed",
	})
	if err != nil || action != "run" {
		t.Fatalf("valid run: action=%q err=%v", action, err)
	}
	if panel.lastAct != "run" {
		t.Fatalf("panel action = %q, want run", panel.lastAct)
	}
	if got := panel.lastArgs["title"]; got != "Searching showtimes" {
		t.Fatalf("title = %v, want trimmed Searching showtimes", got)
	}
	if got := panel.lastArgs["_projectId"]; got != "proj-auth" {
		t.Fatalf("_projectId = %v, want proj-auth", got)
	}
	if _, leaked := panel.lastArgs["projectId"]; leaked {
		t.Fatalf("caller projectId should be stripped: %#v", panel.lastArgs)
	}
	gotArtifactDir, _ := panel.lastArgs["_artifactDir"].(string)
	if !strings.HasSuffix(gotArtifactDir, string(filepath.Separator)+"artifacts") {
		t.Fatalf("_artifactDir = %q, want session artifact dir ending in /artifacts", gotArtifactDir)
	}
	if _, leaked := panel.lastArgs["artifactDir"]; leaked {
		t.Fatalf("caller artifactDir should be stripped: %#v", panel.lastArgs)
	}

	// When session has no ArtifactDir, caller _artifactDir/artifactDir are still stripped.
	noArtAuthority := NewAuthority()
	noArtToken, noArtVerifier, err := noArtAuthority.Issue("s-no-art")
	if err != nil {
		t.Fatal(err)
	}
	noArtSvc := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:        "s-no-art",
		ProjectID: "proj-auth",
		Metadata:  domain.SessionMetadata{BrowserCapabilityVerifier: noArtVerifier},
	}}}, panel, noArtAuthority)
	if _, _, err := noArtSvc.Execute(context.Background(), "s-no-art", noArtToken, "run", map[string]interface{}{
		"code":         "console.log(1)",
		"_artifactDir": "/tmp/spoofed",
		"artifactDir":  "/tmp/spoofed2",
	}); err != nil {
		t.Fatalf("no-artifact run failed: %v", err)
	}
	if _, leaked := panel.lastArgs["_artifactDir"]; leaked {
		t.Fatalf("caller _artifactDir should be stripped when session has none: %#v", panel.lastArgs)
	}
	if _, leaked := panel.lastArgs["artifactDir"]; leaked {
		t.Fatalf("caller artifactDir should be stripped when session has none: %#v", panel.lastArgs)
	}

	// Reset-only without code is allowed.
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"reset": true}); err != nil {
		t.Fatalf("reset-only run failed: %v", err)
	}

	// Missing code without reset fails validation.
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{}); apiErrorCode(err) != "INVALID_ARGUMENT" {
		t.Fatalf("missing code err = %v, want INVALID_ARGUMENT", err)
	}

	// Source over the limit fails here too: direct HTTP calls skip the tool's own check.
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"code": strings.Repeat("x", maxRunCodeBytes+1)}); apiErrorCode(err) != "INVALID_ARGUMENT" {
		t.Fatalf("oversized code err = %v, want INVALID_ARGUMENT", err)
	}

	// Whitespace-only title is omitted; invalid or oversized title fails validation.
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{
		"code":  "1",
		"title": "   ",
	}); err != nil {
		t.Fatalf("whitespace title failed: %v", err)
	}
	if _, present := panel.lastArgs["title"]; present {
		t.Fatalf("whitespace-only title should be omitted: %#v", panel.lastArgs)
	}
	for _, badTitle := range []interface{}{123, true, strings.Repeat("x", maxRunTitleChars+1)} {
		if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{
			"code":  "1",
			"title": badTitle,
		}); apiErrorCode(err) != "INVALID_ARGUMENT" {
			t.Fatalf("title=%v err=%v, want INVALID_ARGUMENT", badTitle, err)
		}
	}

	// Out-of-bounds timeoutMs fails validation.
	for _, bad := range []interface{}{0, -5, 120001, 12.5, "5000"} {
		if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{
			"code":      "1",
			"timeoutMs": bad,
		}); apiErrorCode(err) != "INVALID_ARGUMENT" {
			t.Fatalf("timeoutMs=%v err=%v, want INVALID_ARGUMENT", bad, err)
		}
	}

	// Older v3 runtime peer is rejected fast with BROWSER_RUNTIME_UPGRADE_REQUIRED.
	panel.status.ProtocolVersion = 3
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"code": "1"}); apiErrorCode(err) != "BROWSER_RUNTIME_UPGRADE_REQUIRED" {
		t.Fatalf("v3 peer err = %v, want BROWSER_RUNTIME_UPGRADE_REQUIRED", err)
	}
	panel.status.ProtocolVersion = browserruntime.ProtocolVersion

	// If an older peer wins the race inside Broker.Execute after the early Status()
	// check saw v4, Service.Execute still maps ErrProtocolUpgradeRequired cleanly.
	panel.execErr = browserruntime.ErrProtocolUpgradeRequired
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"code": "1"}); apiErrorCode(err) != "BROWSER_RUNTIME_UPGRADE_REQUIRED" {
		t.Fatalf("race v3 peer err = %v, want BROWSER_RUNTIME_UPGRADE_REQUIRED", err)
	}
	panel.execErr = nil

	// Chrome mode rejects run cleanly.
	if err := targets.Set("s1", TargetChrome); err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"code": "1"}); apiErrorCode(err) != "BROWSER_REPL_CHROME_UNSUPPORTED" {
		t.Fatalf("chrome mode err = %v, want BROWSER_REPL_CHROME_UNSUPPORTED", err)
	}
}

func TestServiceExecuteRunRejectsV3PeerConnectingDuringReconnectWindow(t *testing.T) {
	broker := browserruntime.New(nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()

	svc, token := newRunTestService(t, broker, "proj-1")

	// Start Service.Execute("run") while no peer is connected yet:
	// the early Status() guard sees Connected==false and enters Broker.Execute.
	errCh := make(chan error, 1)
	go func() {
		_, _, execErr := svc.Execute(ctx, "s1", token, "run", map[string]interface{}{"code": "console.log('hi')"})
		errCh <- execErr
	}()

	// Connect an older protocol-v3 desktop peer while Execute is waiting.
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)

	if err := enc.Encode(map[string]any{
		"type":    "hello",
		"version": 3,
		"client":  "desktop-old",
	}); err != nil {
		t.Fatal(err)
	}
	var ack map[string]any
	if err := dec.Decode(&ack); err != nil {
		t.Fatal(err)
	}
	if ack["type"] != "hello-ok" {
		t.Fatalf("handshake ack = %#v, want hello-ok", ack)
	}

	// Listen briefly on the v3 peer socket: it must NOT receive any "run" command.
	receivedCh := make(chan map[string]any, 1)
	go func() {
		_ = conn.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
		var msg map[string]any
		if err := dec.Decode(&msg); err == nil {
			receivedCh <- msg
		}
	}()

	select {
	case msg := <-receivedCh:
		t.Fatalf("v3 peer received frame over the wire when it should have been rejected: %#v", msg)
	case execErr := <-errCh:
		if apiErrorCode(execErr) != "BROWSER_RUNTIME_UPGRADE_REQUIRED" {
			t.Fatalf("Service.Execute(run) err = %v, want BROWSER_RUNTIME_UPGRADE_REQUIRED", execErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Service.Execute(run)")
	}
}

func TestBrowserScriptsSettingRefusesRunAndMarksOtherCommands(t *testing.T) {
	panel := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	svc, token := newRunTestService(t, panel, "proj-auth")
	enabled := false
	svc.UseScriptsSetting(func(context.Context) bool { return enabled })

	_, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"code": "1"})
	if err == nil || !strings.Contains(err.Error(), "Settings > Browser") || panel.lastAct != "" {
		t.Fatalf("run while off: err=%v forwarded=%q", err, panel.lastAct)
	}
	if _, _, err := svc.Execute(context.Background(), "s1", token, "tabs", nil); err != nil || panel.lastArgs["_scriptsOff"] != true {
		t.Fatalf("tabs while off: err=%v args=%v", err, panel.lastArgs)
	}

	enabled = true
	spoofed := map[string]interface{}{"ref": "e1", "_scriptsOff": true}
	if _, _, err := svc.Execute(context.Background(), "s1", token, "click", spoofed); err != nil {
		t.Fatal(err)
	}
	if _, sent := panel.lastArgs["_scriptsOff"]; sent || panel.lastArgs["ref"] != "e1" {
		t.Fatalf("click while on kept a caller's marker: %v", panel.lastArgs)
	}
}

type recordingSink struct{ events []ports.TelemetryEvent }

func (s *recordingSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.events = append(s.events, ev)
}
func (s *recordingSink) Close(context.Context) error { return nil }

type resultRuntime struct {
	value map[string]interface{}
	err   error
}

func (r resultRuntime) Status() browserruntime.Status { return browserruntime.Status{Connected: true} }

func (r resultRuntime) Execute(context.Context, domain.SessionID, string, map[string]interface{}) (browserruntime.Result, error) {
	return browserruntime.Result{Value: r.value}, r.err
}

func runEvent(t *testing.T, rt runtime, creator domain.SessionCreator, code string) ports.TelemetryEvent {
	t.Helper()
	svc, token := newRunTestService(t, rt, "proj")
	sink := &recordingSink{}
	svc.UseTelemetry(RunTelemetry{
		Sink: sink,
		Mode: func(context.Context) (domain.OrchestratorMode, error) { return domain.OrchestratorModeV2, nil },
		Facts: func(context.Context, domain.SessionID) (domain.SessionTelemetryFacts, error) {
			return domain.SessionTelemetryFacts{CreatedBy: creator}, nil
		},
	})
	_, _, _ = svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"title": "Checking alice", "code": code})
	_, _, _ = svc.Execute(context.Background(), "s1", token, "snapshot", nil)
	if len(sink.events) != 1 || sink.events[0].Name != "ao.browser_runs.finished" || *sink.events[0].SessionID != "s1" {
		t.Fatalf("events = %+v, want one ao.browser_runs.finished for s1", sink.events)
	}
	return sink.events[0]
}

func TestBrowserRunTelemetryReportsHowEachRunEnded(t *testing.T) {
	thrown := func(code string) resultRuntime {
		return resultRuntime{value: map[string]interface{}{"ok": false, "error": map[string]interface{}{"code": code}}}
	}
	for name, tc := range map[string]struct {
		rt            resultRuntime
		script        string
		outcome, code any
	}{
		"ok":              {resultRuntime{value: map[string]interface{}{"ok": true}}, "1", "ok", nil},
		"script threw":    {thrown("STALE_REFERENCE"), "1", "script_error", "STALE_REFERENCE"},
		"stopped partway": {thrown("BROWSER_COMMAND_CANCELED"), "1", "cancelled", nil},
		"stopped":         {resultRuntime{err: context.Canceled}, "1", "cancelled", nil},
		"no desktop":      {resultRuntime{err: browserruntime.ErrUnavailable}, "1", "failed", "BROWSER_RUNTIME_UNAVAILABLE"},
		"desktop error":   {resultRuntime{err: browserruntime.CommandError{Code: "BROWSER_ENGINE_UNAVAILABLE"}}, "1", "failed", "BROWSER_ENGINE_UNAVAILABLE"},
		"refused":         {resultRuntime{}, "", "failed", "INVALID_ARGUMENT"},
	} {
		t.Run(name, func(t *testing.T) {
			got := runEvent(t, tc.rt, domain.SessionCreatedByUser, tc.script).Payload
			if got["outcome"] != tc.outcome || got["error_code"] != tc.code || got["started_by"] != "user" || got["orchestrator_mode"] != "v2" {
				t.Fatalf("payload = %v, want %v / %v", got, tc.outcome, tc.code)
			}
		})
	}
	waited := runEvent(t, resultRuntime{value: map[string]interface{}{"ok": true, "userControl": "interrupted", "userWaitMs": 4200.0, "engineVersion": "0.5.15"}}, domain.SessionCreatedByScheduled, "1").Payload
	if waited["outcome"] != "user_control" || waited["user_wait_ms"] != int64(4200) || waited["engine_version"] != "0.5.15" || waited["started_by"] != "routine" {
		t.Fatalf("taken over payload = %v", waited)
	}
}

func TestBrowserRunTelemetryNeverCarriesTheScript(t *testing.T) {
	rt := resultRuntime{value: map[string]interface{}{
		"ok": false, "output": "alice's balance", "error": map[string]interface{}{
			"name": "alice", "code": "sk-live-hunter2", "message": "https://bank.example/alice", "stack": "stealBalance",
		},
	}}
	got := runEvent(t, rt, "alice", `const token = "sk-live-hunter2";
async function stealBalance(tab) { return await snapshot(tab); }
await openTab("https://alice:hunter2@bank.example/alice?key=" + token);
await page.getByRole("button", { name: "Alice" }).click();
await openTab("http://localhost:3000"); await stealBalance(page);`).Payload
	sent, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"hunter2", "sk-live", "bank", "alice", "http", "stealbalance", "balance", "token", "3000"} {
		if strings.Contains(strings.ToLower(string(sent)), secret) {
			t.Errorf("payload carries %q: %s", secret, sent)
		}
	}
	for key, want := range map[string]any{
		"error_code": "other", "started_by": "other", "target": "public", "script_size": "under_1kb",
		"step_open_tab": 2, "step_snapshot": 1, "step_get_by_role": 1, "step_click": 1, "step_other": 2,
	} {
		if got[key] != want {
			t.Errorf("%s = %v, want %v", key, got[key], want)
		}
	}
}
