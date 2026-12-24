package browserruntime

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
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

	// An oversized command fails alone: the runtime stays connected.
	_, err = broker.Execute(context.Background(), "session-1", "fill", map[string]interface{}{"text": strings.Repeat("x", maxRuntimeFrameBytes)})
	var tooLarge CommandError
	if !errors.As(err, &tooLarge) || tooLarge.Code != "BROWSER_COMMAND_TOO_LARGE" || !broker.Status().Connected {
		t.Fatalf("error = %v, connected = %v", err, broker.Status().Connected)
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
		{"other protocol", `{"type":"hello","version":4,"token":"expected-token"}`, "BROWSER_RUNTIME_PROTOCOL_MISMATCH"},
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
	err := broker.write(ctx, client, wireMessage{Type: "cancel", RequestID: "blocked"})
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

func TestBrokerForceDestroySessionReplaysOnReconnect(t *testing.T) {
	broker := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = broker.Serve(ctx, ln) }()

	if err := broker.ForceDestroySession(context.Background(), "deleted-1"); err != nil {
		t.Fatalf("ForceDestroySession while disconnected = %v, want nil", err)
	}

	first, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	enc1 := json.NewEncoder(first)
	dec1 := json.NewDecoder(first)
	handshake(t, enc1, dec1, "")
	_ = first.SetReadDeadline(time.Now().Add(2 * time.Second))
	var cmd1 wireMessage
	if err := dec1.Decode(&cmd1); err != nil {
		t.Fatalf("first reconnect decode: %v", err)
	}
	if cmd1.Type != "command" || cmd1.SessionID != "deleted-1" || cmd1.Action != "__destroy-session" || cmd1.Args["force"] != true {
		t.Fatalf("first reconnect command = %#v", cmd1)
	}
	_ = first.Close()
	deadline := time.Now().Add(2 * time.Second)
	for broker.Status().Connected {
		if time.Now().After(deadline) {
			t.Fatal("broker did not observe first disconnect")
		}
		time.Sleep(time.Millisecond)
	}

	second, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	enc2 := json.NewEncoder(second)
	dec2 := json.NewDecoder(second)
	handshake(t, enc2, dec2, "")
	_ = second.SetReadDeadline(time.Now().Add(2 * time.Second))
	var cmd2 wireMessage
	if err := dec2.Decode(&cmd2); err != nil {
		t.Fatalf("second reconnect decode: %v", err)
	}
	if cmd2.Type != "command" || cmd2.SessionID != "deleted-1" || cmd2.Action != "__destroy-session" || cmd2.Args["force"] != true {
		t.Fatalf("second reconnect command = %#v", cmd2)
	}
	if err := enc2.Encode(wireMessage{
		Type:      "result",
		RequestID: cmd2.RequestID,
		OK:        true,
		Result:    json.RawMessage(`{"destroyed":true}`),
	}); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for {
		broker.mu.Lock()
		remaining := len(broker.pendingForceDestroys)
		broker.mu.Unlock()
		if remaining == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("pendingForceDestroys did not clear after ack: %d", remaining)
		}
		time.Sleep(time.Millisecond)
	}
	_ = second.Close()
	deadline = time.Now().Add(2 * time.Second)
	for broker.Status().Connected {
		if time.Now().After(deadline) {
			t.Fatal("broker did not observe second disconnect")
		}
		time.Sleep(time.Millisecond)
	}

	third, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = third.Close() }()
	enc3 := json.NewEncoder(third)
	dec3 := json.NewDecoder(third)
	handshake(t, enc3, dec3, "")
	waitConnected(t, broker)

	errCh := make(chan error, 1)
	go func() {
		_, err := broker.Execute(context.Background(), "live-1", "snapshot", nil)
		errCh <- err
	}()
	_ = third.SetReadDeadline(time.Now().Add(2 * time.Second))
	var cmd3 wireMessage
	if err := dec3.Decode(&cmd3); err != nil {
		t.Fatalf("third reconnect decode: %v", err)
	}
	if cmd3.Action != "snapshot" || cmd3.SessionID != "live-1" {
		t.Fatalf("expected snapshot after acked force destroy, got %#v", cmd3)
	}
	if err := enc3.Encode(wireMessage{
		Type:      "result",
		RequestID: cmd3.RequestID,
		OK:        true,
		Result:    json.RawMessage(`{}`),
	}); err != nil {
		t.Fatal(err)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("Execute snapshot = %v", err)
	}
}

// pipeBroker connects a broker to one end of a pipe without the serve loop,
// so the test plays the runtime and answers by calling resolve.
func pipeBroker(t *testing.T) (*Broker, *json.Decoder) {
	t.Helper()
	broker := New(nil)
	brokerConn, runtimeConn := net.Pipe()
	t.Cleanup(func() {
		_ = brokerConn.Close()
		_ = runtimeConn.Close()
	})
	broker.mu.Lock()
	broker.conn = brokerConn
	broker.connectedAt = time.Now().UTC()
	broker.mu.Unlock()
	return broker, json.NewDecoder(runtimeConn)
}

func TestBrokerExecuteSettledWaitsForTheRuntimeToStop(t *testing.T) {
	broker, dec := pipeBroker(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	errCh := make(chan error, 1)
	go func() {
		_, err := broker.ExecuteSettled(ctx, time.Minute, "session-1", "wait", nil)
		errCh <- err
	}()
	var command, cancelFrame wireMessage
	if err := dec.Decode(&command); err != nil {
		t.Fatal(err)
	}
	waitPendingRequest(t, broker, command.RequestID)
	cancel()
	if err := dec.Decode(&cancelFrame); err != nil || cancelFrame.Type != "cancel" {
		t.Fatalf("cancel frame = %#v, err = %v", cancelFrame, err)
	}
	select {
	case err := <-errCh:
		t.Fatalf("returned before the runtime answered: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	broker.resolve(wireMessage{Type: "result", RequestID: command.RequestID, Error: &CommandError{Code: "BROWSER_COMMAND_CANCELED"}})
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("did not return after the runtime answered")
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if len(broker.pending) != 0 {
		t.Fatalf("pending = %v", broker.pending)
	}
}

func TestBrokerExecuteSettledGivesUpAfterSettle(t *testing.T) {
	broker, dec := pipeBroker(t)
	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, err := broker.ExecuteSettled(ctx, 20*time.Millisecond, "session-1", "wait", nil)
		errCh <- err
	}()
	var command, cancelFrame wireMessage
	if err := dec.Decode(&command); err != nil {
		t.Fatal(err)
	}
	waitPendingRequest(t, broker, command.RequestID)
	cancel()
	_ = dec.Decode(&cancelFrame)
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("did not give up after settle")
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if len(broker.pending) != 0 {
		t.Fatalf("pending = %v", broker.pending)
	}
}

// A relayed session's end may arrive while Chrome is away: the teardown must
// wait for the reconnect instead of being dropped.
func TestBrokerForceDestroyQueuesWhileDisconnected(t *testing.T) {
	broker := New(nil)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := broker.ForceDestroySession(ctx, "cloud-abc"); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v", err)
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if _, queued := broker.pendingForceDestroys["cloud-abc"]; !queued {
		t.Fatal("teardown was not queued for the reconnect")
	}
}

// A cancel that cannot be written never reaches the runtime, which may keep
// running the command: the settled wait must still hold.
func TestBrokerExecuteSettledWaitsWhenTheCancelCannotBeSent(t *testing.T) {
	broker, dec := pipeBroker(t)
	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, err := broker.ExecuteSettled(ctx, time.Minute, "session-1", "wait", nil)
		errCh <- err
	}()
	var command wireMessage
	if err := dec.Decode(&command); err != nil {
		t.Fatal(err)
	}
	waitPendingRequest(t, broker, command.RequestID)
	cancel()
	// Nobody reads the pipe, so the cancel's write gives up after its second.
	select {
	case err := <-errCh:
		t.Fatalf("returned although the runtime never heard the cancel: %v", err)
	case <-time.After(1500 * time.Millisecond):
	}
	broker.resolve(wireMessage{Type: "result", RequestID: command.RequestID, OK: true})
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(browserRuntimeTestTimeout()):
		t.Fatal("did not return after the runtime answered")
	}
}
