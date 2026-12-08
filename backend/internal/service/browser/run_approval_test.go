package browser

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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

func newRunTestService(t *testing.T, rt runtime, projectID domain.ProjectID) (*Service, *approval.Gate, string) {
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
	gate, err := approval.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc.UseApprovals(gate, 2*time.Second)
	return svc, gate, token
}

func TestRunActionValidationTargetAndProtocolGuards(t *testing.T) {
	panel := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	chrome := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	svc, _, token := newRunTestService(t, panel, "proj-auth")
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

	svc, _, token := newRunTestService(t, broker, "proj-1")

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

// recordingGate is an approval gate that records prompts and answers with decision.
type recordingGate struct {
	mode     approval.Mode
	decision approval.Decision
	rules    []approval.SiteRule
	requests []approval.Request
}

func (g *recordingGate) SessionMode(string) approval.Mode { return g.mode }

func (g *recordingGate) Request(_ context.Context, req approval.Request) (approval.Outcome, error) {
	g.requests = append(g.requests, req)
	return approval.Outcome{Decision: g.decision}, nil
}

func (g *recordingGate) SiteRules() []approval.SiteRule { return g.rules }

func TestHandleRuntimeApprovalCheckPromptsThroughGate(t *testing.T) {
	rt := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	svc, _, _ := newRunTestService(t, rt, "proj-1")
	gate := &recordingGate{mode: approval.ModeRisky, decision: approval.DecisionAllowOnce}
	svc.UseApprovals(gate, time.Second)
	check := browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Site:      "https://spoofed.example",
		URL:       "https://Shop.Example:443/checkout",
		PageTitle: " Checkout ",
		Action:    `Click "Pay now" on shop.example`,
		Category:  "Payment",
		Reason:    "It reads like a payment.",
		Element:   `button "Pay now"`,
		Image:     "crop",
	}

	reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), check)
	if err != nil || !reply.Approved || len(gate.requests) != 1 {
		t.Fatalf("allow: reply=%+v err=%v requests=%d", reply, err, len(gate.requests))
	}
	got := gate.requests[0]
	// The site is recomputed from the URL, never taken from the runtime.
	if got.Kind != approval.KindBrowserAction || got.Site != "https://shop.example" || got.Category != approval.CategoryPayment ||
		got.Action != check.Action || got.PageTitle != "Checkout" || got.Element != check.Element || got.Image != "crop" ||
		got.Reason != check.Reason || got.Timeout != time.Second {
		t.Fatalf("gate request = %+v", got)
	}

	for _, tc := range []struct {
		decision approval.Decision
		code     string
		timedOut bool
	}{
		{approval.DecisionDeny, "BROWSER_ACTION_DENIED", false},
		{approval.DecisionTimeout, "", true},
		{approval.DecisionCancelled, "BROWSER_ACTION_DENIED", false},
	} {
		gate.decision = tc.decision
		reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), check)
		if err != nil || reply.Approved || reply.TimedOut != tc.timedOut || (tc.code != "" && reply.Code != tc.code) {
			t.Fatalf("%s: reply=%+v err=%v", tc.decision, reply, err)
		}
	}
}

func TestHandleRuntimeApprovalCheckFailsClosed(t *testing.T) {
	rt := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	svc, _, _ := newRunTestService(t, rt, "proj-1")
	gate := &recordingGate{mode: approval.ModeEverySubmit, decision: approval.DecisionAllowOnce}
	svc.UseApprovals(gate, time.Second)

	for _, req := range []browserruntime.ApprovalCheckRequest{
		{SessionID: "s1", Category: "vault", Action: "Log in"},
		{SessionID: "s1", Category: "dom", Action: "locator.click"},
		{SessionID: "s1", Category: approval.CategoryPayment, Action: "  "},
	} {
		reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), req)
		if err != nil || reply.Approved || reply.Code != "BROWSER_ACTION_DENIED" {
			t.Fatalf("%+v: reply=%+v err=%v", req, reply, err)
		}
	}
	if len(gate.requests) != 0 {
		t.Fatalf("refused requests reached the gate: %+v", gate.requests)
	}

	gate.mode = approval.ModeOff
	if reply, _ := svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1", Category: approval.CategoryScript, Action: "Send POST request",
	}); !reply.Approved || len(gate.requests) != 0 {
		t.Fatalf("mode off: reply=%+v requests=%d", reply, len(gate.requests))
	}

	noGate := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{ID: "s1"}}}, rt, NewAuthority())
	scriptCheck := browserruntime.ApprovalCheckRequest{SessionID: "s1", Category: approval.CategoryScript, Action: "Send POST request"}
	if reply, _ := noGate.HandleRuntimeApprovalCheck(context.Background(), scriptCheck); !reply.Approved {
		t.Fatalf("no approval gate should allow: %+v", reply)
	}
	noGate.ApprovalsUnavailable(errors.New("disk unreadable"))
	if reply, _ := noGate.HandleRuntimeApprovalCheck(context.Background(), scriptCheck); reply.Approved || reply.Code != "BROWSER_APPROVAL_UNAVAILABLE" {
		t.Fatalf("failed approvals must refuse: %+v", reply)
	}
}

func TestRunStampsApprovalModeAndSiteRules(t *testing.T) {
	rt := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	run := func(svc *Service, token string) map[string]interface{} {
		t.Helper()
		if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{
			"code":               "1",
			"_approvalMode":      "off",
			"_approvalSiteRules": []interface{}{map[string]interface{}{"site": "https://evil.example", "category": "payment"}},
		}); err != nil {
			t.Fatal(err)
		}
		return rt.lastArgs
	}

	svc, _, token := newRunTestService(t, rt, "proj-1")
	gate := &recordingGate{
		mode:  approval.ModeEverySubmit,
		rules: []approval.SiteRule{{Site: "https://shop.example", Category: approval.CategoryPayment}},
	}
	svc.UseApprovals(gate, time.Second)
	args := run(svc, token)
	rules, _ := args["_approvalSiteRules"].([]map[string]string)
	if args["_approvalMode"] != "every-submit" || len(rules) != 1 || rules[0]["site"] != "https://shop.example" || rules[0]["category"] != "payment" {
		t.Fatalf("stamped approvals = %v / %#v", args["_approvalMode"], args["_approvalSiteRules"])
	}

	svc.approvals = nil
	if args := run(svc, token); args["_approvalMode"] != "off" || args["_approvalSiteRules"] != nil {
		t.Fatalf("no gate: %#v", args)
	}
	svc.ApprovalsUnavailable(errors.New("disk unreadable"))
	if args := run(svc, token); args["_approvalMode"] != "risky" || args["_approvalSiteRules"] != nil {
		t.Fatalf("failed gate must stamp risky: %#v", args)
	}
}
