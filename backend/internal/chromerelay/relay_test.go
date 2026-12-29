package chromerelay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// fakeExec stands in for the browser service.
type fakeExec struct {
	mu    sync.Mutex
	calls []string
	ended []string
	run   func(ctx context.Context, sessionID, action string, args map[string]interface{}) (browserruntime.Result, error)
}

func (f *fakeExec) ExecuteRelayed(ctx context.Context, sessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	f.mu.Lock()
	f.calls = append(f.calls, sessionID+"/"+action)
	run := f.run
	f.mu.Unlock()
	if run != nil {
		return run(ctx, sessionID, action, args)
	}
	return browserruntime.Result{Value: map[string]interface{}{"url": "https://example.com/"}}, nil
}

func (f *fakeExec) EndRelayed(_ context.Context, sessionID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ended = append(f.ended, sessionID)
	return nil
}

// cloud is the AO Cloud side of one relay connection.
type cloud struct {
	t      testing.TB
	conn   *websocket.Conn
	frames chan hostFrame
}

func (c *cloud) send(frame cloudFrame) {
	c.t.Helper()
	data, _ := json.Marshal(frame)
	if err := c.conn.Write(context.Background(), websocket.MessageText, data); err != nil {
		c.t.Fatalf("cloud send: %v", err)
	}
}

func (c *cloud) next() hostFrame {
	c.t.Helper()
	select {
	case frame := <-c.frames:
		return frame
	case <-time.After(5 * time.Second):
		c.t.Fatal("no frame from the machine")
		return hostFrame{}
	}
}

// startRelay serves one relay connection between an in-process AO Cloud and
// a Client, and returns the cloud end.
func startRelay(t testing.TB, client *Client) *cloud {
	t.Helper()
	accepted := make(chan *websocket.Conn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		conn.SetReadLimit(64 << 20)
		accepted <- conn
		<-r.Context().Done()
	}))
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	t.Cleanup(func() { cancel(); <-done })
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		defer close(done)
		_ = client.Serve(ctx, conn)
	}()
	c := &cloud{t: t, conn: <-accepted, frames: make(chan hostFrame, 64)}
	go func() {
		for {
			_, data, err := c.conn.Read(context.Background())
			if err != nil {
				close(c.frames)
				return
			}
			var frame hostFrame
			if json.Unmarshal(data, &frame) == nil {
				c.frames <- frame
			}
		}
	}()
	t.Cleanup(func() { _ = c.conn.CloseNow() })
	return c
}

func connectedChrome() browserruntime.Status {
	return browserruntime.Status{Connected: true, ClientVersion: "1.2.3"}
}

func TestRelayHelloThenCommandRoundTrip(t *testing.T) {
	exec := &fakeExec{}
	c := startRelay(t, &Client{Exec: exec, Chrome: connectedChrome})
	hello := c.next()
	if hello.Type != "hello" || hello.Version != ProtocolVersion || hello.ChromeConnected == nil || !*hello.ChromeConnected || hello.ClientVersion != "1.2.3" {
		t.Fatalf("hello = %+v", hello)
	}
	c.send(cloudFrame{Type: "command", RequestID: "r1", SessionID: "abc", Action: "get", Args: map[string]interface{}{"property": "url"}})
	result := c.next()
	if result.Type != "result" || result.RequestID != "r1" || result.OK == nil || !*result.OK || result.HostMs == nil {
		t.Fatalf("result = %+v", result)
	}
	if value, _ := result.Result.(map[string]interface{}); value["url"] != "https://example.com/" {
		t.Fatalf("result value = %#v", result.Result)
	}
	if exec.calls[0] != "abc/get" {
		t.Fatalf("calls = %v", exec.calls)
	}
}

func TestRelayReportsBrowserErrorCodes(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		code string
	}{
		"api":         {apierr.Invalid("BROWSER_ACTION_UNSUPPORTED", "Unsupported browser action", nil), "BROWSER_ACTION_UNSUPPORTED"},
		"command":     {browserruntime.CommandError{Code: "BROWSER_CHROME_CONSENT_DENIED", Message: "denied"}, "BROWSER_CHROME_CONSENT_DENIED"},
		"unavailable": {browserruntime.ErrUnavailable, "BROWSER_CHROME_UNAVAILABLE"},
		"other":       {errors.New("/home/me/secret path"), "BROWSER_RELAY_FAILED"},
	} {
		t.Run(name, func(t *testing.T) {
			exec := &fakeExec{run: func(context.Context, string, string, map[string]interface{}) (browserruntime.Result, error) {
				return browserruntime.Result{}, tc.err
			}}
			c := startRelay(t, &Client{Exec: exec, Chrome: connectedChrome})
			c.next()
			c.send(cloudFrame{Type: "command", RequestID: "r1", SessionID: "abc", Action: "click"})
			result := c.next()
			if result.OK == nil || *result.OK || result.Error == nil || result.Error.Code != tc.code {
				t.Fatalf("result = %+v error = %+v", result, result.Error)
			}
			if strings.Contains(result.Error.Message, "secret") {
				t.Fatalf("an internal error leaked: %q", result.Error.Message)
			}
		})
	}
}

func blockingExec(started chan<- string) *fakeExec {
	return &fakeExec{run: func(ctx context.Context, _ string, action string, _ map[string]interface{}) (browserruntime.Result, error) {
		if started != nil {
			started <- action
		}
		<-ctx.Done()
		return browserruntime.Result{}, ctx.Err()
	}}
}

func TestRelayCancelStopsTheCommand(t *testing.T) {
	started := make(chan string, 1)
	c := startRelay(t, &Client{Exec: blockingExec(started), Chrome: connectedChrome})
	c.next()
	c.send(cloudFrame{Type: "command", RequestID: "r1", SessionID: "abc", Action: "wait"})
	<-started
	c.send(cloudFrame{Type: "cancel", RequestID: "r1"})
	if result := c.next(); result.Error == nil || result.Error.Code != "BROWSER_RELAY_CANCELLED" {
		t.Fatalf("result = %+v", result)
	}
}

func TestRelayCommandTimeout(t *testing.T) {
	c := startRelay(t, &Client{Exec: blockingExec(nil), Chrome: connectedChrome})
	c.next()
	c.send(cloudFrame{Type: "command", RequestID: "r1", SessionID: "abc", Action: "wait", TimeoutMs: 1})
	if result := c.next(); result.Error == nil || result.Error.Code != "BROWSER_RELAY_TIMEOUT" {
		t.Fatalf("result = %+v", result)
	}
}

func TestRelayRefusesPastMaxInFlight(t *testing.T) {
	started := make(chan string, maxInFlight)
	c := startRelay(t, &Client{Exec: blockingExec(started), Chrome: connectedChrome})
	c.next()
	for i := range maxInFlight {
		c.send(cloudFrame{Type: "command", RequestID: fmt.Sprint("r", i), SessionID: "abc", Action: "wait"})
	}
	for range maxInFlight {
		<-started
	}
	c.send(cloudFrame{Type: "command", RequestID: "one-too-many", SessionID: "abc", Action: "wait"})
	if result := c.next(); result.RequestID != "one-too-many" || result.Error == nil || result.Error.Code != "BROWSER_RELAY_BUSY" {
		t.Fatalf("result = %+v", result)
	}
}

func TestRelayPingEndSessionAndUnknownFrames(t *testing.T) {
	exec := &fakeExec{}
	c := startRelay(t, &Client{Exec: exec, Chrome: connectedChrome})
	c.next()
	c.send(cloudFrame{Type: "future-frame"})
	c.send(cloudFrame{Type: "end-session", SessionID: "abc"})
	c.send(cloudFrame{Type: "ping", RequestID: "p1"})
	if pong := c.next(); pong.Type != "pong" || pong.RequestID != "p1" {
		t.Fatalf("pong = %+v", pong)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		exec.mu.Lock()
		ended := append([]string(nil), exec.ended...)
		exec.mu.Unlock()
		if len(ended) == 1 && ended[0] == "abc" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("ended = %v", ended)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestRelayReportsChromeConnecting(t *testing.T) {
	var connected atomic.Bool
	c := startRelay(t, &Client{Exec: &fakeExec{}, statusPoll: 10 * time.Millisecond, Chrome: func() browserruntime.Status {
		return browserruntime.Status{Connected: connected.Load()}
	}})
	if hello := c.next(); *hello.ChromeConnected {
		t.Fatalf("hello = %+v", hello)
	}
	connected.Store(true)
	if status := c.next(); status.Type != "status" || status.ChromeConnected == nil || !*status.ChromeConnected {
		t.Fatalf("status = %+v", status)
	}
}

func TestRelayEndsWhenTheAccountLinkChanges(t *testing.T) {
	var link atomic.Value
	link.Store("account-a")
	c := startRelay(t, &Client{Exec: &fakeExec{}, statusPoll: 10 * time.Millisecond, Link: func() (string, error) { return link.Load().(string), nil }})
	c.next()
	link.Store("")
	select {
	case frame, open := <-c.frames:
		if open {
			t.Fatalf("frame after unlinking: %+v", frame)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("connection still open after unlinking")
	}
}

func TestRunReconnectsAndWaitsLongWhenRefused(t *testing.T) {
	var dials atomic.Int32
	var mu sync.Mutex
	var waits []time.Duration
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := &Client{
		Exec: &fakeExec{},
		Dial: func(context.Context) (*websocket.Conn, error) {
			switch dials.Add(1) {
			case 1:
				return nil, errors.New("network down")
			case 2:
				return nil, fmt.Errorf("%w: not linked", ErrRefused)
			default:
				cancel()
				return nil, ctx.Err()
			}
		},
		sleep: func(ctx context.Context, d time.Duration) bool {
			mu.Lock()
			waits = append(waits, d)
			mu.Unlock()
			return ctx.Err() == nil
		},
	}
	client.Run(ctx)
	if len(waits) != 2 || waits[0] > 2*minBackoff || waits[1] != refusedWait {
		t.Fatalf("waits = %v", waits)
	}
}

func TestHostDialerProvesTheMachine(t *testing.T) {
	var gotPath, gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth = r.URL.Path, r.Header.Get("Authorization")
		if r.URL.Path == "/api/cloud/v1/remote-hosts/h_refused/chrome-relay" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		// Written after the handshake, so the dialer's handshake timeout has
		// ended by the time the machine reads it.
		_ = conn.Write(r.Context(), websocket.MessageText, []byte("after the handshake"))
		_, _, _ = conn.Read(r.Context())
	}))
	defer srv.Close()
	statePath := filepath.Join(t.TempDir(), "config.json")
	dialer := HostDialer{ControlPlaneURL: srv.URL, HostID: "h_1", StatePath: statePath}

	if _, err := dialer.Dial(context.Background()); !errors.Is(err, ErrRefused) {
		t.Fatalf("unlinked: err = %v", err)
	}
	if err := os.WriteFile(statePath, []byte(`{"accountTokenHash":"abc123"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	conn, err := dialer.Dial(context.Background())
	if err != nil {
		t.Fatalf("linked: %v", err)
	}
	if _, msg, err := conn.Read(context.Background()); err != nil || string(msg) != "after the handshake" {
		t.Fatalf("read after the handshake: %q, %v", msg, err)
	}
	_ = conn.CloseNow()
	if gotPath != "/api/cloud/v1/remote-hosts/h_1/chrome-relay" || gotAuth != "Bearer abc123" {
		t.Fatalf("path %q auth %q", gotPath, gotAuth)
	}
	dialer.HostID = "h_refused"
	if _, err := dialer.Dial(context.Background()); !errors.Is(err, ErrRefused) {
		t.Fatalf("refused: err = %v", err)
	}
}
