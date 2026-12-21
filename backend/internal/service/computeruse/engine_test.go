package computeruse

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type fakeExecutor struct {
	mu       sync.Mutex
	windows  []WindowInfo
	captured CapturedWindow
	executed []Command
	launched []string
}

func (f *fakeExecutor) ListWindows(_ context.Context, _, _ string) ([]WindowInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]WindowInfo(nil), f.windows...), nil
}

func (f *fakeExecutor) LaunchApp(_ context.Context, _, _, app string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.launched = append(f.launched, app)
	return nil
}

func (f *fakeExecutor) CaptureWindow(_ context.Context, _, _ string, win WindowBinding) (CapturedWindow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.captured
	if out.Window.PID == 0 {
		out.Window = win
	}
	if out.Window.Geometry.Width == 0 {
		out.Window.Geometry = WindowGeometry{Width: 800, Height: 600}
	}
	return out, nil
}

func (f *fakeExecutor) ExecuteCommand(_ context.Context, _, _ string, _ WindowBinding, cmd Command, dryRun bool) (ExecutionOutcome, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !dryRun {
		f.executed = append(f.executed, cmd)
	}
	return ExecutionOutcome{OK: true, Summary: cmd.RedactedSummary(), DispatchMS: 4}, nil
}

type fakeVisionProvider struct {
	mu      sync.Mutex
	replies [][]string
	calls   int
	blockCh chan struct{}
}

func (p *fakeVisionProvider) Name() string { return "fake:vision" }

func (p *fakeVisionProvider) Plan(ctx context.Context, req VisionRequest, onDelta func(string) bool) (VisionResponse, error) {
	p.mu.Lock()
	idx := p.calls
	p.calls++
	var chunks []string
	if idx < len(p.replies) {
		chunks = p.replies[idx]
	}
	block := p.blockCh
	p.mu.Unlock()

	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			return VisionResponse{}, ctx.Err()
		}
	}

	var b strings.Builder
	first := time.Now()
	for _, chunk := range chunks {
		b.WriteString(chunk)
		if req.Streaming && onDelta != nil {
			if !onDelta(chunk) {
				break
			}
		}
	}
	return VisionResponse{
		Text:         b.String(),
		InputTokens:  120,
		OutputTokens: 18,
		Model:        "fake-vision",
		FirstTokenAt: first,
		DoneAt:       time.Now(),
	}, nil
}

func TestStreamingParserNeverExecutesFragmentsAndDispatchesEarly(t *testing.T) {
	geom := WindowGeometry{Width: 800, Height: 600}
	parser := NewStreamingCommandParser(geom)

	if _, ok, _ := parser.Push("cli"); ok {
		t.Fatal("dispatched on partial verb fragment")
	}
	if _, ok, _ := parser.Push("ck 120 240"); ok {
		t.Fatal("dispatched before newline completed line")
	}
	cmd, ok, err := parser.Push("\nextra ignored trailing explanation")
	if err != nil || !ok {
		t.Fatalf("Push(newline) = (%+v, %v, %v), want parsed command", cmd, ok, err)
	}
	if cmd.Action != "click" || *cmd.X != 120 || *cmd.Y != 240 {
		t.Fatalf("parsed cmd = %+v", cmd)
	}

	// Out-of-bounds coordinates must not dispatch.
	oob := NewStreamingCommandParser(geom)
	if _, ok, _ := oob.Push("click 9999 20\n"); ok {
		t.Fatal("dispatched out-of-bounds click")
	}

	// Balanced JSON dispatches immediately without waiting for stream end.
	jp := NewStreamingCommandParser(geom)
	if _, ok, _ := jp.Push(`{"action":"press","keys":["cmd"`); ok {
		t.Fatal("dispatched incomplete JSON")
	}
	jcmd, ok, _ := jp.Push(`,"s"]} trailing`)
	if !ok || jcmd.Action != "press" || len(jcmd.Keys) != 2 || jcmd.Keys[0] != "cmd" || jcmd.Keys[1] != "s" {
		t.Fatalf("json cmd = (%+v, %v)", jcmd, ok)
	}
}

func TestLocalShortcutsMatchExactCommandsAndSkipTasks(t *testing.T) {
	geom := WindowGeometry{Width: 1000, Height: 800}
	now := time.Now()

	cmd, ok := MatchLocalShortcut("please scroll down 4 notches", geom, nil, nil, now, "darwin")
	if !ok || cmd.Action != "scroll" || cmd.DY != 480 || cmd.Source != "local_shortcut" {
		t.Fatalf("scroll shortcut = (%+v, %v)", cmd, ok)
	}

	cmd, ok = MatchLocalShortcut("zoom in", geom, nil, nil, now, "darwin")
	if !ok || cmd.Action != "press" || strings.Join(cmd.Keys, "+") != "cmd+=" {
		t.Fatalf("zoom darwin = (%+v, %v)", cmd, ok)
	}
	cmd, ok = MatchLocalShortcut("zoom in", geom, nil, nil, now, "linux")
	if !ok || cmd.Action != "press" || strings.Join(cmd.Keys, "+") != "control+=" {
		t.Fatalf("zoom linux = (%+v, %v)", cmd, ok)
	}

	cmd, ok = MatchLocalShortcut("open Safari", geom, nil, nil, now, "darwin")
	if !ok || cmd.Action != "open" || cmd.App != "Safari" {
		t.Fatalf("open shortcut = (%+v, %v)", cmd, ok)
	}

	// Multi-step phrases must route to the vision model, never local shortcuts.
	for _, task := range []string{
		"open the settings and turn on dark mode",
		"type a reply to Anna",
		"click the submit button",
	} {
		if _, matched := MatchLocalShortcut(task, geom, nil, nil, now, "darwin"); matched {
			t.Fatalf("task phrase %q unexpectedly matched local shortcut", task)
		}
	}
}

func TestGatewayCoalescingStaleRejectionAndDuplicateSuppression(t *testing.T) {
	win := WindowBinding{PID: 42, WindowID: 99, Geometry: WindowGeometry{Width: 800, Height: 600}}
	gs := newGatewaySession("run-1", "ao-1", "click save", win)

	// Revision 1 starts immediately.
	startNow, accepted, _ := gs.SubmitObservation(FrameObservation{Revision: 1, Window: win, ImageBytes: []byte("frame-1"), Goal: "click save"})
	if !startNow || !accepted {
		t.Fatalf("rev 1: startNow=%v accepted=%v", startNow, accepted)
	}

	// Cursor-only update is ignored.
	if _, accepted, reason := gs.SubmitObservation(FrameObservation{Revision: 2, Window: win, ImageBytes: []byte("frame-2"), CursorOnly: true}); accepted || reason != "cursor_only" {
		t.Fatalf("cursor-only: accepted=%v reason=%q", accepted, reason)
	}

	// Revisions 2 and 3 arrive while 1 is active: only newest (3) is kept.
	if start, acc, _ := gs.SubmitObservation(FrameObservation{Revision: 2, Window: win, ImageBytes: []byte("frame-2"), Goal: "click save"}); start || !acc {
		t.Fatalf("rev 2 queued: start=%v acc=%v", start, acc)
	}
	if start, acc, _ := gs.SubmitObservation(FrameObservation{Revision: 3, Window: win, ImageBytes: []byte("frame-3"), Goal: "click save"}); start || !acc {
		t.Fatalf("rev 3 replaces pending: start=%v acc=%v", start, acc)
	}

	// Revision 1 finishes -> rejected as stale, revision 3 handed back next.
	fresh, next := gs.FinishActive(1)
	if fresh || next == nil || next.Revision != 3 {
		t.Fatalf("FinishActive(1) = (fresh=%v, next=%+v), want stale + rev 3", fresh, next)
	}

	// Revision 3 finishes fresh.
	fresh, next = gs.FinishActive(3)
	if !fresh || next != nil {
		t.Fatalf("FinishActive(3) = (fresh=%v, next=%+v), want fresh", fresh, next)
	}

	// Stale command revision rejected; valid revision accepted once, duplicate ID rejected.
	staleCmd := Command{ID: "cmd-a", Action: "click", X: intPtr(10), Y: intPtr(10), Revision: 2, PID: 42, WindowID: 99}
	if ok, code := gs.ValidateDispatch(staleCmd); ok || code != "stale_rejected" {
		t.Fatalf("stale dispatch = (%v, %q)", ok, code)
	}
	freshCmd := Command{ID: "cmd-b", Action: "click", X: intPtr(10), Y: intPtr(10), Revision: 3, PID: 42, WindowID: 99}
	if ok, code := gs.ValidateDispatch(freshCmd); !ok || code != "" {
		t.Fatalf("fresh dispatch = (%v, %q)", ok, code)
	}
	if ok, code := gs.ValidateDispatch(freshCmd); ok || code != "duplicate_rejected" {
		t.Fatalf("duplicate dispatch = (%v, %q)", ok, code)
	}
}

func TestRunTaskStreamingSafetyAndEmergencyStop(t *testing.T) {
	svc := newTestService(t, &fakeDriver{daemonUp: true}, "darwin")
	exec := &fakeExecutor{
		windows: []WindowInfo{{PID: 7, WindowID: 11, App: "Notes", Title: "Draft", Geometry: WindowGeometry{Width: 800, Height: 600}}},
		captured: CapturedWindow{
			Window:     WindowBinding{PID: 7, WindowID: 11, App: "Notes", Title: "Draft", Geometry: WindowGeometry{Width: 800, Height: 600}},
			ImageBytes: []byte("img-bytes"),
			MimeType:   "image/png",
		},
	}
	provider := &fakeVisionProvider{
		replies: [][]string{
			{"click ", "100 200\n", "ignored extra tokens"},
			{"done \"Clicked button\"\n"},
		},
	}
	svc.executorOverride = exec
	svc.visionProviderOverride = provider

	res, err := svc.RunTask(context.Background(), TaskRequest{
		Goal:      "Click the New Note button",
		App:       "Notes",
		SessionID: "ao-task-1",
	})
	if err != nil {
		t.Fatalf("RunTask: %v", err)
	}
	if res.Status != "completed" || len(res.Steps) != 2 || len(exec.executed) != 1 {
		t.Fatalf("res = %+v, executed = %+v", res, exec.executed)
	}
	if exec.executed[0].Action != "click" || *exec.executed[0].X != 100 || *exec.executed[0].Y != 200 {
		t.Fatalf("executed[0] = %+v", exec.executed[0])
	}

	// Safety stop-condition blocks credential entry and never leaks typed text in metrics.
	provider.mu.Lock()
	provider.calls = 0
	provider.replies = [][]string{
		{`type "super-secret-password-123"` + "\n"},
	}
	provider.mu.Unlock()
	exec.executed = nil

	blocked, err := svc.RunTask(context.Background(), TaskRequest{
		Goal:      "Enter my password into the login field",
		PID:       7,
		WindowID:  11,
		SessionID: "ao-task-1",
	})
	if err != nil {
		t.Fatalf("RunTask(safety): %v", err)
	}
	if blocked.Status != "safety_blocked" || len(exec.executed) != 0 {
		t.Fatalf("blocked = %+v, executed = %+v", blocked, exec.executed)
	}

	summary, _ := svc.Metrics(context.Background())
	encodedMetrics, _ := json.Marshal(summary)
	if strings.Contains(string(encodedMetrics), "super-secret-password-123") {
		t.Fatalf("metrics leaked typed text: %s", encodedMetrics)
	}
	if summary.SafetyBlocked == 0 {
		t.Fatalf("expected safetyBlocked > 0, got %+v", summary)
	}

	// Emergency stop cancels an in-flight model call immediately.
	provider.mu.Lock()
	provider.calls = 0
	provider.replies = [][]string{{"click 10 10\n"}}
	provider.blockCh = make(chan struct{})
	provider.mu.Unlock()

	done := make(chan TaskResult, 1)
	go func() {
		r, _ := svc.RunTask(context.Background(), TaskRequest{
			Goal:      "Do a slow visual action",
			PID:       7,
			WindowID:  11,
			SessionID: "ao-stop-session",
		})
		done <- r
	}()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if svc.gateway.ActiveCount() > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	stopResp, err := svc.StopSession(context.Background(), "ao-stop-session", "user_emergency_stop")
	if err != nil || stopResp.StoppedCount == 0 {
		t.Fatalf("StopSession = (%+v, %v)", stopResp, err)
	}
	select {
	case stopped := <-done:
		if stopped.Status != "stopped" {
			t.Fatalf("stopped status = %q, want stopped", stopped.Status)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RunTask did not exit promptly after emergency stop")
	}
}

func TestOpenAIResponsesSSEProviderAndConfigValidation(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/responses" || r.Header.Get("Authorization") != "Bearer test-key" {
			http.Error(w, "bad request", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"type\":\"response.output_text.delta\",\"delta\":\"click 42 \"}\n\n"))
		_, _ = w.Write([]byte("data: {\"type\":\"response.output_text.delta\",\"delta\":\"84\\n\"}\n\n"))
		_, _ = w.Write([]byte("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":50,\"output_tokens\":8}}}\n\n"))
	}))
	defer srv.Close()

	provider := &openAIResponsesProvider{
		client:  srv.Client(),
		baseURL: srv.URL,
		apiKey:  "test-key",
		model:   "gpt-4.1-mini",
	}
	parser := NewStreamingCommandParser(WindowGeometry{Width: 400, Height: 400})
	var got Command
	var found bool
	resp, err := provider.Plan(context.Background(), VisionRequest{
		Goal:      "Click button",
		Window:    WindowBinding{PID: 1, WindowID: 2, Geometry: WindowGeometry{Width: 400, Height: 400}},
		Streaming: true,
		MaxTokens: 100,
	}, func(delta string) bool {
		if cmd, ok, _ := parser.Push(delta); ok {
			got = cmd
			found = true
			return false
		}
		return true
	})
	if err != nil || !found || got.Action != "click" || *got.X != 42 || *got.Y != 84 {
		t.Fatalf("SSE Plan = (%+v, %+v, found=%v, err=%v)", got, resp, found, err)
	}

	// Non-loopback Freefall URL and non-loopback plain HTTP base URL must be rejected.
	svc := newTestService(t, &fakeDriver{daemonUp: true}, "darwin")
	badFF := "ws://192.168.1.50:8765/v1/session"
	if _, err := svc.UpdateEngineConfig(context.Background(), UpdateEngineConfigRequest{FreefallURL: &badFF}); err == nil {
		t.Fatal("accepted non-loopback freefallUrl")
	}
	badBase := "http://example.com/v1"
	if _, err := svc.UpdateEngineConfig(context.Background(), UpdateEngineConfigRequest{BaseURL: &badBase}); err == nil {
		t.Fatal("accepted non-loopback plain http baseUrl")
	}
}

func TestWebSocketSessionConnectObserveDispatchAckAndStop(t *testing.T) {
	svc := newTestService(t, &fakeDriver{daemonUp: true}, "darwin")
	svc.visionProviderOverride = &fakeVisionProvider{
		replies: [][]string{{"click 55 66\n"}},
	}

	wsSrv := httptest.NewServer(http.HandlerFunc(svc.ServeWebSocket))
	defer wsSrv.Close()

	wsURL := "ws" + strings.TrimPrefix(wsSrv.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	send := func(eventType string, data any) {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{"type": eventType, "data": data})
		if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
			t.Fatalf("write %s: %v", eventType, err)
		}
	}
	recv := func() (string, map[string]any) {
		t.Helper()
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		var env struct {
			Type string         `json:"type"`
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		return env.Type, env.Data
	}

	win := WindowBinding{PID: 9, WindowID: 12, App: "Demo", Geometry: WindowGeometry{Width: 400, Height: 300}}
	send("session.connect", map[string]any{"aoSessionId": "ao-ws-1", "goal": "Click target", "window": win})
	evType, _ := recv()
	if evType != "session.ready" {
		t.Fatalf("expected session.ready, got %s", evType)
	}

	send("observe.frame", map[string]any{
		"revision":    1,
		"window":      win,
		"imageBase64": base64.StdEncoding.EncodeToString([]byte("frame-data")),
		"mimeType":    "image/png",
	})
	evType, data := recv()
	if evType != "command.dispatch" {
		t.Fatalf("expected command.dispatch, got %s (%+v)", evType, data)
	}
	cmdID, _ := data["commandId"].(string)
	if cmdID == "" {
		t.Fatalf("missing commandId in %+v", data)
	}

	send("command.ack", map[string]any{"commandId": cmdID, "revision": 1, "ok": true, "verifyMs": 12})
	evType, ackData := recv()
	if evType != "command.ack.ok" || ackData["accepted"] != true {
		t.Fatalf("unexpected ack reply: %s %+v", evType, ackData)
	}

	send("session.stop", map[string]any{"reason": "done"})
	evType, _ = recv()
	if evType != "session.stopped" {
		t.Fatalf("expected session.stopped, got %s", evType)
	}
}
