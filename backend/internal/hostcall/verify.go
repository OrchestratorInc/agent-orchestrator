package hostcall

import (
	"context"
	"fmt"
	"net"
	"net/http"
)

// DialVerify opens a connection on which h's daemon tests a change, after a
// check of h's identity. ctx also ends the connection, and with it the test.
func DialVerify(ctx context.Context, client *http.Client, h Host) (net.Conn, error) {
	if err := CheckIdentity(ctx, client, h); err != nil {
		return nil, err
	}
	conn, status, _, err := dial(ctx, client, h, "/api/v1/verify-run")
	switch {
	case conn != nil || err != nil:
		return conn, err
	case status == http.StatusNotFound || status == http.StatusMethodNotAllowed:
		return nil, &RefusedError{Message: "its Orchestrator is too old to test for another computer; update it there"}
	}
	return nil, &RefusedError{Message: fmt.Sprintf("it refused the test (HTTP %d)", status)}
}
