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

	secondServer, secondClient := net.Pipe()
	defer secondClient.Close()
	go broker.ServeConn(context.Background(), secondServer)
	lentHello(t, secondClient, []string{"browser"})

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
