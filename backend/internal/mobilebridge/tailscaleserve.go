package mobilebridge

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Serve drives the tailnet-only HTTPS proxy that fronts the Connect Mobile
// bridge, so phones reach it over TLS with Tailscale's certificate instead of
// plaintext HTTP. Tailnet-only: this is `serve`, never `funnel`, so nothing is
// exposed publicly.
type Serve struct {
	// Run is the CLI runner; nil means the real tailscale binary.
	Run TailscaleRunner
}

// NewServe returns a Serve backed by the real tailscale CLI.
func NewServe() *Serve { return &Serve{} }

func (s *Serve) run(ctx context.Context, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, tailscaleTimeout)
	defer cancel()
	if s.Run != nil {
		return s.Run(ctx, args...)
	}
	return execTailscale(ctx, args...)
}

// ServePortTakenError means another app already serves the tailnet's HTTPS
// :443, which Apply never replaces.
type ServePortTakenError struct{ Holder string }

func (e *ServePortTakenError) Error() string {
	return "tailscale serve --https=443 is already used by " + e.Holder
}

func bridgeTarget(bridgePort int) string {
	return fmt.Sprintf("http://127.0.0.1:%d", bridgePort)
}

// Apply points the tailnet's HTTPS :443 proxy at the given local bridge port.
// It replaces only an unset route, its own target, or the route Orchestrator
// recorded installing at ownedPort (0 when it owns none), so it is safe on
// every listener start — which is how the caller moves its route off a port
// it no longer listens on. A failure carries what the tailscale CLI printed.
func (s *Serve) Apply(ctx context.Context, bridgePort, ownedPort int) error {
	target := bridgeTarget(bridgePort)
	holder, err := s.Holder(ctx)
	if err != nil {
		return err
	}
	if holder != "" && holder != target && !owns(holder, ownedPort) {
		return &ServePortTakenError{Holder: holder}
	}
	_, err = s.run(ctx, "serve", "--bg", "--https=443", target)
	return err
}

// Clear removes the :443 proxy only when it is the route Orchestrator recorded
// installing at ownedPort; another app's route stays, live or not.
// Idempotent: tailscale treats turning off an unset proxy as success.
func (s *Serve) Clear(ctx context.Context, ownedPort int) error {
	if holder, err := s.Holder(ctx); err == nil && holder != "" && !owns(holder, ownedPort) {
		return nil
	}
	if _, err := s.run(ctx, "serve", "--https=443", "off"); err != nil {
		return errors.Errorf("tailscale serve --https=443 off: %w", err)
	}
	return nil
}

// Target reports the local port :443 currently proxies to, or 0 when unset or
// undeterminable. Callers compare it against the live bridge port to detect a
// stale config left by a crash or an out-of-band edit.
func (s *Serve) Target(ctx context.Context) int {
	_, _, root, err := s.root(ctx)
	if err != nil || root == nil {
		return 0
	}
	u, err := url.Parse(root.Proxy)
	if err != nil {
		return 0
	}
	port, _ := strconv.Atoi(u.Port())
	return port
}

func owns(holder string, ownedPort int) bool {
	return ownedPort != 0 && holder == bridgeTarget(ownedPort)
}

// Holder reports what already serves the root of the tailnet's HTTPS :443 —
// a proxy target, a path, or a TCP forward — or "" when nothing does.
func (s *Serve) Holder(ctx context.Context) (string, error) {
	key, forward, root, err := s.root(ctx)
	switch {
	case err != nil:
		return "", err
	case forward != "":
		return forward, nil
	case root == nil:
		return "", nil
	case root.Proxy != "":
		return root.Proxy, nil
	case root.Path != "":
		return root.Path, nil
	}
	return key, nil
}

type serveHandler struct{ Proxy, Path, Text string }

// root reads this computer's :443 root handler under its current tailnet name.
func (s *Serve) root(ctx context.Context) (key, forward string, root *serveHandler, err error) {
	out, err := s.run(ctx, "serve", "status", "--json")
	if err != nil || strings.TrimSpace(string(out)) == "" {
		return "", "", nil, err
	}
	var parsed struct {
		TCP map[string]struct{ TCPForward string } `json:"TCP"`
		Web map[string]struct {
			Handlers map[string]serveHandler `json:"Handlers"`
		} `json:"Web"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return "", "", nil, err
	}
	key = queryTailscale(ctx, s.run).Name + ":443"
	if handler, ok := parsed.Web[key].Handlers["/"]; ok {
		root = &handler
	}
	return key, parsed.TCP["443"].TCPForward, root, nil
}
