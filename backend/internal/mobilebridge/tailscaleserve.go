package mobilebridge

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"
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
// It replaces only its own or a dead loopback target, so it is safe on every
// listener start — which is how the caller avoids a proxy left on a dead port.
// A failure carries what the tailscale CLI printed.
func (s *Serve) Apply(ctx context.Context, bridgePort int) error {
	target := bridgeTarget(bridgePort)
	holder, err := s.Holder(ctx)
	if err != nil {
		return err
	}
	if holder != "" && holder != target {
		return &ServePortTakenError{Holder: holder}
	}
	_, err = s.run(ctx, "serve", "--bg", "--https=443", target)
	return err
}

// Clear removes the :443 proxy unless another app's live target holds it.
// Idempotent: tailscale treats turning off an unset proxy as success.
func (s *Serve) Clear(ctx context.Context, bridgePort int) error {
	if holder, err := s.Holder(ctx); err == nil && holder != "" && holder != bridgeTarget(bridgePort) {
		return nil
	}
	if _, err := s.run(ctx, "serve", "--https=443", "off"); err != nil {
		return fmt.Errorf("tailscale serve --https=443 off: %w", err)
	}
	return nil
}

// Target reports the local port :443 currently proxies to, or 0 when unset or
// undeterminable. Callers compare it against the live bridge port to detect a
// stale config left by a crash or an out-of-band edit.
func (s *Serve) Target(ctx context.Context) int {
	out, err := s.run(ctx, "serve", "status", "--json")
	if err != nil {
		return 0
	}
	var parsed struct {
		Web map[string]struct {
			Handlers map[string]struct{ Proxy string } `json:"Handlers"`
		} `json:"Web"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return 0
	}
	// parsed.Web is keyed "hostname:port". A user may also run `tailscale serve`
	// for something unrelated on another port (e.g. --https=8443); skip any site
	// not on :443 so its handler is never mistaken for AO's proxy target — Go
	// map iteration order would otherwise make that pick random.
	for key, site := range parsed.Web {
		if !strings.HasSuffix(key, ":443") {
			continue
		}
		for _, h := range site.Handlers {
			u, err := url.Parse(h.Proxy)
			if err != nil {
				continue
			}
			if port, err := strconv.Atoi(u.Port()); err == nil {
				return port
			}
		}
	}
	return 0
}

// Holder reports what already serves the root of the tailnet's HTTPS :443 —
// a proxy target, a path, or a TCP forward — or "" when nothing does, or only a
// loopback proxy whose port has no listener left (an unclean exit leaves one).
func (s *Serve) Holder(ctx context.Context) (string, error) {
	out, err := s.run(ctx, "serve", "status", "--json")
	if err != nil || len(strings.TrimSpace(string(out))) == 0 {
		return "", err
	}
	var parsed struct {
		TCP map[string]struct{ TCPForward string } `json:"TCP"`
		Web map[string]struct {
			Handlers map[string]struct{ Proxy, Path, Text string } `json:"Handlers"`
		} `json:"Web"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return "", err
	}
	if forward := parsed.TCP["443"].TCPForward; forward != "" {
		return forward, nil
	}
	for key, site := range parsed.Web {
		root, ok := site.Handlers["/"]
		if !strings.HasSuffix(key, ":443") || !ok {
			continue
		}
		switch {
		case root.Proxy != "" && deadLoopbackProxy(root.Proxy):
			return "", nil
		case root.Proxy != "":
			return root.Proxy, nil
		case root.Path != "":
			return root.Path, nil
		}
		return key, nil
	}
	return "", nil
}

func deadLoopbackProxy(proxy string) bool {
	u, err := url.Parse(proxy)
	if err != nil || u.Port() == "" {
		return false
	}
	if host := u.Hostname(); host != "localhost" && !net.ParseIP(host).IsLoopback() {
		return false
	}
	conn, err := net.DialTimeout("tcp", u.Host, 300*time.Millisecond)
	if err != nil {
		return true
	}
	conn.Close()
	return false
}
