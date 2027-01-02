package httpd

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
)

func TestVerifyRunTakesOnlyThePersonsSignIn(t *testing.T) {
	m, port := startLoopbackLAN(t)
	dial := func(password string) (*websocket.Conn, int) {
		conn, resp, _ := websocket.Dial(t.Context(), fmt.Sprintf("ws://127.0.0.1:%d%s", port, verifyRunPath), //nolint:bodyclose // Dial closes it
			&websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + password}}})
		return conn, resp.StatusCode
	}
	if _, status := dial("secret12"); status != http.StatusNotFound {
		t.Errorf("a daemon that cannot test: HTTP %d", status)
	}
	ended := make(chan struct{})
	var on atomic.Bool
	m.UseVerifyHost(func(_ context.Context, conn io.ReadWriter) error {
		defer close(ended)
		_, err := io.Copy(conn, conn)
		return err
	}, func(context.Context) bool { return on.Load() })
	if _, status := dial("secret12"); status != http.StatusForbidden {
		t.Errorf("with Test suite off here: HTTP %d", status)
	}
	on.Store(true)
	if _, status := dial("wrong"); status != http.StatusUnauthorized {
		t.Errorf("a wrong password: HTTP %d", status)
	}
	request, err := http.NewRequestWithContext(requestscope.WithCredential(t.Context(), requestscope.Credential{Kind: requestscope.CredentialAgent}), http.MethodGet, verifyRunPath, http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	answer := &statusRecorder{header: http.Header{}}
	m.serveVerifyRun(answer, request)
	if answer.status != http.StatusForbidden {
		t.Errorf("an agent's token: HTTP %d", answer.status)
	}

	ws, _ := dial("secret12")
	if ws == nil {
		t.Fatal("no connection")
	}
	conn := websocket.NetConn(t.Context(), ws, websocket.MessageBinary)
	if _, err := conn.Write([]byte("change")); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len("change"))
	if _, err := io.ReadFull(conn, got); err != nil || string(got) != "change" {
		t.Fatalf("got %q, %v", got, err)
	}
	_ = conn.Close()
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		t.Fatal("the test goes on without the computer that asked for it")
	}
}

type statusRecorder struct {
	header http.Header
	status int
}

func (r *statusRecorder) Header() http.Header         { return r.header }
func (r *statusRecorder) Write(p []byte) (int, error) { return len(p), nil }
func (r *statusRecorder) WriteHeader(status int)      { r.status = status }
