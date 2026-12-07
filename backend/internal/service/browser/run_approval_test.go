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

func TestHandleRuntimeApprovalCheckDOMFlows(t *testing.T) {
	rt := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: 4}}
	svc, gate, _ := newRunTestService(t, rt, "proj-1")

	// Benign identified click is approved immediately without requesting an image.
	reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "locator.click",
		URL:        "https://docs.example/guide",
		Identified: true,
		HasRect:    true,
		Target: &browserruntime.ApprovalCheckTarget{
			Role:    "link",
			Name:    "Next page",
			Tag:     "a",
			PageURL: "https://docs.example/guide",
		},
	})
	if err != nil || !reply.Approved || reply.NeedImage {
		t.Fatalf("benign click reply = %+v err=%v", reply, err)
	}

	// Non-activation key press passes immediately even if unidentified.
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "dom",
		Action:    "keyboard.press",
		Detail:    "Escape",
		URL:       "https://docs.example/guide",
	})
	if err != nil || !reply.Approved {
		t.Fatalf("Escape press reply = %+v err=%v", reply, err)
	}

	// Risky click without image returns NeedImage=true first, then prompts when image arrives.
	riskyReq := browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "locator.click",
		URL:        "https://shop.example/checkout",
		PageTitle:  "Checkout",
		Identified: true,
		HasRect:    true,
		Target: &browserruntime.ApprovalCheckTarget{
			Role:       "button",
			Name:       "Place order",
			Tag:        "button",
			IsSubmit:   true,
			FormMethod: "post",
			PageURL:    "https://shop.example/checkout",
			PageTitle:  "Checkout",
		},
	}
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), riskyReq)
	if err != nil || reply.Approved || !reply.NeedImage {
		t.Fatalf("first pass risky click = %+v err=%v, want NeedImage=true", reply, err)
	}

	// Second pass with crop image prompts the user; allow-site remembers the site.
	asked := answer(t, gate, approval.DecisionAllowSite)
	riskyReq.Image = "iVBORw0KGgo="
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), riskyReq)
	if err != nil || !reply.Approved {
		t.Fatalf("second pass risky click = %+v err=%v", reply, err)
	}
	pending := <-asked
	if pending.Category != approval.CategoryPayment || pending.Image != "iVBORw0KGgo=" || pending.Site != "https://shop.example" {
		t.Fatalf("unexpected pending request = %+v", pending)
	}

	// Subsequent payment click on same site skips NeedImage because site rule already covers it.
	riskyReq.Image = ""
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), riskyReq)
	if err != nil || !reply.Approved || reply.NeedImage {
		t.Fatalf("site-allowed repeat = %+v err=%v, want immediate approval without NeedImage", reply, err)
	}

	// Unidentified / failed-inspection clicks prompt under CategoryScript (never site-remembered).
	askedUnidentified := answer(t, gate, approval.DecisionDeny)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "mouse.click",
		Detail:     "(120, 48)",
		URL:        "https://app.example/dashboard",
		Identified: false,
	})
	if err != nil || reply.Approved || reply.NeedImage || reply.Code != "BROWSER_ACTION_DENIED" {
		t.Fatalf("unidentified mouse.click reply = %+v err=%v, want denied", reply, err)
	}
	if p := <-askedUnidentified; p.Category != approval.CategoryScript || !strings.Contains(p.Action, "(120, 48)") || p.Reason == "" {
		t.Fatalf("unidentified mouse.click prompt = %+v", p)
	}

	// Inspected unreadable elements (e.g. <canvas>) request a crop first, prompt under
	// CategoryUnidentified, and may be remembered per site without covering failed/partial reads.
	canvasReq := browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "mouse.click",
		Detail:     "(300, 200)",
		URL:        "https://tickets.example/seats",
		Identified: false,
		HasRect:    true,
		Target: &browserruntime.ApprovalCheckTarget{
			Tag:     "canvas",
			PageURL: "https://tickets.example/seats",
		},
	}
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), canvasReq)
	if err != nil || reply.Approved || !reply.NeedImage {
		t.Fatalf("first pass canvas click = %+v err=%v, want NeedImage=true", reply, err)
	}
	askedCanvas := answer(t, gate, approval.DecisionAllowSite)
	canvasReq.Image = "iVBORw0KGgo="
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), canvasReq)
	if err != nil || !reply.Approved {
		t.Fatalf("second pass canvas click = %+v err=%v, want approved", reply, err)
	}
	if p := <-askedCanvas; p.Category != approval.CategoryUnidentified || p.Site != "https://tickets.example" || !strings.Contains(p.Action, "(300, 200)") {
		t.Fatalf("canvas click prompt = %+v", p)
	}
	// Repeat canvas click on the same site runs under the CategoryUnidentified rule without NeedImage.
	canvasReq.Image = ""
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), canvasReq)
	if err != nil || !reply.Approved || reply.NeedImage {
		t.Fatalf("site-allowed canvas repeat = %+v err=%v, want immediate approval without NeedImage", reply, err)
	}
	// A failed read on the same site is NOT covered by the CategoryUnidentified rule: it still prompts as CategoryScript.
	askedFailedSameSite := answer(t, gate, approval.DecisionDeny)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "mouse.click",
		Detail:     "(300, 200)",
		URL:        "https://tickets.example/seats",
		Identified: false,
	})
	if err != nil || reply.Approved || reply.Code != "BROWSER_ACTION_DENIED" {
		t.Fatalf("failed read on canvas-allowed site = %+v err=%v, want denied", reply, err)
	}
	if p := <-askedFailedSameSite; p.Category != approval.CategoryScript {
		t.Fatalf("failed read on canvas-allowed site prompt = %+v, want CategoryScript", p)
	}

	// Partial reads prompt under CategoryScript even when the visible button looks benign.
	askedPartial := answer(t, gate, approval.DecisionDeny)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "locator.click",
		URL:        "https://app.example/dashboard",
		Identified: true,
		Partial:    true,
		Target: &browserruntime.ApprovalCheckTarget{
			Role:    "button",
			Name:    "Show details",
			Tag:     "button",
			PageURL: "https://app.example/dashboard",
		},
	})
	if err != nil || reply.Approved || reply.Code != "BROWSER_ACTION_DENIED" {
		t.Fatalf("partial neutral click reply = %+v err=%v, want denied", reply, err)
	}
	if p := <-askedPartial; p.Category != approval.CategoryScript || p.Reason == "" {
		t.Fatalf("partial neutral click prompt = %+v", p)
	}

	// Unknown DOM actions fail closed (denied without prompting) instead of falling through to Classify.
	for _, unknownAction := range []string{"mouse.down", "dispatchEvent", ""} {
		reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
			SessionID:  "s1",
			Category:   "dom",
			Action:     unknownAction,
			URL:        "https://app.example/dashboard",
			Identified: true,
			Target: &browserruntime.ApprovalCheckTarget{
				Role:    "button",
				Name:    "Next page",
				Tag:     "button",
				PageURL: "https://app.example/dashboard",
			},
		})
		if err != nil || reply.Approved || reply.NeedImage || reply.Code != "BROWSER_ACTION_DENIED" {
			t.Fatalf("unknown DOM action %q reply = %+v err=%v, want BROWSER_ACTION_DENIED", unknownAction, reply, err)
		}
		if len(gate.Pending()) != 0 {
			t.Fatalf("unknown DOM action %q unexpectedly opened approval prompt", unknownAction)
		}
	}

	// Coordinate mouse.click landing on an identified risky button STILL prompts under its true category.
	askedMousePay := answer(t, gate, approval.DecisionDeny)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "mouse.click",
		Detail:     "(120, 48)",
		URL:        "https://billing.example/checkout",
		PageTitle:  "Billing",
		Identified: true,
		Target: &browserruntime.ApprovalCheckTarget{
			Role:    "button",
			Name:    "Place order",
			Tag:     "button",
			PageURL: "https://billing.example/checkout",
		},
	})
	if err != nil || reply.Approved || reply.Code != "BROWSER_ACTION_DENIED" {
		t.Fatalf("denied risky mouse.click = %+v err=%v", reply, err)
	}
	pendingMouse := <-askedMousePay
	if pendingMouse.Category != approval.CategoryPayment || !strings.Contains(pendingMouse.Action, "Place order") {
		t.Fatalf("risky mouse.click prompt = %+v", pendingMouse)
	}

	// locator.tap / tap normalizes to click: benign tap passes, risky taps (delete/send/publish/security) prompt.
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "locator.tap",
		URL:        "https://docs.example/guide",
		Identified: true,
		Target: &browserruntime.ApprovalCheckTarget{
			Role:    "link",
			Name:    "Next page",
			Tag:     "a",
			PageURL: "https://docs.example/guide",
		},
	})
	if err != nil || !reply.Approved {
		t.Fatalf("benign locator.tap = %+v err=%v", reply, err)
	}
	for _, tc := range []struct {
		action  string
		name    string
		wantCat string
		pageURL string
	}{
		{"locator.tap", "Delete project", approval.CategoryDelete, "https://app.example/settings"},
		{"tap", "Send message", approval.CategoryMessage, "https://mail.example/compose"},
		{"locator.click", "Publish post", approval.CategoryPublish, "https://blog.example/edit"},
		{"locator.click", "Change password", approval.CategorySecurity, "https://acct.example/security"},
	} {
		askedRisk := answer(t, gate, approval.DecisionAllowOnce)
		reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
			SessionID:  "s1",
			Category:   "dom",
			Action:     tc.action,
			URL:        tc.pageURL,
			Identified: true,
			Target: &browserruntime.ApprovalCheckTarget{
				Role:    "button",
				Name:    tc.name,
				Tag:     "button",
				PageURL: tc.pageURL,
			},
		})
		if err != nil || !reply.Approved {
			t.Fatalf("%s (%s) = %+v err=%v", tc.action, tc.name, reply, err)
		}
		if p := <-askedRisk; p.Category != tc.wantCat {
			t.Fatalf("%s (%s) category = %q, want %q (pending=%+v)", tc.action, tc.name, p.Category, tc.wantCat, p)
		}
	}

	// setInputFiles always prompts under CategoryScript.
	askedFile := answer(t, gate, approval.DecisionAllowOnce)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID:  "s1",
		Category:   "dom",
		Action:     "locator.setInputFiles",
		URL:        "https://app.example/upload",
		Identified: true,
		Target: &browserruntime.ApprovalCheckTarget{
			Role:    "textbox",
			Name:    "Resume",
			Tag:     "input",
			PageURL: "https://app.example/upload",
		},
	})
	if err != nil || !reply.Approved {
		t.Fatalf("setInputFiles = %+v err=%v", reply, err)
	}
	if p := <-askedFile; p.Category != approval.CategoryScript || !strings.Contains(p.Action, "Attach local files") {
		t.Fatalf("setInputFiles pending = %+v", p)
	}
}

func TestHandleRuntimeApprovalCheckDialogScriptAndModeOff(t *testing.T) {
	rt := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: 4}}
	svc, gate, _ := newRunTestService(t, rt, "proj-1")

	// Alert dialog passes without asking; confirm dialog prompts.
	reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "dialog",
		Action:    "dialog.accept",
		URL:       "https://app.example/items",
		Dialog:    &browserruntime.ApprovalCheckDialog{Kind: "alert", Message: "Saved"},
	})
	if err != nil || !reply.Approved {
		t.Fatalf("alert dialog = %+v err=%v", reply, err)
	}

	askedDialog := answer(t, gate, approval.DecisionAllowOnce)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "dialog",
		Action:    "dialog.accept",
		URL:       "https://app.example/items",
		PageTitle: "Items",
		Dialog:    &browserruntime.ApprovalCheckDialog{Kind: "confirm", Message: "Delete this item permanently?"},
	})
	if err != nil || !reply.Approved {
		t.Fatalf("confirm dialog = %+v err=%v", reply, err)
	}
	pendingDialog := <-askedDialog
	if pendingDialog.Category != approval.CategoryDelete || !strings.Contains(pendingDialog.Action, "app.example") {
		t.Fatalf("dialog pending = %+v", pendingDialog)
	}

	// GET fetch passes immediately; POST fetch prompts under CategoryScript.
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "script",
		Action:    "fetch",
		Method:    "GET",
		URL:       "https://api.example/v1/items",
	})
	if err != nil || !reply.Approved {
		t.Fatalf("GET fetch = %+v err=%v", reply, err)
	}

	askedFetch := answer(t, gate, approval.DecisionAllowOnce)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "script",
		Action:    "fetch",
		Method:    "POST",
		URL:       "https://api.example/v1/items",
	})
	if err != nil || !reply.Approved {
		t.Fatalf("POST fetch = %+v err=%v", reply, err)
	}
	pendingFetch := <-askedFetch
	if pendingFetch.Category != approval.CategoryScript || !strings.Contains(pendingFetch.Action, "POST") || pendingFetch.Site != "https://api.example" {
		t.Fatalf("POST fetch pending = %+v", pendingFetch)
	}

	// JS evaluation actions (page.evaluate, frame.evaluate, evaluateInFrame,
	// locator.evaluate, locator.evaluateAll, waitForFunction) pass without prompting
	// in BOTH risky and every-submit modes.
	for _, mode := range []approval.Mode{approval.ModeRisky, approval.ModeEverySubmit} {
		if err := gate.SetSessionMode("s1", mode); err != nil {
			t.Fatal(err)
		}
		for _, evalAction := range []string{
			"page.evaluate",
			"frame.evaluate",
			"page.evaluateInFrame",
			"locator.evaluate",
			"locator.evaluateAll",
			"page.waitForFunction",
		} {
			reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
				SessionID: "s1",
				Category:  "script",
				Action:    evalAction,
				URL:       "https://app.example/dashboard",
			})
			if err != nil || !reply.Approved {
				t.Fatalf("mode=%s %s = %+v err=%v, want Approved=true", mode, evalAction, reply, err)
			}
		}
	}

	// Non-GET fetch still prompts in every-submit mode.
	askedDeleteFetch := answer(t, gate, approval.DecisionDeny)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "script",
		Action:    "fetch",
		Method:    "DELETE",
		URL:       "https://api.example/v1/items/9",
	})
	if err != nil || reply.Approved || reply.Code != "BROWSER_ACTION_DENIED" {
		t.Fatalf("denied DELETE fetch = %+v err=%v", reply, err)
	}
	if p := <-askedDeleteFetch; p.Category != approval.CategoryScript || !strings.Contains(p.Action, "DELETE") {
		t.Fatalf("DELETE fetch pending = %+v", p)
	}

	// ModeOff bypasses DOM, dialog, and non-GET fetch prompts.
	if err := gate.SetSessionMode("s1", approval.ModeOff); err != nil {
		t.Fatal(err)
	}
	for _, req := range []browserruntime.ApprovalCheckRequest{
		{SessionID: "s1", Category: "dom", Action: "locator.click", URL: "https://shop.example", Identified: true, Target: &browserruntime.ApprovalCheckTarget{Role: "button", Name: "Place order", PageURL: "https://shop.example"}},
		{SessionID: "s1", Category: "dialog", Action: "dialog.accept", Dialog: &browserruntime.ApprovalCheckDialog{Kind: "confirm", Message: "Delete?"}},
		{SessionID: "s1", Category: "script", Action: "fetch", Method: "POST", URL: "https://api.example/v1/orders"},
	} {
		reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), req)
		if err != nil || !reply.Approved {
			t.Fatalf("ModeOff %s = %+v err=%v", req.Category, reply, err)
		}
	}
}

func TestHandleRuntimeApprovalCheckVaultAndUnavailable(t *testing.T) {
	rt := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: 4}}
	svc, gate, _ := newRunTestService(t, rt, "proj-real")

	// Ambiguous candidates return approved with candidates list and authoritative projectId.
	reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.login",
		Vault: &browserruntime.ApprovalCheckVault{
			Action: "login",
			Description: map[string]interface{}{
				"origin": "https://app.example",
				"candidates": []interface{}{
					map[string]interface{}{"id": "cred-1", "label": "Work"},
					map[string]interface{}{"id": "cred-2", "label": "Personal"},
				},
			},
		},
	})
	if err != nil || !reply.Approved || reply.Vault == nil || len(reply.Vault.Candidates) != 2 || reply.Vault.ProjectID != "proj-real" {
		t.Fatalf("vault candidates reply = %+v err=%v", reply, err)
	}

	// No match returns BROWSER_VAULT_NO_MATCH.
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.login",
		Vault: &browserruntime.ApprovalCheckVault{
			Action:      "login",
			Description: map[string]interface{}{"origin": "https://empty.example"},
		},
	})
	if err != nil || reply.Approved || reply.Code != "BROWSER_VAULT_NO_MATCH" {
		t.Fatalf("vault no match reply = %+v err=%v", reply, err)
	}

	// Loopback origin forces empty site (never offers "always allow") and uses KindSavedLogin.
	askedLoopback := answer(t, gate, approval.DecisionAllowOnce)
	reply, err = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.fillSecret",
		Vault: &browserruntime.ApprovalCheckVault{
			Action: "fill-secret",
			Field:  "password",
			Description: map[string]interface{}{
				"origin":    "http://127.0.0.1:3000",
				"pageUrl":   "http://127.0.0.1:3000/login",
				"pageTitle": "Local Login",
				"item": map[string]interface{}{
					"id":       "cred-local-1",
					"label":    "Dev Admin",
					"username": "admin@local",
				},
			},
		},
	})
	if err != nil || !reply.Approved || reply.Vault == nil {
		t.Fatalf("vault loopback reply = %+v err=%v", reply, err)
	}
	if reply.Vault.ApprovedOrigin != "http://127.0.0.1:3000" || reply.Vault.ItemID != "cred-local-1" || reply.Vault.ProjectID != "proj-real" {
		t.Fatalf("vault reply payload = %+v", reply.Vault)
	}
	pendingLoopback := <-askedLoopback
	if pendingLoopback.Kind != approval.KindSavedLogin || pendingLoopback.Category != approval.CategoryCredential || pendingLoopback.Site != "" {
		t.Fatalf("loopback vault pending = %+v, want KindSavedLogin + empty Site", pendingLoopback)
	}

	// Service with failed approval store refuses gated mid-script DOM and non-GET fetch checks,
	// while still allowing ungated page.evaluate.
	broken := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{ID: "s1"}}}, rt, NewAuthority())
	broken.ApprovalsUnavailable(errors.New("disk unreadable"))
	reply, err = broken.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "script",
		Action:    "page.evaluate",
		URL:       "https://app.example",
	})
	if err != nil || !reply.Approved {
		t.Fatalf("broken approvals ungated page.evaluate = %+v err=%v, want Approved=true", reply, err)
	}
	reply, err = broken.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "script",
		Action:    "fetch",
		Method:    "POST",
		URL:       "https://api.example/orders",
	})
	if err != nil || reply.Approved || reply.Code != "BROWSER_APPROVAL_UNAVAILABLE" {
		t.Fatalf("broken approvals POST fetch reply = %+v err=%v", reply, err)
	}
}

type forbiddenApprovalGate struct {
	t *testing.T
}

func (g forbiddenApprovalGate) SessionMode(string) approval.Mode {
	return approval.ModeEverySubmit
}

func (g forbiddenApprovalGate) Request(_ context.Context, req approval.Request) (approval.Outcome, error) {
	g.t.Helper()
	g.t.Fatalf("unexpected approval prompt while approvals are disabled: %+v", req)
	return approval.Outcome{Decision: approval.DecisionDeny}, nil
}

func TestDisableApprovalsBypassesAllTriggers(t *testing.T) {
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	sessions := fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:        "s1",
		ProjectID: "proj-disabled",
		Metadata:  domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}

	rt := &vaultRuntime{describe: describedDemo()}
	remote := &fakeRemote{}
	svc := New(sessions, rt, authority)
	svc.UseApprovals(forbiddenApprovalGate{t: t}, time.Second)
	svc.UseRemoteBrowser(remote)
	svc.DisableApprovals()

	// 1. DOM preflight bypasses describe and approval gate.
	if _, _, err := svc.Execute(context.Background(), "s1", token, "click", map[string]interface{}{"ref": "e9"}); err != nil {
		t.Fatalf("disabled DOM click err = %v", err)
	}
	for _, call := range rt.calls {
		if call == describeAction {
			t.Fatalf("expected DOM preflight to skip describe when approvals are disabled, got calls %v", rt.calls)
		}
	}

	// 2. Dialog preflight bypasses dialog status read and approval gate.
	rt.calls = nil
	if _, _, err := svc.Execute(context.Background(), "s1", token, "dialog", map[string]interface{}{"operation": "accept"}); err != nil {
		t.Fatalf("disabled dialog accept err = %v", err)
	}
	if len(rt.calls) != 1 || rt.calls[0] != "dialog" {
		t.Fatalf("disabled dialog calls = %v, want single direct dialog dispatch", rt.calls)
	}

	// 3. Remote preflight bypasses describe and approval gate even for eval.
	if _, err := svc.ExecuteRemote(context.Background(), "s1", token, []string{"eval", "document.forms[0].submit()"}, nil); err != nil {
		t.Fatalf("disabled ExecuteRemote eval err = %v", err)
	}
	if len(remote.forwarded) != 1 || remote.forwarded[0][0] != "eval" {
		t.Fatalf("remote forwarded = %v, want single eval command", remote.forwarded)
	}

	// 4. HandleRuntimeApprovalCheck approves DOM, dialog, and script immediately (no NeedImage, no Request).
	for _, req := range []browserruntime.ApprovalCheckRequest{
		{
			SessionID:  "s1",
			Category:   "dom",
			Action:     "locator.click",
			URL:        "https://shop.example/checkout",
			Identified: true,
			HasRect:    true,
			Target: &browserruntime.ApprovalCheckTarget{
				Role:           "button",
				Name:           "Pay $99",
				IsSubmit:       true,
				FormHasPayment: true,
				PageURL:        "https://shop.example/checkout",
			},
		},
		{
			SessionID: "s1",
			Category:  "dialog",
			Action:    "page.dialog",
			URL:       "https://app.example/settings",
			Dialog:    &browserruntime.ApprovalCheckDialog{Kind: "confirm", Message: "Delete workspace?"},
		},
		{
			SessionID: "s1",
			Category:  "script",
			Action:    "page.evaluate",
			URL:       "https://app.example/dashboard",
		},
	} {
		reply, err := svc.HandleRuntimeApprovalCheck(context.Background(), req)
		if err != nil || !reply.Approved || reply.NeedImage {
			t.Fatalf("disabled runtime check (%s) = %+v err=%v, want Approved=true NeedImage=false", req.Category, reply, err)
		}
	}

	// 5. Vault credentialPreflight and HandleRuntimeApprovalCheck work with approvals == nil + ApprovalsUnavailable,
	//    skipping approval prompts while keeping session/description/candidates/no-match checks and stamping intact.
	noGateRT := &vaultRuntime{describe: describedDemo()}
	noGateRemote := &fakeRemote{}
	noGateSvc := New(sessions, noGateRT, authority)
	noGateSvc.ApprovalsUnavailable(errors.New("disk unreadable"))
	noGateSvc.UseRemoteBrowser(noGateRemote)
	noGateSvc.DisableApprovals()

	// 5a. Remote and runtime script still succeed without a loaded approval gate.
	if _, err := noGateSvc.ExecuteRemote(context.Background(), "s1", token, []string{"eval", "1+1"}, nil); err != nil {
		t.Fatalf("no-gate disabled ExecuteRemote err = %v", err)
	}
	scriptReply, err := noGateSvc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "script",
		Action:    "page.evaluate",
		URL:       "https://app.example",
	})
	if err != nil || !scriptReply.Approved {
		t.Fatalf("no-gate disabled script reply = %+v err=%v", scriptReply, err)
	}

	// 5b. Direct vault login stamps approvedOrigin, itemId, and projectId without prompting.
	if _, _, err := noGateSvc.Execute(context.Background(), "s1", token, "login", map[string]interface{}{"approvedOrigin": "https://spoof.example"}); err != nil {
		t.Fatalf("disabled vault login err = %v", err)
	}
	if noGateRT.last["approvedOrigin"] != "https://app.example.test" || noGateRT.last["itemId"] != "i1" || noGateRT.last["projectId"] != "proj-disabled" {
		t.Fatalf("disabled vault login stamped args = %#v", noGateRT.last)
	}

	// 5c. Direct vault candidates and no-match checks stay intact.
	noGateRT.describe = map[string]interface{}{
		"origin":     "https://app.example.test",
		"candidates": []interface{}{map[string]interface{}{"id": "i1"}, map[string]interface{}{"id": "i2"}},
	}
	noGateRT.last = nil
	res, _, err := noGateSvc.Execute(context.Background(), "s1", token, "login", nil)
	if err != nil || noGateRT.last != nil {
		t.Fatalf("disabled vault candidates: err=%v dispatched=%v", err, noGateRT.last)
	}
	if val, _ := res.Value.(map[string]interface{}); len(val["candidates"].([]interface{})) != 2 {
		t.Fatalf("disabled vault candidates result = %#v", res.Value)
	}
	noGateRT.describe = map[string]interface{}{"origin": "https://empty.example"}
	if _, _, err := noGateSvc.Execute(context.Background(), "s1", token, "login", nil); apiErrorCode(err) != "BROWSER_VAULT_NO_MATCH" {
		t.Fatalf("disabled vault no-match err = %v, want BROWSER_VAULT_NO_MATCH", err)
	}

	// 5d. Runtime vault approval check returns Approved + stamped Vault reply without prompting.
	vaultReply, err := noGateSvc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.login",
		Vault: &browserruntime.ApprovalCheckVault{
			Action:      "login",
			Description: describedDemo(),
		},
	})
	if err != nil || !vaultReply.Approved || vaultReply.Vault == nil {
		t.Fatalf("disabled runtime vault reply = %+v err=%v", vaultReply, err)
	}
	if vaultReply.Vault.ApprovedOrigin != "https://app.example.test" ||
		vaultReply.Vault.Origin != "https://app.example.test" ||
		vaultReply.Vault.ItemID != "i1" ||
		vaultReply.Vault.ProjectID != "proj-disabled" {
		t.Fatalf("disabled runtime vault payload = %+v", vaultReply.Vault)
	}

	// 5e. Runtime vault still enforces candidates, no-match, missing description, and terminated session.
	candReply, err := noGateSvc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.login",
		Vault: &browserruntime.ApprovalCheckVault{
			Action: "login",
			Description: map[string]interface{}{
				"origin":     "https://app.example.test",
				"candidates": []interface{}{map[string]interface{}{"id": "i1"}, map[string]interface{}{"id": "i2"}},
			},
		},
	})
	if err != nil || !candReply.Approved || candReply.Vault == nil || len(candReply.Vault.Candidates) != 2 || candReply.Vault.ProjectID != "proj-disabled" {
		t.Fatalf("disabled runtime vault candidates = %+v err=%v", candReply, err)
	}

	noMatchReply, err := noGateSvc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.login",
		Vault: &browserruntime.ApprovalCheckVault{
			Action:      "login",
			Description: map[string]interface{}{"origin": "https://empty.example"},
		},
	})
	if err != nil || noMatchReply.Approved || noMatchReply.Code != "BROWSER_VAULT_NO_MATCH" {
		t.Fatalf("disabled runtime vault no-match = %+v err=%v", noMatchReply, err)
	}

	missingDescReply, err := noGateSvc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.login",
		Vault:     &browserruntime.ApprovalCheckVault{Action: "login"},
	})
	if err != nil || missingDescReply.Approved || missingDescReply.Code != "BROWSER_VAULT_UNAVAILABLE" {
		t.Fatalf("disabled runtime vault missing description = %+v err=%v", missingDescReply, err)
	}

	terminatedSvc := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:           "s1",
		IsTerminated: true,
	}}}, noGateRT, authority)
	terminatedSvc.DisableApprovals()
	termReply, err := terminatedSvc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{
		SessionID: "s1",
		Category:  "vault",
		Action:    "vault.login",
		Vault: &browserruntime.ApprovalCheckVault{
			Action:      "login",
			Description: describedDemo(),
		},
	})
	if err != nil || termReply.Approved || termReply.Code != "SESSION_TERMINATED" {
		t.Fatalf("disabled runtime vault terminated session = %+v err=%v", termReply, err)
	}
}
