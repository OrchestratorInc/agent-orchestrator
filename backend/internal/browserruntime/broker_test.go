package browserruntime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestReadRuntimeToken(t *testing.T) {
	tests := []struct {
		name   string
		input  string
		want   string
		failed bool
	}{
		{name: "newline-delimited", input: "secret-token\n", want: "secret-token"},
		{name: "eof-delimited", input: "secret-token", want: "secret-token"},
		{name: "empty", input: "\n", failed: true},
		{name: "too-long", input: strings.Repeat("x", 257), failed: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ReadRuntimeToken(strings.NewReader(tt.input))
			if tt.failed {
				if err == nil {
					t.Fatalf("ReadRuntimeToken(%q) succeeded", tt.input)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Fatalf("ReadRuntimeToken(%q) = %q, %v; want %q", tt.input, got, err, tt.want)
			}
		})
	}
}

func TestBrokerExecuteRoundTrip(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	waitConnected(t, broker)

	resultCh := make(chan Result, 1)
	errCh := make(chan error, 1)
	go func() {
		result, err := broker.Execute(context.Background(), "session-1", "snapshot", map[string]interface{}{"interactive": true})
		if err != nil {
			errCh <- err
			return
		}
		resultCh <- result
	}()

	var command wireMessage
	if err := dec.Decode(&command); err != nil {
		t.Fatal(err)
	}
	if command.Type != "command" || command.SessionID != "session-1" || command.Action != "snapshot" {
		t.Fatalf("command = %#v", command)
	}
	if err := enc.Encode(wireMessage{
		Type:      "result",
		RequestID: command.RequestID,
		OK:        true,
		Result:    json.RawMessage(`{"text":"button Save [ref=e1]"}`),
	}); err != nil {
		t.Fatal(err)
	}

	select {
	case err := <-errCh:
		t.Fatal(err)
	case result := <-resultCh:
		value := result.Value.(map[string]interface{})
		if value["text"] != "button Save [ref=e1]" {
			t.Fatalf("result = %#v", result.Value)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for result")
	}
}

func TestBrokerExecuteWaitsForRuntimeReconnect(t *testing.T) {
	broker := New(nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()

	resultCh := make(chan Result, 1)
	errCh := make(chan error, 1)
	go func() {
		result, err := broker.Execute(context.Background(), "session-1", "snapshot", nil)
		if err != nil {
			errCh <- err
			return
		}
		resultCh <- result
	}()

	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	var command wireMessage
	if err := dec.Decode(&command); err != nil {
		t.Fatal(err)
	}
	if command.Type != "command" || command.Action != "snapshot" {
		t.Fatalf("command = %#v", command)
	}
	if err := enc.Encode(wireMessage{Type: "result", RequestID: command.RequestID, OK: true, Result: json.RawMessage(`{"ok":true}`)}); err != nil {
		t.Fatal(err)
	}

	select {
	case err := <-errCh:
		t.Fatal(err)
	case result := <-resultCh:
		if result.Value.(map[string]interface{})["ok"] != true {
			t.Fatalf("result = %#v", result.Value)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for result")
	}
}

func TestBrokerExecuteHonorsContextWhileWaitingForRuntime(t *testing.T) {
	broker := New(nil)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := broker.Execute(ctx, "session-1", "snapshot", nil)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want context deadline", err)
	}
}

func TestBrokerMapsRuntimeError(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	waitConnected(t, broker)

	errCh := make(chan error, 1)
	go func() {
		_, err := broker.Execute(context.Background(), "session-1", "click", map[string]interface{}{"ref": "e1"})
		errCh <- err
	}()
	var command wireMessage
	if err := dec.Decode(&command); err != nil {
		t.Fatal(err)
	}
	_ = enc.Encode(wireMessage{
		Type:      "result",
		RequestID: command.RequestID,
		Error:     &CommandError{Code: "STALE_REFERENCE", Message: "snapshot again"},
	})

	select {
	case err := <-errCh:
		var commandErr CommandError
		if !errors.As(err, &commandErr) || commandErr.Code != "STALE_REFERENCE" {
			t.Fatalf("error = %#v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for error")
	}
}

func TestBrokerUnavailableWithoutElectron(t *testing.T) {
	broker := New(nil)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := broker.Execute(ctx, "session-1", "snapshot", nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want context deadline", err)
	}
}

func TestBrokerRejectsInvalidRuntimeToken(t *testing.T) {
	broker := New(nil, "expected-token")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()

	for _, tc := range []struct {
		name  string
		hello string
		code  string
	}{
		{"wrong token", `{"type":"hello","version":2,"token":"wrong-token"}`, "BROWSER_RUNTIME_TOKEN_REJECTED"},
		{"missing token", `{"type":"hello","version":2}`, "BROWSER_RUNTIME_TOKEN_REJECTED"},
		{"other protocol", `{"type":"hello","version":5,"token":"expected-token"}`, "BROWSER_RUNTIME_PROTOCOL_MISMATCH"},
		{"not a hello", `{"type":"result","requestId":"r1"}`, "BROWSER_RUNTIME_BAD_HELLO"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			invalid, err := net.Dial("tcp", ln.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = invalid.Close() }()
			if _, err := io.WriteString(invalid, tc.hello+"\n"); err != nil {
				t.Fatal(err)
			}
			// The runtime learns it was refused, and why, before the daemon closes.
			_ = invalid.SetReadDeadline(time.Now().Add(browserRuntimeTestTimeout()))
			dec := json.NewDecoder(invalid)
			var reply wireMessage
			if err := dec.Decode(&reply); err != nil {
				t.Fatal(err)
			}
			if reply.Type != "hello-rejected" || reply.Error == nil || reply.Error.Code != tc.code {
				t.Fatalf("reply = %#v, want hello-rejected with %s", reply, tc.code)
			}
			// Only EOF proves the daemon closed the connection; a deadline timeout
			// would mean it stayed open.
			if err := dec.Decode(&reply); !errors.Is(err, io.EOF) {
				t.Fatalf("read after hello-rejected: err = %v, reply = %#v; want io.EOF from the daemon closing", err, reply)
			}
			if broker.Status().Connected {
				t.Fatal("broker accepted an invalid hello")
			}
		})
	}

	valid, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = valid.Close() }()
	handshake(t, json.NewEncoder(valid), json.NewDecoder(valid), "expected-token")
	waitConnected(t, broker)
}

func TestBrokerCancellationSendsCancelFrame(t *testing.T) {
	broker := New(nil)
	brokerConn, runtimeConn := net.Pipe()
	pausedConn := newPauseAfterFirstWriteConn(brokerConn)
	t.Cleanup(func() {
		pausedConn.release()
		_ = brokerConn.Close()
		_ = runtimeConn.Close()
	})
	broker.mu.Lock()
	broker.conn = pausedConn
	broker.connectedAt = time.Now().UTC()
	broker.mu.Unlock()
	dec := json.NewDecoder(runtimeConn)

	requestCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() {
		_, err := broker.Execute(requestCtx, "session-1", "wait", nil)
		errCh <- err
	}()
	var command wireMessage
	_ = runtimeConn.SetReadDeadline(time.Now().Add(browserRuntimeTestTimeout()))
	if err := dec.Decode(&command); err != nil {
		t.Fatal(err)
	}
	<-pausedConn.firstWriteDone
	waitPendingRequest(t, broker, command.RequestID)
	cancel()
	pausedConn.release()
	var cancelMessage wireMessage
	_ = runtimeConn.SetReadDeadline(time.Now().Add(browserRuntimeTestTimeout()))
	if err := dec.Decode(&cancelMessage); err != nil {
		t.Fatal(err)
	}
	_ = runtimeConn.SetReadDeadline(time.Time{})
	if cancelMessage.Type != "cancel" || cancelMessage.RequestID != command.RequestID {
		t.Fatalf("cancel message = %#v, command = %#v", cancelMessage, command)
	}
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Execute error = %v", err)
		}
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("Execute did not return after request cancellation")
	}
}

type pauseAfterFirstWriteConn struct {
	net.Conn
	firstWriteDone chan struct{}
	releaseWrite   chan struct{}
	pauseOnce      sync.Once
	releaseOnce    sync.Once
}

func newPauseAfterFirstWriteConn(conn net.Conn) *pauseAfterFirstWriteConn {
	return &pauseAfterFirstWriteConn{
		Conn:           conn,
		firstWriteDone: make(chan struct{}),
		releaseWrite:   make(chan struct{}),
	}
}

func (c *pauseAfterFirstWriteConn) Write(frame []byte) (int, error) {
	written, err := c.Conn.Write(frame)
	c.pauseOnce.Do(func() {
		close(c.firstWriteDone)
		<-c.releaseWrite
	})
	return written, err
}

func (c *pauseAfterFirstWriteConn) release() {
	c.releaseOnce.Do(func() { close(c.releaseWrite) })
}

func TestBrokerWriteObservesContext(t *testing.T) {
	broker := New(nil)
	server, client := net.Pipe()
	defer func() {
		_ = server.Close()
		_ = client.Close()
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	started := time.Now()
	err := broker.write(ctx, client, wireMessage{Type: "command", RequestID: "blocked"})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("write error = %v", err)
	}
	if time.Since(started) > time.Second {
		t.Fatal("context cancellation did not bound browser write")
	}
}

// handshake sends a hello and requires hello-ok as the daemon's first frame.
func handshake(t *testing.T, enc *json.Encoder, dec *json.Decoder, token string) {
	t.Helper()
	if err := enc.Encode(wireMessage{Type: "hello", Version: ProtocolVersion, Token: token}); err != nil {
		t.Fatal(err)
	}
	var reply wireMessage
	if err := dec.Decode(&reply); err != nil {
		t.Fatal(err)
	}
	if reply.Type != "hello-ok" {
		t.Fatalf("first daemon frame = %#v, want hello-ok", reply)
	}
}

func waitConnected(t *testing.T, broker *Broker) {
	t.Helper()
	deadline := time.Now().Add(browserRuntimeTestTimeout())
	for !broker.Status().Connected {
		if time.Now().After(deadline) {
			t.Fatal("browser runtime did not connect")
		}
		time.Sleep(time.Millisecond)
	}
}

func waitPendingRequest(t *testing.T, broker *Broker, requestID string) {
	t.Helper()
	deadline := time.Now().Add(browserRuntimeTestTimeout())
	for {
		broker.mu.Lock()
		_, ok := broker.pending[requestID]
		broker.mu.Unlock()
		if ok {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("browser request %q was not registered as pending", requestID)
		}
		time.Sleep(time.Millisecond)
	}
}

func browserRuntimeTestTimeout() time.Duration {
	if testing.Short() {
		return time.Second
	}
	return 5 * time.Second
}

func TestBrokerPeerVerifierRejectsBeforeHello(t *testing.T) {
	broker := New(nil)
	broker.SetTransport("chrome-extension")
	var calls int
	var mu sync.Mutex
	broker.SetPeerVerifier(func(net.Conn) error {
		mu.Lock()
		defer mu.Unlock()
		calls++
		if calls == 1 {
			return errors.New("unexpected peer")
		}
		return nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()

	rejected, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_ = json.NewEncoder(rejected).Encode(wireMessage{Type: "hello", Version: ProtocolVersion})
	_ = rejected.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := rejected.Read(make([]byte, 1)); err == nil {
		t.Fatal("rejected peer remained connected")
	}
	_ = rejected.Close()
	if broker.Status().Connected {
		t.Fatal("broker accepted a rejected peer")
	}

	accepted, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = accepted.Close() }()
	if err := json.NewEncoder(accepted).Encode(wireMessage{
		Type:          "hello",
		Version:       ProtocolVersion,
		Client:        "ao-chrome-extension",
		ClientVersion: "1.2.3",
	}); err != nil {
		t.Fatal(err)
	}
	waitConnected(t, broker)
	status := broker.Status()
	if status.Transport != "chrome-extension" || status.Client != "ao-chrome-extension" || status.ClientVersion != "1.2.3" {
		t.Fatalf("status = %#v", status)
	}
	_ = accepted.Close()
	deadline := time.Now().Add(browserRuntimeTestTimeout())
	for broker.Status().Connected {
		if time.Now().After(deadline) {
			t.Fatal("broker did not observe disconnect")
		}
		time.Sleep(time.Millisecond)
	}
	if status := broker.Status(); status.Client != "" || status.ClientVersion != "" {
		t.Fatalf("client metadata survived disconnect: %#v", status)
	}
}

func TestBrokerDefaultsToElectronTransport(t *testing.T) {
	if got := New(nil).Status().Transport; got != TransportElectron {
		t.Fatalf("transport = %q, want %q", got, TransportElectron)
	}
}

func TestBrokerExclusiveKeepsFirstRuntime(t *testing.T) {
	broker := New(nil)
	broker.SetExclusive(true)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()

	first, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = first.Close() }()
	if err := json.NewEncoder(first).Encode(wireMessage{Type: "hello", Version: ProtocolVersion, ClientVersion: "first"}); err != nil {
		t.Fatal(err)
	}
	waitConnected(t, broker)

	second, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = second.Close() }()
	if err := json.NewEncoder(second).Encode(wireMessage{Type: "hello", Version: ProtocolVersion, ClientVersion: "second"}); err != nil {
		t.Fatal(err)
	}
	_ = second.SetReadDeadline(time.Now().Add(time.Second))
	var rejected wireMessage
	if err := json.NewDecoder(second).Decode(&rejected); err != nil {
		t.Fatal(err)
	}
	if rejected.Type != "hello-rejected" || rejected.Error == nil || rejected.Error.Code != "BROWSER_RUNTIME_BUSY" {
		t.Fatalf("rejection = %#v", rejected)
	}
	if got := broker.Status().ClientVersion; got != "first" {
		t.Fatalf("connected runtime = %q, want first", got)
	}
}

func TestBrokerV4ApprovalCheckRoundTripAndLazyImage(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	var calls int
	broker.SetApprovalHandler(func(_ context.Context, req ApprovalCheckRequest) (ApprovalCheckReply, error) {
		calls++
		if req.Category != "dom" || req.Action != "locator.click" {
			t.Errorf("unexpected req: %#v", req)
		}
		if req.HasRect && req.Image == "" {
			return ApprovalCheckReply{Approved: false, NeedImage: true}, nil
		}
		if req.Image != "base64-crop" {
			t.Errorf("expected image on second pass, got %q", req.Image)
		}
		return ApprovalCheckReply{Approved: true}, nil
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	waitConnected(t, broker)
	if got := broker.Status().ProtocolVersion; got != ProtocolVersion {
		t.Fatalf("ProtocolVersion = %d, want %d", got, ProtocolVersion)
	}

	resultCh := make(chan Result, 1)
	errCh := make(chan error, 1)
	go func() {
		res, execErr := broker.Execute(context.Background(), "session-1", "run", map[string]interface{}{"code": "await page.click('#pay')"})
		if execErr != nil {
			errCh <- execErr
			return
		}
		resultCh <- res
	}()

	var cmd wireMessage
	if err := dec.Decode(&cmd); err != nil {
		t.Fatal(err)
	}
	// First pass: no image -> Go replies needImage: true.
	if err := enc.Encode(map[string]any{
		"type":       "approval-check",
		"checkId":    "chk-1",
		"requestId":  cmd.RequestID,
		"sessionId":  "session-1",
		"category":   "dom",
		"action":     "locator.click",
		"url":        "https://shop.example/checkout",
		"hasRect":    true,
		"identified": true,
	}); err != nil {
		t.Fatal(err)
	}
	var reply1 approvalReplyWireMessage
	if err := dec.Decode(&reply1); err != nil {
		t.Fatal(err)
	}
	if reply1.Type != "approval-reply" || reply1.CheckID != "chk-1" || reply1.Approved || !reply1.NeedImage {
		t.Fatalf("reply1 = %#v", reply1)
	}

	// Second pass: with image -> Go approves.
	if err := enc.Encode(map[string]any{
		"type":       "approval-check",
		"checkId":    "chk-2",
		"requestId":  cmd.RequestID,
		"sessionId":  "session-1",
		"category":   "dom",
		"action":     "locator.click",
		"url":        "https://shop.example/checkout",
		"hasRect":    true,
		"image":      "base64-crop",
		"identified": true,
	}); err != nil {
		t.Fatal(err)
	}
	var reply2 approvalReplyWireMessage
	if err := dec.Decode(&reply2); err != nil {
		t.Fatal(err)
	}
	if reply2.Type != "approval-reply" || reply2.CheckID != "chk-2" || !reply2.Approved || reply2.NeedImage {
		t.Fatalf("reply2 = %#v", reply2)
	}

	if err := enc.Encode(wireMessage{
		Type:      "result",
		RequestID: cmd.RequestID,
		OK:        true,
		Result:    json.RawMessage(`{"ok":true}`),
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-errCh:
		t.Fatal(err)
	case <-resultCh:
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("timed out waiting for command result")
	}
	if calls != 2 {
		t.Fatalf("approval handler calls = %d, want 2", calls)
	}
}

func TestBrokerV4ApprovalCheckDoesNotBlockLivenessPingPong(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	broker.liveness = livenessConfig{interval: 25 * time.Millisecond, stallLimit: 120 * time.Millisecond}

	handlerEntered := make(chan struct{})
	releaseHandler := make(chan struct{})
	broker.SetApprovalHandler(func(ctx context.Context, _ ApprovalCheckRequest) (ApprovalCheckReply, error) {
		close(handlerEntered)
		select {
		case <-releaseHandler:
			return ApprovalCheckReply{Approved: true}, nil
		case <-ctx.Done():
			return ApprovalCheckReply{Approved: false}, ctx.Err()
		}
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	waitConnected(t, broker)

	done := make(chan error, 1)
	go func() {
		_, execErr := broker.Execute(context.Background(), "session-1", "run", map[string]interface{}{"code": "1"})
		done <- execErr
	}()

	var cmd wireMessage
	for {
		if err := dec.Decode(&cmd); err != nil {
			t.Fatal(err)
		}
		if cmd.Type == "ping" {
			_ = enc.Encode(wireMessage{Type: "pong"})
			continue
		}
		break
	}
	if err := enc.Encode(map[string]any{
		"type":      "approval-check",
		"checkId":   "chk-slow",
		"requestId": cmd.RequestID,
		"sessionId": "session-1",
		"category":  "script",
		"action":    "page.evaluate",
	}); err != nil {
		t.Fatal(err)
	}
	<-handlerEntered

	// While approval handler is blocked past stallLimit (120ms), answer pings so
	// connection stays alive and healthy.
	pongs := 0
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		_ = conn.SetReadDeadline(time.Now().Add(80 * time.Millisecond))
		var frame wireMessage
		if err := dec.Decode(&frame); err != nil {
			t.Fatalf("failed reading ping while approval blocked: %v", err)
		}
		if frame.Type == "ping" {
			pongs++
			if err := enc.Encode(wireMessage{Type: "pong"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if pongs < 3 {
		t.Fatalf("expected >= 3 pings answered while approval blocked, got %d", pongs)
	}
	if !broker.Status().Connected {
		t.Fatal("broker disconnected healthy peer during slow approval")
	}

	_ = conn.SetReadDeadline(time.Time{})
	close(releaseHandler)
	for {
		var frame approvalReplyWireMessage
		if err := dec.Decode(&frame); err != nil {
			t.Fatal(err)
		}
		if frame.Type == "ping" {
			_ = enc.Encode(wireMessage{Type: "pong"})
			continue
		}
		if frame.Type == "approval-reply" && frame.CheckID == "chk-slow" && frame.Approved {
			break
		}
	}
	if err := enc.Encode(wireMessage{Type: "result", RequestID: cmd.RequestID, OK: true, Result: json.RawMessage(`{}`)}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatalf("Execute failed: %v", err)
	}
}

func TestBrokerV4CancelingParentCommandCancelsInFlightApproval(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	handlerEntered := make(chan struct{})
	handlerCanceled := make(chan struct{})
	broker.SetApprovalHandler(func(ctx context.Context, _ ApprovalCheckRequest) (ApprovalCheckReply, error) {
		close(handlerEntered)
		<-ctx.Done()
		close(handlerCanceled)
		return ApprovalCheckReply{}, ctx.Err()
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	waitConnected(t, broker)

	cmdCtx, cmdCancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, execErr := broker.Execute(cmdCtx, "session-1", "run", map[string]interface{}{"code": "1"})
		errCh <- execErr
	}()

	var cmd wireMessage
	if err := dec.Decode(&cmd); err != nil {
		t.Fatal(err)
	}
	if err := enc.Encode(map[string]any{
		"type":      "approval-check",
		"checkId":   "chk-cancel",
		"requestId": cmd.RequestID,
		"sessionId": "session-1",
		"category":  "script",
		"action":    "page.evaluate",
	}); err != nil {
		t.Fatal(err)
	}
	<-handlerEntered

	cmdCancel()
	select {
	case <-handlerCanceled:
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("in-flight approval handler context was not canceled when parent command canceled")
	}
	if err := <-errCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("Execute err = %v, want context.Canceled", err)
	}
}

func TestBrokerV4RejectsUnsolicitedApprovalCheck(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	handlerCalled := false
	broker.SetApprovalHandler(func(_ context.Context, _ ApprovalCheckRequest) (ApprovalCheckReply, error) {
		handlerCalled = true
		return ApprovalCheckReply{Approved: true}, nil
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	waitConnected(t, broker)

	// No active command at all.
	if err := enc.Encode(map[string]any{
		"type":      "approval-check",
		"checkId":   "chk-bogus",
		"requestId": "missing-req",
		"sessionId": "session-1",
		"category":  "dom",
		"action":    "locator.click",
	}); err != nil {
		t.Fatal(err)
	}
	var reply approvalReplyWireMessage
	if err := dec.Decode(&reply); err != nil {
		t.Fatal(err)
	}
	if reply.Type != "approval-reply" || reply.CheckID != "chk-bogus" || reply.Approved || reply.Code != "BROWSER_APPROVAL_INVALID" {
		t.Fatalf("unsolicited reply = %#v", reply)
	}

	// Active command belongs to session-1, check claims session-2.
	done := make(chan error, 1)
	go func() {
		_, execErr := broker.Execute(context.Background(), "session-1", "run", nil)
		done <- execErr
	}()
	var cmd wireMessage
	if err := dec.Decode(&cmd); err != nil {
		t.Fatal(err)
	}
	if err := enc.Encode(map[string]any{
		"type":      "approval-check",
		"checkId":   "chk-wrong-session",
		"requestId": cmd.RequestID,
		"sessionId": "session-2",
		"category":  "dom",
		"action":    "locator.click",
	}); err != nil {
		t.Fatal(err)
	}
	var reply2 approvalReplyWireMessage
	if err := dec.Decode(&reply2); err != nil {
		t.Fatal(err)
	}
	if reply2.Approved || reply2.Code != "BROWSER_APPROVAL_INVALID" {
		t.Fatalf("wrong-session reply = %#v", reply2)
	}
	if handlerCalled {
		t.Fatal("approval handler must not be called for invalid checks")
	}
	_ = enc.Encode(wireMessage{Type: "result", RequestID: cmd.RequestID, OK: true, Result: json.RawMessage(`{}`)})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestBrokerAcceptsV2AndV3PeersAndTracksProtocolVersion(t *testing.T) {
	for _, version := range []int{2, 3, 4} {
		broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
		ctx, cancel := context.WithCancel(context.Background())
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		go func() { _ = broker.Serve(ctx, ln) }()
		conn, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		if err := json.NewEncoder(conn).Encode(wireMessage{Type: "hello", Version: version}); err != nil {
			_ = conn.Close()
			cancel()
			t.Fatal(err)
		}
		var reply wireMessage
		if err := json.NewDecoder(conn).Decode(&reply); err != nil || reply.Type != "hello-ok" {
			_ = conn.Close()
			cancel()
			t.Fatalf("v%d hello reply = %#v, err=%v", version, reply, err)
		}
		waitConnected(t, broker)
		if got := broker.Status().ProtocolVersion; got != version {
			_ = conn.Close()
			cancel()
			t.Fatalf("v%d Status().ProtocolVersion = %d", version, got)
		}
		_ = conn.Close()
		cancel()
	}
}

func TestBrokerCancelSessionCancelsActiveCommandsSkipsDestroyAndCancelsApproval(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	handlerEntered := make(chan struct{})
	handlerCanceled := make(chan struct{})
	broker.SetApprovalHandler(func(ctx context.Context, _ ApprovalCheckRequest) (ApprovalCheckReply, error) {
		close(handlerEntered)
		<-ctx.Done()
		close(handlerCanceled)
		return ApprovalCheckReply{}, ctx.Err()
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()
	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	enc := json.NewEncoder(conn)
	dec := json.NewDecoder(conn)
	handshake(t, enc, dec, "")
	waitConnected(t, broker)

	runErrCh := make(chan error, 1)
	go func() {
		_, execErr := broker.Execute(context.Background(), "session-1", "run", map[string]interface{}{"code": "await sleep(60000)"})
		runErrCh <- execErr
	}()
	destroyErrCh := make(chan error, 1)
	go func() {
		destroyErrCh <- broker.DestroySession(context.Background(), "session-1")
	}()
	otherErrCh := make(chan error, 1)
	go func() {
		_, execErr := broker.Execute(context.Background(), "session-2", "wait", nil)
		otherErrCh <- execErr
	}()

	byKey := make(map[string]wireMessage, 3)
	_ = conn.SetReadDeadline(time.Now().Add(browserRuntimeTestTimeout()))
	for len(byKey) < 3 {
		var cmd wireMessage
		if err := dec.Decode(&cmd); err != nil {
			t.Fatal(err)
		}
		if cmd.Type != "command" {
			continue
		}
		byKey[string(cmd.SessionID)+":"+cmd.Action] = cmd
	}
	runCmd := byKey["session-1:run"]
	destroyCmd := byKey["session-1:__destroy-session"]
	otherCmd := byKey["session-2:wait"]
	if runCmd.RequestID == "" || destroyCmd.RequestID == "" || otherCmd.RequestID == "" {
		t.Fatalf("missing expected commands: %#v", byKey)
	}

	// Start a mid-script approval check bound to session-1's "run" cmdCtx.
	if err := enc.Encode(map[string]any{
		"type":      "approval-check",
		"checkId":   "chk-session-cancel",
		"requestId": runCmd.RequestID,
		"sessionId": "session-1",
		"category":  "script",
		"action":    "page.evaluate",
	}); err != nil {
		t.Fatal(err)
	}
	<-handlerEntered

	// CancelSession must cancel only session-1's active "run", skipping
	// __destroy-session and leaving session-2 untouched.
	if got := broker.CancelSession("session-1"); got != 1 {
		t.Fatalf("CancelSession(session-1) = %d, want 1", got)
	}
	if got := broker.CancelSession("session-1"); got != 0 {
		t.Fatalf("second CancelSession(session-1) = %d, want 0", got)
	}
	if got := broker.CancelSession(domain.SessionID("")); got != 0 {
		t.Fatalf("CancelSession('') = %d, want 0", got)
	}

	// Mid-script approval handler must unblock promptly.
	select {
	case <-handlerCanceled:
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("approval handler was not canceled by CancelSession")
	}

	// Runtime socket must receive a cancel frame for runCmd.RequestID.
	var cancelMsg wireMessage
	_ = conn.SetReadDeadline(time.Now().Add(browserRuntimeTestTimeout()))
	if err := dec.Decode(&cancelMsg); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	if cancelMsg.Type != "cancel" || cancelMsg.RequestID != runCmd.RequestID {
		t.Fatalf("cancel frame = %#v, want cancel for %q", cancelMsg, runCmd.RequestID)
	}

	// Execute for session-1 "run" must unblock with context.Canceled.
	select {
	case err := <-runErrCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("run Execute error = %v, want context.Canceled", err)
		}
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("run Execute did not unblock after CancelSession")
	}

	// Complete __destroy-session and session-2 normally; both must succeed.
	if err := enc.Encode(wireMessage{Type: "result", RequestID: destroyCmd.RequestID, OK: true, Result: json.RawMessage(`{}`)}); err != nil {
		t.Fatal(err)
	}
	if err := enc.Encode(wireMessage{Type: "result", RequestID: otherCmd.RequestID, OK: true, Result: json.RawMessage(`{"ok":true}`)}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-destroyErrCh:
		if err != nil {
			t.Fatalf("DestroySession failed: %v", err)
		}
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("DestroySession did not complete")
	}
	select {
	case err := <-otherErrCh:
		if err != nil {
			t.Fatalf("session-2 Execute failed: %v", err)
		}
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("session-2 Execute did not complete")
	}
}

type writeDetectConn struct {
	net.Conn
	wrote   bool
	err     error
	closed  bool
	writeFn func([]byte) (int, error)
}

func (c *writeDetectConn) Write(p []byte) (int, error) {
	c.wrote = true
	if c.writeFn != nil {
		return c.writeFn(p)
	}
	if c.err != nil {
		return 0, c.err
	}
	return len(p), nil
}

func (c *writeDetectConn) Close() error {
	c.closed = true
	return c.Conn.Close()
}

func TestBrokerExecuteWriteFailureReturnsUnavailableAndDisconnects(t *testing.T) {
	broker := New(slog.Default())
	serverConn, clientConn := net.Pipe()
	defer func() { _ = clientConn.Close() }()

	failing := &writeDetectConn{Conn: serverConn, err: errors.New("broken pipe")}
	broker.mu.Lock()
	broker.conn = failing
	broker.protocolVersion = ProtocolVersion
	broker.mu.Unlock()

	_, err := broker.Execute(context.Background(), "session-1", "tabs", nil)
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Execute error = %v, want ErrUnavailable (connected=%v, closed=%v)", err, broker.Status().Connected, failing.closed)
	}
	if broker.Status().Connected {
		t.Fatal("broker still reports connected after transport write failure")
	}
	if !failing.closed {
		t.Fatal("failed connection was not closed")
	}

	// Genuine caller cancellation during write still returns context.Canceled.
	broker2 := New(slog.Default())
	sConn, cConn := net.Pipe()
	defer func() {
		_ = sConn.Close()
		_ = cConn.Close()
	}()
	cmdCtx, cancel := context.WithCancel(context.Background())
	cancel()
	healthy := &writeDetectConn{Conn: sConn}
	broker2.mu.Lock()
	broker2.conn = healthy
	broker2.protocolVersion = ProtocolVersion
	broker2.mu.Unlock()
	if _, err := broker2.Execute(cmdCtx, "session-1", "tabs", nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled Execute error = %v, want context.Canceled", err)
	}
	if !broker2.Status().Connected {
		t.Fatal("broker disconnected on canceled write")
	}
}

func TestBrokerExecuteCanceledWritePartialVsZeroBytes(t *testing.T) {
	t.Run("zero-byte canceled write keeps connection open", func(t *testing.T) {
		broker := New(slog.Default())
		serverConn, clientConn := net.Pipe()
		defer func() {
			_ = serverConn.Close()
			_ = clientConn.Close()
		}()

		cmdCtx, cancel := context.WithCancel(context.Background())
		conn := &writeDetectConn{
			Conn: serverConn,
			writeFn: func(_ []byte) (int, error) {
				cancel()
				return 0, os.ErrDeadlineExceeded
			},
		}
		broker.mu.Lock()
		broker.conn = conn
		broker.protocolVersion = ProtocolVersion
		broker.mu.Unlock()

		_, err := broker.Execute(cmdCtx, "session-1", "tabs", nil)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Execute error = %v, want context.Canceled", err)
		}
		if !broker.Status().Connected || conn.closed {
			t.Fatalf("expected connection to stay open on zero-byte canceled write (connected=%v, closed=%v)", broker.Status().Connected, conn.closed)
		}
	})

	t.Run("partial-frame canceled write closes connection", func(t *testing.T) {
		broker := New(slog.Default())
		serverConn, clientConn := net.Pipe()
		defer func() { _ = clientConn.Close() }()

		cmdCtx, cancel := context.WithCancel(context.Background())
		calls := 0
		conn := &writeDetectConn{
			Conn: serverConn,
			writeFn: func(_ []byte) (int, error) {
				calls++
				if calls == 1 {
					cancel()
					return 4, os.ErrDeadlineExceeded
				}
				return 0, errors.New("unexpected second write")
			},
		}
		broker.mu.Lock()
		broker.conn = conn
		broker.protocolVersion = ProtocolVersion
		broker.mu.Unlock()

		_, err := broker.Execute(cmdCtx, "session-1", "tabs", nil)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Execute error = %v, want context.Canceled", err)
		}
		if broker.Status().Connected || !conn.closed {
			t.Fatalf("broker kept corrupted connection open after partial-frame canceled write (connected=%v, closed=%v)", broker.Status().Connected, conn.closed)
		}
	})

	t.Run("complete-frame canceled write sends cancel frame and keeps connection open", func(t *testing.T) {
		broker := New(slog.Default())
		serverConn, clientConn := net.Pipe()
		defer func() {
			_ = serverConn.Close()
			_ = clientConn.Close()
		}()

		var writes []string
		cmdCtx, cancel := context.WithCancel(context.Background())
		conn := &writeDetectConn{
			Conn: serverConn,
			writeFn: func(p []byte) (int, error) {
				writes = append(writes, string(p))
				if len(writes) == 1 {
					cancel()
				}
				return len(p), nil
			},
		}
		broker.mu.Lock()
		broker.conn = conn
		broker.protocolVersion = ProtocolVersion
		broker.mu.Unlock()

		_, err := broker.Execute(cmdCtx, "session-1", "tabs", nil)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Execute error = %v, want context.Canceled", err)
		}
		if !broker.Status().Connected || conn.closed {
			t.Fatalf("broker disconnected after complete-frame canceled write (connected=%v, closed=%v)", broker.Status().Connected, conn.closed)
		}
		if len(writes) != 2 || !strings.Contains(writes[0], `"type":"command"`) || !strings.Contains(writes[1], `"type":"cancel"`) {
			t.Fatalf("writes = %q, want command frame followed by cancel frame", writes)
		}
	})
}

func TestBrokerWriteApprovalReplyFailureDisconnectsLiveCommand(t *testing.T) {
	broker := New(slog.Default())
	serverConn, clientConn := net.Pipe()
	defer func() { _ = clientConn.Close() }()

	conn := &writeDetectConn{
		Conn: serverConn,
		err:  errors.New("broken pipe"),
	}
	cmdCtx, cmdCancel := context.WithCancel(context.Background())
	defer cmdCancel()
	resultCh := make(chan pendingResult, 1)

	broker.mu.Lock()
	broker.conn = conn
	broker.protocolVersion = ProtocolVersion
	broker.pending["req-live"] = &pendingCommand{
		ch:        resultCh,
		conn:      conn,
		sessionID: "session-1",
		action:    "run",
		ctx:       cmdCtx,
		cancel:    cmdCancel,
	}
	broker.mu.Unlock()

	broker.writeApprovalReply(cmdCtx, conn, "chk-1", ApprovalCheckReply{Approved: true})

	if broker.Status().Connected || !conn.closed {
		t.Fatalf("broker stayed connected after live approval-reply write failure (connected=%v, closed=%v)", broker.Status().Connected, conn.closed)
	}
	select {
	case res := <-resultCh:
		if !errors.Is(res.err, ErrUnavailable) {
			t.Fatalf("pending command error = %v, want ErrUnavailable", res.err)
		}
	case <-time.After(time.Second):
		t.Fatal("live command was not settled after approval-reply write failure")
	}

	t.Run("ended command suppresses reply without disconnecting healthy connection", func(t *testing.T) {
		broker2 := New(slog.Default())
		sConn, cConn := net.Pipe()
		defer func() {
			_ = sConn.Close()
			_ = cConn.Close()
		}()
		conn2 := &writeDetectConn{Conn: sConn}
		broker2.mu.Lock()
		broker2.conn = conn2
		broker2.protocolVersion = ProtocolVersion
		broker2.mu.Unlock()

		endedCtx, endedCancel := context.WithCancel(context.Background())
		endedCancel()
		broker2.writeApprovalReply(endedCtx, conn2, "chk-ended", ApprovalCheckReply{Approved: true})

		if conn2.wrote {
			t.Fatal("wrote approval reply for already-ended command")
		}
		if !broker2.Status().Connected || conn2.closed {
			t.Fatalf("disconnected healthy connection when suppressing reply for ended command (connected=%v, closed=%v)", broker2.Status().Connected, conn2.closed)
		}
	})
}

func TestBrokerWriteFrameClosesPartialConnBeforeReleasingWriteGate(t *testing.T) {
	broker := New(slog.Default())
	serverConn, clientConn := net.Pipe()
	defer func() { _ = clientConn.Close() }()

	inWriteA := make(chan struct{})
	releaseWriteA := make(chan struct{})
	var mu sync.Mutex
	closed := false
	writesAfterPartial := 0

	cmdCtx, cancel := context.WithCancel(context.Background())
	conn := &writeDetectConn{
		Conn: serverConn,
		writeFn: func(p []byte) (int, error) {
			mu.Lock()
			isClosed := closed
			mu.Unlock()
			if isClosed {
				return 0, net.ErrClosed
			}
			select {
			case <-inWriteA:
				// Second writer reached conn.Write on an open socket!
				mu.Lock()
				writesAfterPartial++
				mu.Unlock()
				return len(p), nil
			default:
				close(inWriteA)
				<-releaseWriteA
				cancel()
				return 4, os.ErrDeadlineExceeded
			}
		},
	}
	// Wrap Close via a tiny helper so we observe close state under mu.
	tracked := &lockedCloseConn{
		writeDetectConn: conn,
		onClose: func() {
			mu.Lock()
			closed = true
			mu.Unlock()
		},
	}

	broker.mu.Lock()
	broker.conn = tracked
	broker.protocolVersion = ProtocolVersion
	broker.mu.Unlock()

	doneA := make(chan writeOutcome, 1)
	go func() {
		outcome, _ := broker.writeFrame(cmdCtx, tracked, wireMessage{Type: "command", RequestID: "r1", Action: "tabs"})
		doneA <- outcome
	}()
	<-inWriteA

	// Queue Writer B on writeGate while Writer A holds it.
	doneB := make(chan error, 1)
	go func() {
		_, err := broker.writeFrame(context.Background(), tracked, wireMessage{Type: "ping"})
		doneB <- err
	}()
	// Give Writer B a moment to park on <-b.writeGate.
	time.Sleep(20 * time.Millisecond)

	close(releaseWriteA)
	if got := <-doneA; got != writePartial {
		t.Fatalf("Writer A outcome = %v, want writePartial", got)
	}
	errB := <-doneB

	mu.Lock()
	gotWritesAfterPartial := writesAfterPartial
	gotClosed := closed
	mu.Unlock()
	if gotWritesAfterPartial > 0 || errB == nil || !gotClosed {
		t.Fatalf("Writer B appended onto partial stream before close (writesAfterPartial=%d, errB=%v, closed=%v, connected=%v)",
			gotWritesAfterPartial, errB, gotClosed, broker.Status().Connected)
	}

	t.Run("partial transport write error still returns ErrUnavailable", func(t *testing.T) {
		broker2 := New(slog.Default())
		sConn, cConn := net.Pipe()
		defer func() { _ = cConn.Close() }()

		partialBroken := &writeDetectConn{
			Conn: sConn,
			writeFn: func(_ []byte) (int, error) {
				return 4, errors.New("broken pipe")
			},
		}
		broker2.mu.Lock()
		broker2.conn = partialBroken
		broker2.protocolVersion = ProtocolVersion
		broker2.mu.Unlock()

		_, err := broker2.Execute(context.Background(), "session-1", "tabs", nil)
		if !errors.Is(err, ErrUnavailable) {
			t.Fatalf("partial transport write err = %v, want ErrUnavailable", err)
		}
		if broker2.Status().Connected || !partialBroken.closed {
			t.Fatalf("expected disconnect and close after partial transport failure (connected=%v, closed=%v)", broker2.Status().Connected, partialBroken.closed)
		}
	})

	t.Run("partial approval reply disconnects even when parent command cancels mid-write", func(t *testing.T) {
		broker3 := New(slog.Default())
		sConn, cConn := net.Pipe()
		defer func() { _ = cConn.Close() }()

		parentCtx, parentCancel := context.WithCancel(context.Background())
		partialReply := &writeDetectConn{
			Conn: sConn,
			writeFn: func(_ []byte) (int, error) {
				parentCancel()
				return 6, os.ErrDeadlineExceeded
			},
		}
		broker3.mu.Lock()
		broker3.conn = partialReply
		broker3.protocolVersion = ProtocolVersion
		broker3.mu.Unlock()

		broker3.writeApprovalReply(parentCtx, partialReply, "chk-partial", ApprovalCheckReply{Approved: true})
		if broker3.Status().Connected || !partialReply.closed {
			t.Fatalf("expected disconnect and close after partial approval reply (connected=%v, closed=%v)", broker3.Status().Connected, partialReply.closed)
		}
	})
}

type lockedCloseConn struct {
	*writeDetectConn
	onClose func()
}

func (c *lockedCloseConn) Close() error {
	if c.onClose != nil {
		c.onClose()
	}
	return c.writeDetectConn.Close()
}

func TestBrokerExecuteRunRequiresProtocolV4UnderLock(t *testing.T) {
	for _, version := range []int{2, 3} {
		t.Run(fmt.Sprintf("v%d", version), func(t *testing.T) {
			broker := New(slog.Default())
			serverConn, clientConn := net.Pipe()
			defer func() {
				_ = serverConn.Close()
				_ = clientConn.Close()
			}()

			conn := &writeDetectConn{Conn: serverConn}
			broker.mu.Lock()
			broker.conn = conn
			broker.protocolVersion = version
			broker.mu.Unlock()

			_, err := broker.Execute(context.Background(), "session-1", "run", map[string]interface{}{"code": "1"})
			if !errors.Is(err, ErrProtocolUpgradeRequired) {
				t.Fatalf("Execute(run) on v%d error = %v, want ErrProtocolUpgradeRequired", version, err)
			}
			if conn.wrote {
				t.Fatalf("Execute(run) wrote to v%d peer", version)
			}
		})
	}
}

func TestBrokerCancelWriteNonePreservesOtherSessions(t *testing.T) {
	t.Run("occupied writeGate on cancel does not drop connection or other sessions", func(t *testing.T) {
		broker := New(slog.Default())
		serverConn, clientConn := net.Pipe()
		defer func() { _ = clientConn.Close() }()

		cmd1Delivered := make(chan struct{})
		cmd2Delivered := make(chan string, 1)
		var mu sync.Mutex
		closed := false
		var writes int
		conn := &lockedCloseConn{
			writeDetectConn: &writeDetectConn{
				Conn: serverConn,
				writeFn: func(p []byte) (int, error) {
					writes++
					var msg wireMessage
					if err := json.Unmarshal(p, &msg); err == nil && msg.Type == "command" {
						if msg.SessionID == "session-1" {
							close(cmd1Delivered)
						} else if msg.SessionID == "session-2" {
							cmd2Delivered <- msg.RequestID
						}
					}
					return len(p), nil
				},
			},
			onClose: func() {
				mu.Lock()
				closed = true
				mu.Unlock()
			},
		}
		broker.mu.Lock()
		broker.conn = conn
		broker.protocolVersion = ProtocolVersion
		broker.mu.Unlock()

		cmd1Ctx, cmd1Cancel := context.WithCancel(context.Background())
		exec1ErrCh := make(chan error, 1)
		go func() {
			_, err := broker.Execute(cmd1Ctx, "session-1", "tabs", nil)
			exec1ErrCh <- err
		}()
		<-cmd1Delivered

		exec2ResCh := make(chan error, 1)
		go func() {
			_, err := broker.Execute(context.Background(), "session-2", "tabs", nil)
			exec2ResCh <- err
		}()
		req2ID := <-cmd2Delivered

		// Hold writeGate across the 1s cancel write timeout so writeFrame returns
		// (writeNone, context.DeadlineExceeded).
		<-broker.writeGate
		cmd1Cancel()
		err := <-exec1ErrCh
		broker.writeGate <- struct{}{}
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Execute error = %v, want context.Canceled", err)
		}
		mu.Lock()
		gotClosed := closed
		mu.Unlock()
		if !broker.Status().Connected || gotClosed {
			t.Fatalf("expected shared connection to remain open on writeNone cancel timeout (connected=%v, closed=%v)", broker.Status().Connected, gotClosed)
		}

		// Session 2's in-flight command must still resolve cleanly.
		broker.resolve(wireMessage{
			Type:      "result",
			RequestID: req2ID,
			OK:        true,
			Result:    json.RawMessage(`{"ok":true}`),
		})
		if err := <-exec2ResCh; err != nil {
			t.Fatalf("session-2 Execute failed after session-1 cancel write timeout: %v", err)
		}
	})

	t.Run("zero-byte write error on cancel frame does not forcibly disconnect", func(t *testing.T) {
		broker := New(slog.Default())
		serverConn, clientConn := net.Pipe()
		defer func() { _ = clientConn.Close() }()

		cmdDelivered := make(chan struct{})
		var writes int
		var mu sync.Mutex
		closed := false
		conn := &lockedCloseConn{
			writeDetectConn: &writeDetectConn{
				Conn: serverConn,
				writeFn: func(p []byte) (int, error) {
					writes++
					if writes == 1 {
						close(cmdDelivered)
						return len(p), nil
					}
					return 0, errors.New("transient zero-byte write error")
				},
			},
			onClose: func() {
				mu.Lock()
				closed = true
				mu.Unlock()
			},
		}
		broker.mu.Lock()
		broker.conn = conn
		broker.protocolVersion = ProtocolVersion
		broker.mu.Unlock()

		cmdCtx, cmdCancel := context.WithCancel(context.Background())
		execErrCh := make(chan error, 1)
		go func() {
			_, err := broker.Execute(cmdCtx, "session-1", "tabs", nil)
			execErrCh <- err
		}()

		<-cmdDelivered
		cmdCancel()
		err := <-execErrCh
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Execute error = %v, want context.Canceled", err)
		}
		mu.Lock()
		gotClosed := closed
		mu.Unlock()
		if !broker.Status().Connected || gotClosed {
			t.Fatalf("expected connection to stay open on writeNone cancel failure (connected=%v, closed=%v)", broker.Status().Connected, gotClosed)
		}
	})
}
