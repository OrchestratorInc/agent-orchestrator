package mobilebridge

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
	"testing"
)

const statusJSON = `{
  "Self": {"DNSName": "prasads-macbook-pro.tail057d04.ts.net."},
  "CertDomains": ["prasads-macbook-pro.tail057d04.ts.net"],
  "MagicDNSSuffix": "tail057d04.ts.net"
}`

func fixedRunner(out string, err error) TailscaleRunner {
	return func(ctx context.Context, args ...string) ([]byte, error) { return []byte(out), err }
}

func TestTailscaleCommandSetsCLIModeOnDarwin(t *testing.T) {
	t.Setenv("AO_TAILSCALE_KEEP", "kept")
	t.Setenv("TAILSCALE_BE_CLI", "0")
	cmd := tailscaleCommand(context.Background(), "status", "--json")
	if cmd.Err != nil && !errors.Is(cmd.Err, exec.ErrNotFound) {
		t.Fatal(cmd.Err)
	}
	if runtime.GOOS != "darwin" {
		if cmd.Env != nil {
			t.Fatal("non-darwin tailscale command replaced the inherited environment")
		}
		return
	}
	if got := envValue(cmd.Env, "TAILSCALE_BE_CLI"); got != "1" {
		t.Fatalf("TAILSCALE_BE_CLI = %q, want 1", got)
	}
	if got := envValue(cmd.Env, "AO_TAILSCALE_KEEP"); got != "kept" {
		t.Fatalf("AO_TAILSCALE_KEEP = %q, want kept", got)
	}
	n := 0
	for _, entry := range cmd.Env {
		if strings.HasPrefix(entry, "TAILSCALE_BE_CLI=") {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("TAILSCALE_BE_CLI entries = %d, want 1", n)
	}
}

func envValue(env []string, key string) string {
	prefix := key + "="
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			return strings.TrimPrefix(entry, prefix)
		}
	}
	return ""
}

func TestQueryTailscaleParsesNameAndCerts(t *testing.T) {
	got := queryTailscale(context.Background(), fixedRunner(statusJSON, nil))
	if got.Name != "prasads-macbook-pro.tail057d04.ts.net" {
		t.Errorf("Name = %q, want the name with no trailing dot", got.Name)
	}
	if !got.CertsEnabled {
		t.Error("CertsEnabled = false, want true when CertDomains is non-empty")
	}
}

func TestQueryTailscaleCertsDisabled(t *testing.T) {
	const noCerts = `{"Self":{"DNSName":"host.tail1.ts.net."},"CertDomains":[]}`
	got := queryTailscale(context.Background(), fixedRunner(noCerts, nil))
	if got.Name != "host.tail1.ts.net" {
		t.Errorf("Name = %q", got.Name)
	}
	if got.CertsEnabled {
		t.Error("CertsEnabled = true, want false for an empty CertDomains")
	}
}

// Every failure mode must yield the zero value rather than a partial result:
// the caller treats an empty Name as "secure pairing unavailable".
func TestQueryTailscaleFailuresYieldZero(t *testing.T) {
	cases := map[string]struct {
		out string
		err error
	}{
		"binary missing": {"", errors.New("exec: \"tailscale\": executable file not found in $PATH")},
		"non-zero exit":  {"", errors.New("exit status 1")},
		"malformed json": {"not json", nil},
		"empty DNSName":  {`{"Self":{"DNSName":""},"CertDomains":["x"]}`, nil},
		"missing Self":   {`{"CertDomains":["x"]}`, nil},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			if got := queryTailscale(context.Background(), fixedRunner(tc.out, tc.err)); got.Name != "" {
				t.Errorf("Name = %q, want empty", got.Name)
			}
		})
	}
}

func TestTailscaleBlockerOrder(t *testing.T) {
	cases := map[string]struct {
		out  string
		err  error
		want string
	}{
		"not installed": {"", &exec.Error{Name: "tailscale", Err: exec.ErrNotFound}, "not_installed"},
		"daemon down":   {"", errors.New("exit status 1: failed to connect to local tailscaled"), "not_running"},
		"signed out":    {`{"BackendState":"NeedsLogin","Self":{"DNSName":"host.tail1.ts.net."},"CertDomains":["x"]}`, nil, "not_running"},
		"magicdns off":  {`{"BackendState":"Running","Self":{"DNSName":"host.tail1.ts.net."},"CurrentTailnet":{"MagicDNSEnabled":false},"CertDomains":[]}`, nil, "no_magicdns"},
		"certs off":     {`{"BackendState":"Running","Self":{"DNSName":"host.tail1.ts.net."},"CurrentTailnet":{"MagicDNSEnabled":true},"CertDomains":[]}`, nil, "no_certs"},
		"ready":         {`{"BackendState":"Running","Self":{"DNSName":"host.tail1.ts.net."},"CurrentTailnet":{"MagicDNSEnabled":true},"CertDomains":["host.tail1.ts.net"]}`, nil, ""},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			if got := queryTailscale(context.Background(), fixedRunner(tc.out, tc.err)).Blocker(); got != tc.want {
				t.Errorf("Blocker = %q, want %q", got, tc.want)
			}
		})
	}
}
