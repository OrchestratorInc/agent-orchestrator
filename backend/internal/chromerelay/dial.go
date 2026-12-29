package chromerelay

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// HostDialer connects as this machine: the account token digest and, when
// the host key can be read, its signature, the same proof the machine's
// other AO Cloud requests carry.
type HostDialer struct {
	ControlPlaneURL string
	HostID          string
	// StatePath is the Connect Mobile state, read on every dial: linking and
	// unlinking change it while the daemon runs.
	StatePath string
}

// relayHandshakeTimeout bounds the WebSocket handshake only; the connection
// itself stays open.
const relayHandshakeTimeout = 15 * time.Second

// Dial opens the relay connection. It returns ErrRefused when the machine is
// not linked to an account or AO Cloud refuses it.
func (d HostDialer) Dial(ctx context.Context) (*websocket.Conn, error) {
	if d.HostID == "" {
		return nil, fmt.Errorf("%w: this machine has no host id", ErrRefused)
	}
	state, err := mobilebridge.Load(d.StatePath)
	if err != nil {
		return nil, fmt.Errorf("read link state: %w", err)
	}
	if state.AccountTokenHash == "" {
		return nil, fmt.Errorf("%w: this machine is not linked to an Orchestrator account", ErrRefused)
	}
	target, err := mobilebridge.ControlPlaneTarget(d.ControlPlaneURL, "/api/cloud/v1/remote-hosts/"+url.PathEscape(d.HostID)+"/chrome-relay")
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, http.NoBody)
	if err != nil {
		return nil, err
	}
	mobilebridge.AuthorizeHostRequest(req, nil, state.AccountTokenHash, d.StatePath)
	header := req.Header.Clone()
	header.Del("Content-Type")

	dialCtx, cancel := context.WithTimeout(ctx, relayHandshakeTimeout)
	defer cancel()
	// websocket.Dial owns the response body: nil on success, an in-memory
	// copy on failure, so there is nothing to close.
	conn, resp, err := websocket.Dial(dialCtx, websocketURL(target), &websocket.DialOptions{ //nolint:bodyclose // See above.
		HTTPHeader: header,
		// No redirect: it would carry the host digest elsewhere.
		HTTPClient: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	})
	if err != nil {
		if resp != nil && RefusedStatus(resp.StatusCode) {
			return nil, fmt.Errorf("%w: Orchestrator Cloud answered %d", ErrRefused, resp.StatusCode)
		}
		return nil, err
	}
	return conn, nil
}

// websocketURL maps the https (or development http) target to wss (or ws).
func websocketURL(target string) string {
	if rest, ok := strings.CutPrefix(target, "https://"); ok {
		return "wss://" + rest
	}
	if rest, ok := strings.CutPrefix(target, "http://"); ok {
		return "ws://" + rest
	}
	return target
}
