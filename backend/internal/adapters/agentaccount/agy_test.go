package agentaccount

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/agyusage"
)

func TestAgyLimitsAutoResume(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	read := func(groups string) domain.AgentAccountLimits {
		t.Helper()
		resp, ok := agyusage.Decode([]byte(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[` + groups + `]}}}`))
		if !ok || resp.Command == nil {
			t.Fatalf("failed to decode agy usage response: %+v", resp)
		}
		return agyLimits(resp.Command.Data, now)
	}
	limits := read(`{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.88,"reset_time":"2026-11-30T15:44:31Z"}]},
		{"name":"Claude and GPT models","buckets":[{"id":"3p-5h","window":"5h","remaining_fraction":0,"reset_time":"2026-11-30T17:00:00Z"}]}`)
	if limits.Incomplete || !limits.FetchedAt.Equal(now) {
		t.Fatalf("limits = %+v, want complete and fetched at %v", limits, now)
	}
	if limits.AutoResumeResetsAt == nil || limits.AutoResumeResetsAt.Format(time.RFC3339) != "2026-11-30T17:00:00Z" {
		t.Fatalf("AutoResumeResetsAt = %v, want 2026-11-30T17:00:00Z", limits.AutoResumeResetsAt)
	}
	singleFull := read(`{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0,"reset_time":"2026-12-02T00:00:00Z"}]}`)
	if singleFull.AutoResumeResetFor(domain.AgentAccountProviderAgy, "claude-opus-5-5-high", now) != nil {
		t.Fatalf("single Gemini group leaked reset to Claude model: %+v", singleFull.Windows)
	}
	if got := singleFull.AutoResumeResetFor(domain.AgentAccountProviderAgy, "gemini-4-neon-xhigh", now); got == nil || got.Format(time.RFC3339) != "2026-12-02T00:00:00Z" {
		t.Fatalf("single Gemini group reset = %v, want 2026-12-02T00:00:00Z", got)
	}
	if incomplete := read(`{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h"}]}`); !incomplete.Incomplete {
		t.Fatal("expected Incomplete when a bucket omits remaining_fraction")
	}
}

func TestAgyReadAccountCLIExecution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub")
	}
	writeStub := func(t *testing.T, script string) string {
		t.Helper()
		bin := filepath.Join(t.TempDir(), "agy")
		if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		return bin
	}

	t.Run("signed in returns windows, email, and plan from log file", func(t *testing.T) {
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.21"; exit 0; fi
if [ "$1" = "--log-file" ] && [ -n "$2" ] && [ "$3" = "--vmodule=http_helpers=2" ]; then
  cat > "$2" <<'EOF'
I1201 01:22:10.590175 1 server_oauth.go:221] applyAuthResult: email=dev@example.com, authMethod=consumer, quotaProject=
I1201 01:22:11.000000 259 http_helpers.go:843] Response from https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist:
{
  "currentTier": {
    "id": "free-tier",
    "name": "Antigravity"
  },
  "paidTier": {
    "id": "g1-ultra-lite-tier",
    "name": "Google AI Ultra"
  }
}
EOF
fi
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.75,"reset_time":"2026-12-01T00:00:00Z"}]}]}}}'
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.LimitsErr != nil || !probe.Identity.SignedIn || !probe.Identity.LoggedIn {
			t.Fatalf("probe = %+v", probe)
		}
		if probe.Identity.Email != "dev@example.com" {
			t.Fatalf("Email = %q, want dev@example.com", probe.Identity.Email)
		}
		if probe.Identity.Plan != "Google AI Ultra" {
			t.Fatalf("Plan = %q, want Google AI Ultra", probe.Identity.Plan)
		}
		if probe.Limits == nil || len(probe.Limits.Windows) != 1 || probe.Limits.Windows[0].UsedPercent != 25 {
			t.Fatalf("limits = %+v", probe.Limits)
		}
	})

	t.Run("retries without --vmodule while keeping --log-file when agy rejects --vmodule", func(t *testing.T) {
		seenLogPath := filepath.Join(t.TempDir(), "seen-log-path")
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.21"; exit 0; fi
if [ "$1" = "--log-file" ] && [ -n "$2" ]; then
  printf '%s' "$2" > "`+seenLogPath+`"
fi
for arg in "$@"; do
  case "$arg" in
    --vmodule=*)
      echo "flags provided but not defined: -vmodule" >&2
      echo "Usage of agy:" >&2
      echo "  --log-file  Override CLI log file path" >&2
      exit 2
      ;;
  esac
done
if [ "$1" = "--log-file" ] && [ -n "$2" ]; then
  printf '%s\n' 'I1201 01:22:10.590175 1 server_oauth.go:221] applyAuthResult: email=dev@example.com, authMethod=consumer, quotaProject=' > "$2"
fi
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.7,"reset_time":"2026-12-01T00:00:00Z"}]}]}}}'
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || !probe.Identity.SignedIn || probe.Identity.Email != "dev@example.com" || probe.Identity.Plan != "" {
			t.Fatalf("vmodule fallback probe = %+v, want signed-in with email and empty plan", probe)
		}
		if probe.Limits == nil || len(probe.Limits.Windows) != 1 || math.Abs(probe.Limits.Windows[0].UsedPercent-30) > 1e-6 {
			t.Fatalf("limits = %+v", probe.Limits)
		}
		rawPath, err := os.ReadFile(seenLogPath)
		if err != nil || strings.TrimSpace(string(rawPath)) == "" {
			t.Fatalf("failed to record --log-file path: %q err=%v", string(rawPath), err)
		}
		if _, err := os.Stat(strings.TrimSpace(string(rawPath))); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("temp log file %q was not removed after vmodule fallback (err=%v)", string(rawPath), err)
		}
	})

	t.Run("retries without --log-file when older agy rejects it", func(t *testing.T) {
		seenLogPath := filepath.Join(t.TempDir(), "seen-log-path")
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.1.11"; exit 0; fi
if [ "$1" = "--log-file" ]; then
  printf '%s' "$2" > "`+seenLogPath+`"
  echo "flag provided but not defined: -log-file" >&2
  exit 2
fi
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.6,"reset_time":"2026-12-01T00:00:00Z"}]}]}}}'
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || !probe.Identity.SignedIn || probe.Identity.Email != "" {
			t.Fatalf("fallback probe = %+v, want signed-in without email", probe)
		}
		if probe.Limits == nil || len(probe.Limits.Windows) != 1 || probe.Limits.Windows[0].UsedPercent != 40 {
			t.Fatalf("limits = %+v", probe.Limits)
		}
		rawPath, err := os.ReadFile(seenLogPath)
		if err != nil || strings.TrimSpace(string(rawPath)) == "" {
			t.Fatalf("failed to record --log-file path: %q err=%v", string(rawPath), err)
		}
		if _, err := os.Stat(strings.TrimSpace(string(rawPath))); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("temp log file %q was not removed after fallback (err=%v)", string(rawPath), err)
		}
	})

	t.Run("signed out reports SignedIn false without error", func(t *testing.T) {
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
echo "Error: authentication required. Run 'agy' to log in." >&2
echo "error: authentication failed or timed out" >&2
printf '%s\n' '{"status":"ERROR","error":"authentication failed or timed out"}'
exit 1
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.Identity.SignedIn || probe.Identity.LoggedIn || probe.Limits != nil {
			t.Fatalf("signed-out probe = %+v, want clean signed-out", probe)
		}
	})

	t.Run("a token renewal that cannot reach Google is a failed check, not a sign-out", func(t *testing.T) {
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.24"; exit 0; fi
if [ "$1" = "--log-file" ] && [ -n "$2" ]; then
  cat > "$2" <<'EOF'
I1205 13:49:38.000000 1 printmode.go:410] Print mode: not authenticated, trying silent auth
W1205 13:49:38.100000 84 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host
EOF
fi
echo "Error: authentication required. Run 'agy' to log in." >&2
printf '%s\n' '{"status":"ERROR","error":"authentication failed or timed out"}'
exit 1
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "no such host") {
			t.Fatalf("offline probe = %+v, want a network error, not a sign-out", probe)
		}
		if strings.Contains(probe.IdentityErr.Error(), "timed out") {
			t.Fatalf("offline probe error %q must not read as a slow check", probe.IdentityErr)
		}
	})

	t.Run("signed out stays signed out when only unrelated calls fail offline", func(t *testing.T) {
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.24"; exit 0; fi
if [ "$1" = "--log-file" ] && [ -n "$2" ]; then
  cat > "$2" <<'EOF'
E1205 13:49:38.000000 16 client.go:148] Post "https://play.googleapis.com/log": dial tcp: lookup play.googleapis.com: no such host
E1205 13:49:38.100000 82 errorreport.go:282] error getting token source: You are not logged into Antigravity.
EOF
fi
echo "Error: authentication required. Run 'agy' to log in." >&2
printf '%s\n' '{"status":"ERROR","error":"authentication failed or timed out"}'
exit 1
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.Identity.SignedIn || probe.Identity.LoggedIn {
			t.Fatalf("signed-out offline probe = %+v, want clean signed-out", probe)
		}
	})

	t.Run("api key exit 2 reports metered logged-in without subscription", func(t *testing.T) {
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
echo "Usage quota is unavailable when using GEMINI_API_KEY." >&2
exit 2
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.Identity.SignedIn || !probe.Identity.LoggedIn || probe.Limits != nil {
			t.Fatalf("api-key probe = %+v, want LoggedIn=true SignedIn=false", probe)
		}
	})

	t.Run("success response ignores stderr api-key notice", func(t *testing.T) {
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
echo "Warning: ignoring GEMINI_API_KEY; showing account quota." >&2
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.8,"reset_time":"2026-11-30T15:00:00Z"}]}]}}}'
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || !probe.Identity.SignedIn || probe.Limits == nil || len(probe.Limits.Windows) != 1 {
			t.Fatalf("success-with-stderr probe = %+v, want signed-in with 1 window", probe)
		}
	})

	t.Run("old version refuses without running /usage", func(t *testing.T) {
		marker := filepath.Join(t.TempDir(), "ran-print")
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.1.10"; exit 0; fi
touch "`+marker+`"
exit 0
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "1.1.11") {
			t.Fatalf("old-version probe = %+v, want version error", probe)
		}
		if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("old agy version must never execute --print /usage")
		}
	})

	t.Run("transient error preserves error for cache fallback", func(t *testing.T) {
		bin := writeStub(t, `
if [ "$1" = "--version" ]; then echo "1.5.20"; exit 0; fi
printf '%s\n' '{"status":"ERROR","error":"HTTP 429 too many requests"}'
exit 1
`)
		a := &Agy{Binary: func(context.Context) (string, error) { return bin, nil }}
		probe := a.ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "429") {
			t.Fatalf("transient probe = %+v, want 429 error", probe)
		}
	})

	t.Run("a folder without a sign-in is signed out without running agy", func(t *testing.T) {
		a := &Agy{Binary: func(context.Context) (string, error) {
			t.Fatal("agy ran for a folder with no sign-in")
			return "", nil
		}}
		probe := a.ReadAccount(context.Background(), t.TempDir())
		if probe.IdentityErr != nil || probe.Identity.SignedIn || probe.Identity.LoggedIn || probe.Limits != nil {
			t.Fatalf("unsigned folder probe = %+v, want signed out", probe)
		}
		if a.Provider() != domain.AgentAccountProviderAgy {
			t.Fatalf("Provider = %q", a.Provider())
		}
	})
}

func TestParseAgyAuthEmail(t *testing.T) {
	tests := []struct {
		name string
		log  string
		want string
	}{
		{
			name: "applyAuthResult",
			log:  "I1201 01:22:10 1 server_oauth.go:221] applyAuthResult: email=alice@example.com, authMethod=consumer, quotaProject=\n",
			want: "alice@example.com",
		},
		{
			name: "oauth authenticated line fallback",
			log:  "I1201 01:22:10 1 server_oauth.go:226] OAuth: authenticated successfully as bob@example.org\n",
			want: "bob@example.org",
		},
		{
			name: "uses latest valid email",
			log: "applyAuthResult: email=old@example.com, authMethod=consumer\n" +
				"OAuth: authenticated successfully as new@example.com\n",
			want: "new@example.com",
		},
		{
			name: "ignores empty or malformed values",
			log:  "applyAuthResult: email=, authMethod=consumer\nOAuth: authenticated successfully as not-an-email\n",
			want: "",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseAgyAuthEmail([]byte(tc.log)); got != tc.want {
				t.Fatalf("parseAgyAuthEmail = %q, want %q", got, tc.want)
			}
		})
	}
}
