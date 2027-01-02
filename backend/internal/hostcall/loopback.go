package hostcall

import (
	"context"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// RefusedError is a daemon that answered but opened no connection.
type RefusedError struct{ Message string }

func (e *RefusedError) Error() string { return e.Message }

// DialLoopback connects to a port on h's own loopback interface through its
// daemon, after a check of h's identity. ctx also ends the connection.
func DialLoopback(ctx context.Context, client *http.Client, h Host, port int) (net.Conn, error) {
	if err := CheckIdentity(ctx, client, h); err != nil {
		return nil, err
	}
	conn, status, answer, err := dial(ctx, client, h, "/api/v1/loopback-tunnel?port="+strconv.Itoa(port))
	switch {
	case conn != nil || err != nil:
		return conn, err
	case status == http.StatusForbidden && answer != "":
		return nil, &RefusedError{Message: strings.TrimSpace(answer)}
	}
	return nil, errors.Errorf("open a connection to port %d: HTTP %d", port, status)
}

// dial opens a connection at path of h's daemon. Without a connection and an
// error, status and answer are what the daemon said instead; answer is empty
// unless it is a refusal in words.
func dial(ctx context.Context, client *http.Client, h Host, path string) (conn net.Conn, status int, answer string, err error) {
	ws, resp, err := websocket.Dial(ctx, base(h)+path, &websocket.DialOptions{ //nolint:bodyclose // Dial closes it
		HTTPClient:      client,
		HTTPHeader:      http.Header{"Authorization": {"Bearer " + h.Token}, "X-AO-Expected-Host-ID": {h.HostID}},
		CompressionMode: websocket.CompressionDisabled,
	})
	switch {
	case err == nil:
		return websocket.NetConn(ctx, ws, websocket.MessageBinary), 0, "", nil
	case resp == nil:
		return nil, 0, "", &UnreachableError{Err: err}
	case resp.StatusCode == statusOriginDown:
		return nil, 0, "", &UnreachableError{Offline: true}
	case resp.Header.Get("X-AO-Loopback-Refused") != "":
		message, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<10))
		answer = string(message)
	}
	return nil, resp.StatusCode, answer, nil
}
