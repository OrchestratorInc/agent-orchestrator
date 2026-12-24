package mobilebridge

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"testing"
)

const serveStatusJSON = `{
  "TCP": {"443": {"HTTPS": true}},
  "Web": {"prasads-macbook-pro.tail057d04.ts.net:443": {
    "Handlers": {"/": {"Proxy": "http://127.0.0.1:54014"}}}}
}`

type recordingRunner struct {
	calls [][]string
	out   string
	err   error
}

func (r *recordingRunner) run(ctx context.Context, args ...string) ([]byte, error) {
	r.calls = append(r.calls, args)
	if strings.Join(args, " ") == "status --json" {
		return selfStatus("prasads-macbook-pro.tail057d04.ts.net"), nil
	}
	return []byte(r.out), r.err
}

func selfStatus(name string) []byte {
	return []byte(fmt.Sprintf(`{"BackendState":"Running","Self":{"DNSName":%q}}`, name+"."))
}

func TestServeApplyIssuesExpectedArgv(t *testing.T) {
	r := &recordingRunner{}
	s := &Serve{Run: r.run}
	if err := s.Apply(context.Background(), 54014, 0); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if len(r.calls) != 2 {
		t.Fatalf("calls = %d, want the holder check and the serve", len(r.calls))
	}
	got := strings.Join(r.calls[1], " ")
	want := "serve --bg --https=443 http://127.0.0.1:54014"
	if got != want {
		t.Errorf("argv = %q, want %q", got, want)
	}
}

func TestServeClearIssuesOff(t *testing.T) {
	r := &recordingRunner{}
	s := &Serve{Run: r.run}
	if err := s.Clear(context.Background(), 54014); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	want := "serve --https=443 off"
	if got := strings.Join(r.calls[len(r.calls)-1], " "); got != want {
		t.Errorf("argv = %q, want %q", got, want)
	}
}

// serveStatusMultiSiteJSON simulates a tailnet where the user also runs an
// unrelated `tailscale serve --https=8443 ...` alongside AO's :443 proxy.
// Target must key off the ":443" suffix, not just "some Web entry", or Go's
// randomized map iteration could return the unrelated handler's port instead.
const serveStatusMultiSiteJSON = `{
  "TCP": {"443": {"HTTPS": true}, "8443": {"HTTPS": true}},
  "Web": {
    "prasads-macbook-pro.tail057d04.ts.net:443": {
      "Handlers": {"/": {"Proxy": "http://127.0.0.1:54014"}}},
    "prasads-macbook-pro.tail057d04.ts.net:8443": {
      "Handlers": {"/": {"Proxy": "http://127.0.0.1:9999"}}}
  }
}`

func TestServeTargetIgnoresNon443Handlers(t *testing.T) {
	r := &recordingRunner{out: serveStatusMultiSiteJSON}
	s := &Serve{Run: r.run}
	if got := s.Target(context.Background()); got != 54014 {
		t.Errorf("Target = %d, want 54014 (must ignore the :8443 handler)", got)
	}
}

func TestServeTargetParsesProxyPort(t *testing.T) {
	r := &recordingRunner{out: serveStatusJSON}
	s := &Serve{Run: r.run}
	if got := s.Target(context.Background()); got != 54014 {
		t.Errorf("Target = %d, want 54014", got)
	}
}

// An unset proxy, a failed call, and unparseable output are all "no target",
// which the caller renders as "proxy not active" rather than as an error.
func TestServeTargetZeroWhenUnset(t *testing.T) {
	for name, r := range map[string]*recordingRunner{
		"empty config": {out: `{"TCP":{},"Web":{}}`},
		"cli error":    {out: "", err: errors.New("exit status 1")},
		"malformed":    {out: "not json"},
	} {
		t.Run(name, func(t *testing.T) {
			s := &Serve{Run: r.run}
			if got := s.Target(context.Background()); got != 0 {
				t.Errorf("Target = %d, want 0", got)
			}
		})
	}
}

// Apply must surface CLI failure so the caller can report serve_failed rather
// than advertising a proxy that was never created.
func TestServeApplyPropagatesError(t *testing.T) {
	r := &recordingRunner{err: errors.New("exit status 1")}
	s := &Serve{Run: r.run}
	if err := s.Apply(context.Background(), 3011, 0); err == nil {
		t.Error("Apply returned nil, want the CLI error")
	}
}

func rootHeldBy(proxy string) TailscaleRunner {
	status := fmt.Sprintf(`{"TCP":{"443":{"HTTPS":true}},"Web":{"host.ts.net:443":{"Handlers":{"/":{"Proxy":%q}}}}}`, proxy)
	return func(ctx context.Context, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "serve status --json":
			return []byte(status), nil
		case "status --json":
			return selfStatus("host.ts.net"), nil
		}
		return nil, nil
	}
}

func liveLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln.Addr().(*net.TCPAddr).Port
}

func TestServeApplyNeverReplacesAnotherLiveRoute(t *testing.T) {
	other := fmt.Sprintf("http://127.0.0.1:%d", liveLoopbackPort(t))
	var served bool
	run := rootHeldBy(other)
	s := &Serve{Run: func(ctx context.Context, args ...string) ([]byte, error) {
		served = served || args[0] == "serve" && args[1] == "--bg"
		return run(ctx, args...)
	}}
	var taken *ServePortTakenError
	if err := s.Apply(context.Background(), 3011, 0); !errors.As(err, &taken) || taken.Holder != other {
		t.Fatalf("Apply = %v, want the route held by %s", err, other)
	}
	if served {
		t.Fatal("Apply replaced another app's live route")
	}
	if err := s.Clear(context.Background(), 3011); err != nil {
		t.Fatalf("Clear: %v", err)
	}
}

func deadLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	return port
}

func TestServeApplyTakesOverOnlyARouteItOwns(t *testing.T) {
	live := liveLoopbackPort(t)
	dead := deadLoopbackPort(t)
	for _, tc := range []struct {
		name   string
		holder int
		owned  int
		taken  bool
	}{
		{"its current target", 3011, 0, false},
		{"its recorded route, now someone else's port", live, live, false},
		{"another app's stopped target", dead, 0, true},
		{"another app's live target", live, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := &Serve{Run: rootHeldBy(fmt.Sprintf("http://127.0.0.1:%d", tc.holder))}
			var taken *ServePortTakenError
			if err := s.Apply(context.Background(), 3011, tc.owned); errors.As(err, &taken) != tc.taken {
				t.Fatalf("Apply = %v, want taken = %v", err, tc.taken)
			}
		})
	}
}

func TestServeClearRemovesOnlyARouteItOwns(t *testing.T) {
	dead := deadLoopbackPort(t)
	for _, tc := range []struct {
		name    string
		owned   int
		cleared bool
	}{
		{"recorded as Orchestrator's", dead, true},
		{"another app's stopped target", 3011, false},
		{"ownership unknown", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := rootHeldBy(fmt.Sprintf("http://127.0.0.1:%d", dead))
			cleared := false
			s := &Serve{Run: func(ctx context.Context, args ...string) ([]byte, error) {
				cleared = cleared || strings.Join(args, " ") == "serve --https=443 off"
				return run(ctx, args...)
			}}
			if err := s.Clear(context.Background(), tc.owned); err != nil || cleared != tc.cleared {
				t.Fatalf("Clear = %v, cleared = %v; want cleared = %v", err, cleared, tc.cleared)
			}
		})
	}
}

func TestServeIgnoresARouteLeftUnderAnEarlierName(t *testing.T) {
	other := fmt.Sprintf("http://127.0.0.1:%d", liveLoopbackPort(t))
	status := fmt.Sprintf(`{"TCP":{"443":{"HTTPS":true}},"Web":{"host-2.ts.net:443":{"Handlers":{"/":{"Proxy":%q}}}}}`, other)
	s := &Serve{Run: func(ctx context.Context, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "serve status --json":
			return []byte(status), nil
		case "status --json":
			return selfStatus("host-3.ts.net"), nil
		}
		return nil, nil
	}}
	if err := s.Apply(context.Background(), 3011, 0); err != nil {
		t.Fatalf("Apply = %v, want the route under host-2 ignored", err)
	}
	if got := s.Target(context.Background()); got != 0 {
		t.Errorf("Target = %d, want 0", got)
	}
}
