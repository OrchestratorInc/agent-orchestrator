package browserruntime

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"reflect"
	"sync"
	"testing"
	"time"
)

type rowsRecorder struct {
	mu   sync.Mutex
	seen [][]string
}

func (r *rowsRecorder) record(_ net.Conn, rows []string) {
	r.mu.Lock()
	r.seen = append(r.seen, rows)
	r.mu.Unlock()
}

func (r *rowsRecorder) waitFor(t *testing.T, n int) [][]string {
	t.Helper()
	deadline := time.Now().Add(browserRuntimeTestTimeout())
	for {
		r.mu.Lock()
		seen := append([][]string(nil), r.seen...)
		r.mu.Unlock()
		if len(seen) >= n {
			return seen
		}
		if time.Now().After(deadline) {
			t.Fatalf("OnRows calls = %v, want at least %d", seen, n)
		}
		time.Sleep(time.Millisecond)
	}
}

func lentHello(t *testing.T, conn net.Conn, rows []string) (*json.Encoder, *json.Decoder) {
	t.Helper()
	enc, dec := json.NewEncoder(conn), json.NewDecoder(conn)
	if err := enc.Encode(wireMessage{Type: "hello", Version: ProtocolVersion, Rows: rows}); err != nil {
		t.Fatal(err)
	}
	var reply wireMessage
	if err := dec.Decode(&reply); err != nil {
		t.Fatal(err)
	}
	if reply.Type != "hello-ok" {
		t.Fatalf("first frame = %#v, want hello-ok", reply)
	}
	return enc, dec
}

func TestServeConnHelloWithEmptyToken(t *testing.T) {
	broker := New(nil, "")
	rows := &rowsRecorder{}
	broker.OnRows(rows.record)
	server, client := net.Pipe()
	defer client.Close()
	go broker.ServeConn(context.Background(), server)

	lentHello(t, client, []string{"browser"})
	waitConnected(t, broker)
	if got := rows.waitFor(t, 1)[0]; !reflect.DeepEqual(got, []string{"browser"}) {
		t.Fatalf("OnRows = %v, want [browser]", got)
	}
}

func TestRowsMessageCallsOnRows(t *testing.T) {
	broker := New(nil, "")
	rows := &rowsRecorder{}
	broker.OnRows(rows.record)
	server, client := net.Pipe()
	defer client.Close()
	go broker.ServeConn(context.Background(), server)

	enc, _ := lentHello(t, client, []string{"browser", "screen"})
	if err := enc.Encode(map[string]any{"type": "rows", "rows": []string{}}); err != nil {
		t.Fatal(err)
	}
	if got := rows.waitFor(t, 2)[1]; len(got) != 0 {
		t.Fatalf("second OnRows = %v, want empty", got)
	}
}

func TestServeConnReplacesPreviousConn(t *testing.T) {
	broker := New(nil, "")
	firstServer, firstClient := net.Pipe()
	defer firstClient.Close()
	go broker.ServeConn(context.Background(), firstServer)
	_, firstDec := lentHello(t, firstClient, []string{"browser"})
	// hello-ok goes out before the conn is published; a later publish would replace the second conn.
	for deadline := time.Now().Add(5 * time.Second); !broker.Status().Connected; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("first conn never connected")
		}
	}

	secondServer, secondClient := net.Pipe()
	defer secondClient.Close()
	go broker.ServeConn(context.Background(), secondServer)
	secondEnc, secondDec := lentHello(t, secondClient, []string{"browser"})
	go func() {
		for {
			var ping wireMessage
			if secondDec.Decode(&ping) != nil {
				return
			}
			if ping.Type == "ping" {
				_ = secondEnc.Encode(wireMessage{Type: "pong"})
			}
		}
	}()

	var msg wireMessage
	for {
		err := firstDec.Decode(&msg)
		if err == nil {
			continue
		}
		if !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("first conn read err = %v, want EOF", err)
		}
		break
	}
	if !broker.Status().Connected {
		t.Fatal("broker lost the replacement connection")
	}
}

func TestDetachStopsCommandsWithoutClosingTheConnection(t *testing.T) {
	broker := New(nil, "")
	server, client := net.Pipe()
	defer client.Close()
	go broker.ServeConn(context.Background(), server)
	_, dec := lentHello(t, client, []string{"screen"})
	waitConnected(t, broker)

	broker.Detach(server)
	if broker.Status().Connected {
		t.Fatal("still connected after Detach")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := broker.Execute(ctx, "s1", "snapshot", nil); err == nil {
		t.Fatal("Execute succeeded with no connection")
	}
	_ = client.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	var msg wireMessage
	err := dec.Decode(&msg)
	if err == nil {
		t.Fatalf("detached connection received %+v", msg)
	}
	var timeout net.Error
	if !errors.As(err, &timeout) || !timeout.Timeout() {
		t.Fatalf("detached connection read err = %v; want it still open", err)
	}
}

func TestQueuedCommandIsNotWrittenAfterDetach(t *testing.T) {
	broker := New(nil, "")
	server, client := net.Pipe()
	defer client.Close()
	go broker.ServeConn(context.Background(), server)
	_, dec := lentHello(t, client, []string{"screen"})
	waitConnected(t, broker)
	commands := make(chan wireMessage, 4)
	go func() {
		for {
			var msg wireMessage
			if dec.Decode(&msg) != nil {
				return
			}
			if msg.Type == "command" {
				commands <- msg
			}
		}
	}()

	<-broker.writeGate
	done := make(chan error, 1)
	go func() {
		_, err := broker.Execute(context.Background(), "s1", "click", nil)
		done <- err
	}()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		broker.mu.Lock()
		queued := len(broker.pending)
		broker.mu.Unlock()
		if queued == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("command never queued")
		}
	}
	detached := make(chan struct{})
	go func() {
		broker.Detach(server)
		close(detached)
	}()
	for deadline := time.Now().Add(5 * time.Second); broker.Status().Connected; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("Detach never took the connection out of dispatch")
		}
	}
	broker.writeGate <- struct{}{}
	<-detached
	if err := <-done; !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Execute = %v; want ErrUnavailable", err)
	}
	select {
	case msg := <-commands:
		t.Fatalf("detached connection received %+v", msg)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestDetachWaitsForAnInterruptedWrite(t *testing.T) {
	broker := New(nil, "")
	server, client := net.Pipe()
	defer client.Close()
	go broker.ServeConn(context.Background(), server)
	lentHello(t, client, []string{"screen"})
	waitConnected(t, broker)

	done := make(chan error, 1)
	go func() {
		_, err := broker.Execute(context.Background(), "s1", "click", nil)
		done <- err
	}()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		broker.mu.Lock()
		writing := broker.writing == server
		broker.mu.Unlock()
		if writing {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("command never started writing")
		}
	}
	started := time.Now()
	broker.Detach(server)
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("Detach waited %v for a stuck write", waited)
	}
	if err := <-done; !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Execute = %v; want ErrUnavailable", err)
	}
}

type pausedDeadlineConn struct {
	net.Conn
	once    sync.Once
	paused  chan struct{}
	release chan struct{}
}

func (c *pausedDeadlineConn) SetWriteDeadline(t time.Time) error {
	if time.Until(t) > time.Second {
		c.once.Do(func() {
			close(c.paused)
			<-c.release
		})
	}
	return c.Conn.SetWriteDeadline(t)
}

func TestDetachDuringWriteSetupStillInterruptsTheWrite(t *testing.T) {
	broker := New(nil, "")
	pipe, client := net.Pipe()
	defer client.Close()
	server := &pausedDeadlineConn{Conn: pipe, paused: make(chan struct{}), release: make(chan struct{})}
	go broker.ServeConn(context.Background(), server)
	lentHello(t, client, []string{"screen"})
	waitConnected(t, broker)

	done := make(chan error, 1)
	go func() {
		_, err := broker.Execute(context.Background(), "s1", "click", nil)
		done <- err
	}()
	<-server.paused
	detached := make(chan time.Duration, 1)
	go func() {
		started := time.Now()
		broker.Detach(server)
		detached <- time.Since(started)
	}()
	time.Sleep(100 * time.Millisecond)
	close(server.release)
	select {
	case <-detached:
	case <-time.After(2 * time.Second):
		t.Fatal("Detach waited for the full write deadline")
	}
	if err := <-done; !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Execute = %v; want ErrUnavailable", err)
	}
}
