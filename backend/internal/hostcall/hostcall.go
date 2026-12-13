// Package hostcall calls another of the user's Orchestrator daemons with an
// address and token the user already holds for it. Every call first checks
// that the address answers as the expected machine (ADR 0003), and no redirect
// is followed, so the token never reaches another machine.
package hostcall

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Host is a machine to call: its ID, its name, its address and a token it accepts.
type Host struct {
	HostID string `json:"hostId"`
	Label  string `json:"label"`
	URL    string `json:"url"`
	Token  string `json:"token"`
}

var (
	// ErrOtherMachine means the address answers as another machine.
	ErrOtherMachine = errors.New("the address reaches another machine")
	// ErrIncompatible means the daemon speaks another API version.
	ErrIncompatible = errors.New("incompatible Orchestrator version")
)

// UnreachableError is a daemon that did not answer. From CheckIdentity it
// means nothing was sent; from Do, the request may have arrived.
type UnreachableError struct {
	// Offline is set when the daemon's tunnel reports it down.
	Offline bool
	Err     error
}

func (e *UnreachableError) Error() string {
	if e.Offline {
		return "offline"
	}
	return e.Err.Error()
}

func (e *UnreachableError) Unwrap() error { return e.Err }

// statusOriginDown is what a Cloudflare tunnel answers when the daemon behind it is down.
const statusOriginDown = 530

// NewClient copies base with timeout and with redirects refused.
func NewClient(base *http.Client, timeout time.Duration) *http.Client {
	client := *base
	client.Timeout = timeout
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &client
}

// CheckIdentity refuses an address that does not answer as h.
func CheckIdentity(ctx context.Context, client *http.Client, h Host) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base(h)+"/api/v1/identity", http.NoBody)
	if err != nil {
		return err
	}
	resp, err := client.Do(req) // #nosec G704 -- the caller holds this address and token for this machine.
	if err != nil {
		return &UnreachableError{Err: err}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == statusOriginDown {
		return &UnreachableError{Offline: true}
	}
	var identity struct {
		HostID     string `json:"hostId"`
		APIVersion int    `json:"apiVersion"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&identity) != nil || identity.HostID != h.HostID {
		return ErrOtherMachine
	}
	if identity.APIVersion != 1 {
		return ErrIncompatible
	}
	return nil
}

// Do checks h's identity, then sends one request with h's token.
func Do(ctx context.Context, client *http.Client, h Host, method, path string, body io.Reader, header http.Header) (*http.Response, error) {
	if err := CheckIdentity(ctx, client, h); err != nil {
		return nil, err
	}
	if body == nil {
		body = http.NoBody
	}
	req, err := http.NewRequestWithContext(ctx, method, base(h)+path, body)
	if err != nil {
		return nil, err
	}
	for name, values := range header {
		req.Header[name] = values
	}
	req.Header.Set("Authorization", "Bearer "+h.Token)
	req.Header.Set("X-AO-Expected-Host-ID", h.HostID)
	resp, err := client.Do(req) // #nosec G704 -- the caller holds this address and token for this machine.
	if err != nil {
		return nil, &UnreachableError{Err: err}
	}
	if resp.StatusCode == statusOriginDown {
		_ = resp.Body.Close()
		return nil, &UnreachableError{Offline: true}
	}
	return resp, nil
}

func base(h Host) string { return strings.TrimRight(h.URL, "/") }
