package computeruse

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeScreenLender struct {
	mac      string
	macID    string
	on       bool
	actions  []string
	args     map[string]interface{}
	value    interface{}
	onScreen func()
}

func (f *fakeScreenLender) OnScreen(fn func()) { f.onScreen = fn }

func (f *fakeScreenLender) Serving(kind string) (string, bool) {
	if kind != "screen" {
		return f.mac, false
	}
	return f.mac, f.on
}

func (f *fakeScreenLender) MacHostID() string { return f.macID }

func (f *fakeScreenLender) Execute(_ context.Context, _ domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	f.actions = append(f.actions, action)
	f.args = args
	return browserruntime.Result{Value: f.value}, nil
}

func asJSONValue(t *testing.T, v any) any {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestLentScreenIsTheCurrentTarget(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	lender := &fakeScreenLender{mac: "MacBook Pro", macID: "h_mac", on: true}
	local.UseLender(lender)

	if hostID, label := local.CurrentTarget(context.Background()); hostID != "h_mac" || label != "MacBook Pro" {
		t.Fatalf("CurrentTarget() = %q, %q, want the lending Mac", hostID, label)
	}
	lender.on = false
	if hostID, label := local.CurrentTarget(context.Background()); hostID != "" || label != "" {
		t.Fatalf("CurrentTarget() after the row turned off = %q, %q", hostID, label)
	}
}

func TestLentScreenRoutesCall(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	lender := &fakeScreenLender{mac: "MacBook Pro", on: true}
	lender.value = asJSONValue(t, RemoteCallResult{
		Tool:   "get_window_state",
		Result: map[string]any{"screenshot_file_path": "shot.png"},
		Images: []RemoteImage{{Path: "shot.png", MimeType: "image/png", Data: base64.StdEncoding.EncodeToString(pngHeader)}},
	})
	local.UseLender(lender)

	result, err := local.Call(context.Background(), CallRequest{Tool: "get_window_state", Arguments: map[string]any{"pid": 7}, SessionID: "ao-12"})
	if err != nil {
		t.Fatalf("Call() error = %v", err)
	}
	if !reflect.DeepEqual(lender.actions, []string{"__computer-use-call"}) {
		t.Fatalf("lender actions = %v", lender.actions)
	}
	if lender.args["tool"] != "get_window_state" || lender.args["sessionId"] != "ao-12" || !reflect.DeepEqual(lender.args["arguments"], map[string]any{"pid": 7}) {
		t.Fatalf("lender args = %#v", lender.args)
	}
	if len(result.Images) != 1 {
		t.Fatalf("Images = %+v", result.Images)
	}
	wantDir, _ := filepath.EvalSymlinks(filepath.Join(local.images.root, "ao-12"))
	if filepath.Dir(result.Images[0].Path) != wantDir {
		t.Fatalf("image at %q, want under %q", result.Images[0].Path, wantDir)
	}
	if got := result.Result.(map[string]any)["screenshot_file_path"]; got != result.Images[0].Path {
		t.Fatalf("screenshot_file_path = %v", got)
	}
}

func TestLentScreenClearsStoredTarget(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	setTarget(t, local, "https://studio.example")
	before, _ := local.remoteState()
	lender := &fakeScreenLender{mac: "MacBook Pro", on: true, value: map[string]any{"tool": "list_windows", "result": map[string]any{}}}
	local.UseLender(lender)

	if _, err := local.Call(context.Background(), CallRequest{Tool: "list_windows", SessionID: "ao-1"}); err != nil {
		t.Fatalf("Call() error = %v", err)
	}
	after, _ := local.remoteState()
	if after.Target != nil || after.Credential != "" || after.CallerID != before.CallerID {
		t.Fatalf("state after lent call = %+v (before caller %q)", after, before.CallerID)
	}
}

func TestLentAgentTools(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	lender := &fakeScreenLender{mac: "MacBook Pro", on: true, value: []any{map[string]any{"name": "list_windows", "description": "List windows", "inputSchema": map[string]any{}}}}
	local.UseLender(lender)
	tools, err := local.AgentTools(context.Background())
	if err != nil {
		t.Fatalf("AgentTools() error = %v", err)
	}
	if len(tools) != 3 || tools[0].Name != "computer_use_task" || tools[2].Name != "list_windows" || !reflect.DeepEqual(lender.actions, []string{"__computer-use-tools"}) {
		t.Fatalf("tools = %+v actions = %v", tools, lender.actions)
	}
}

func remoteOffServer(t *testing.T, toolReads *atomic.Int32) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(asHost("host-mac", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/remote-computer-use/agent-tools" && toolReads != nil {
			toolReads.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"forbidden","code":"COMPUTER_USE_REMOTE_OFF","message":"off"}`))
	})))
	t.Cleanup(server.Close)
	return server
}

func setNamedTarget(t *testing.T, s *Service, url, label string) {
	t.Helper()
	setTargetAs(t, s, url, label, "")
}

func TestRemoteOffClearsTarget(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	setNamedTarget(t, local, remoteOffServer(t, nil).URL, "MacBook Pro")
	before, _ := local.remoteState()

	_, err := local.Call(context.Background(), CallRequest{Tool: "list_windows", SessionID: "ao-1"})
	if err == nil || err.Error() != "MacBook Pro stopped sharing its screen with this computer." {
		t.Fatalf("Call() error = %v", err)
	}
	wantCode(t, err, "COMPUTER_USE_REMOTE_OFF")
	after, _ := local.remoteState()
	if after.Target != nil || after.Credential != "" || after.CallerID != before.CallerID {
		t.Fatalf("state = %+v", after)
	}
}

func TestRefreshRemoteTargetFetchesToolsOnce(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	local.RefreshRemoteTarget(context.Background())

	var reads atomic.Int32
	setNamedTarget(t, local, remoteOffServer(t, &reads).URL, "MacBook Pro")
	local.RefreshRemoteTarget(context.Background())
	if reads.Load() != 1 {
		t.Fatalf("tool reads = %d, want 1", reads.Load())
	}
	if state, _ := local.remoteState(); state.Target != nil {
		t.Fatalf("target kept after the Mac refused: %+v", state.Target)
	}
}

func TestStatusRunsOn(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	setTarget(t, local, "https://studio.example")
	if status, _ := local.Status(context.Background()); status.RunsOn != "Studio Mac" {
		t.Fatalf("RunsOn = %q, want the stored target", status.RunsOn)
	}
	local.UseLender(&fakeScreenLender{mac: "MacBook Pro", on: true})
	if status, _ := local.Status(context.Background()); status.RunsOn != "MacBook Pro" {
		t.Fatalf("RunsOn = %q, want the lending Mac", status.RunsOn)
	}
}

func TestLentCallSkipsRemoteRows(t *testing.T) {
	var sent map[string]any
	mac := newTestService(t, recordingScreenshotDriver(&sent), "darwin")
	result, err := mac.ServeLentCall(context.Background(), "host-1", RemoteCallRequest{Tool: "get_window_state", Arguments: map[string]any{"pid": 7, "window_id": 9}, SessionID: "ao-1"})
	if err != nil {
		t.Fatalf("ServeLentCall() error = %v", err)
	}
	if len(result.Images) != 1 {
		t.Fatalf("Images = %+v", result.Images)
	}
	if _, err := newTestService(t, &fakeDriver{daemonUp: true}, "darwin").LentAgentTools(context.Background()); err != nil {
		t.Fatalf("LentAgentTools() error = %v", err)
	}
}

func TestLentCallNeedsComputerUseOn(t *testing.T) {
	mac := newTestService(t, &fakeDriver{daemonUp: true}, "darwin")
	mac.SetEnabled(func(context.Context) bool { return false })
	_, err := mac.ServeLentCall(context.Background(), "host-1", RemoteCallRequest{Tool: "list_windows", SessionID: "ao-1"})
	wantCode(t, err, "COMPUTER_USE_DISABLED")
	_, err = mac.LentAgentTools(context.Background())
	wantCode(t, err, "COMPUTER_USE_DISABLED")
}

func TestLentCallScope(t *testing.T) {
	var sent map[string]any
	mac := newTestService(t, recordingScreenshotDriver(&sent), "darwin")
	if _, err := mac.ServeLentCall(context.Background(), "host-1", RemoteCallRequest{Tool: "get_window_state", Arguments: map[string]any{"pid": 7, "window_id": 9, "session": "mine"}, SessionID: "ao-1"}); err != nil {
		t.Fatal(err)
	}
	path, _ := sent["screenshot_out_file"].(string)
	if folder := filepath.Base(filepath.Dir(path)); !strings.HasPrefix(folder, "remote-lend-host-1-ao-1-") {
		t.Fatalf("screenshot folder = %q", folder)
	}
	if session, _ := sent["session"].(string); session == "mine" {
		t.Fatal("caller picked the driver session")
	}
}

func TestUpdateRemoteTargetChangesOnlyTheNamedHost(t *testing.T) {
	s := New(&fakeDriver{daemonUp: true}, t.TempDir())
	t.Cleanup(func() { _ = s.Close(context.Background()) })
	setTarget(t, s, "http://old:3011")
	if _, err := s.UpdateRemoteTarget(context.Background(), "host-other", "http://x:3011", "aod_other"); err != nil {
		t.Fatal(err)
	}
	if state, _ := s.remoteState(); state.Target.URL != "http://old:3011" || state.Credential != "aod_secret" {
		t.Fatalf("another host's refresh changed the target: %+v", state.Target)
	}
	if _, err := s.UpdateRemoteTarget(context.Background(), "host-mac", "http://new:3011", "aod_new"); err != nil {
		t.Fatal(err)
	}
	if state, _ := s.remoteState(); state.Target.URL != "http://new:3011" || state.Credential != "aod_new" || state.Target.HostID != "host-mac" {
		t.Fatalf("target = %+v credential=%q; want the new address and credential", state.Target, state.Credential)
	}
}

func TestLentScreenIsARestoredChatsTarget(t *testing.T) {
	local := newTestService(t, &fakeDriver{missing: true}, "linux")
	local.BindSession("ao-1", LocalTarget)
	local.UseLender(&fakeScreenLender{mac: "MacBook Pro", macID: "h_mac", on: true})
	if hostID, label, ok := local.SessionBinding(context.Background(), "ao-1"); !ok || hostID != "h_mac" || label != "MacBook Pro" {
		t.Fatalf("SessionBinding() = %q, %q, %v; want the lending Mac", hostID, label, ok)
	}
}

func TestUpdateRemoteTargetAcceptsOnlyAnAbsoluteHTTPURL(t *testing.T) {
	s := New(&fakeDriver{daemonUp: true}, t.TempDir())
	t.Cleanup(func() { _ = s.Close(context.Background()) })
	setTarget(t, s, "http://old:3011")
	if _, err := s.UpdateRemoteTarget(context.Background(), "host-mac", "http://192.168.1.10:8080", "aod_new"); err != nil {
		t.Fatal(err)
	}
	if state, _ := s.remoteState(); state.Target.URL != "http://192.168.1.10:8080" {
		t.Fatalf("target URL = %q; want http://192.168.1.10:8080", state.Target.URL)
	}
	for _, bad := range []string{"192.168.1.10:8080", "box:8080", "ftp://box:21", "http://user:pw@box", "http://"} {
		if _, err := s.UpdateRemoteTarget(context.Background(), "host-mac", bad, "aod_new"); err == nil {
			t.Fatalf("UpdateRemoteTarget(%q) succeeded", bad)
		}
	}
}

func TestLentScreenForgetsTheStoredTargetWhenItTurnsOn(t *testing.T) {
	s := New(&fakeDriver{daemonUp: true}, t.TempDir())
	t.Cleanup(func() { _ = s.Close(context.Background()) })
	setTarget(t, s, "http://old:3011")
	lender := &fakeScreenLender{mac: "MacBook Pro", macID: "h_mac"}
	s.UseLender(lender)
	lender.onScreen()
	if state, _ := s.remoteState(); state.Target != nil {
		t.Fatalf("stored target %+v kept after a Mac lent its screen", state.Target)
	}
}
