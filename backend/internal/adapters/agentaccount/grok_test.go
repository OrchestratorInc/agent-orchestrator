package agentaccount

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// grokWeeklyBilling is the shape Grok Build 1.0.97 answers `_x.ai/billing` with.
const grokWeeklyBilling = `{"config":{"creditUsagePercent":21.0,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"2026-11-28T05:42:29.873+00:00","end":"2026-12-05T05:42:29.873+00:00"},"prepaidBalance":{"val":0},"isUnifiedBillingUser":true,"billingPeriodStart":"2026-11-28T05:42:29.873+00:00","billingPeriodEnd":"2026-12-05T05:42:29.873+00:00"},"subscription_tier":"SuperGrok"}`

func decodeGrokBilling(t *testing.T, raw string) grokBillingResult {
	t.Helper()
	var billing grokBillingResult
	if err := json.Unmarshal([]byte(raw), &billing); err != nil {
		t.Fatalf("decode billing: %v", err)
	}
	return billing
}

func TestGrokLimitsParsing(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	billing := decodeGrokBilling(t, grokWeeklyBilling)
	limits, err := billing.limits(now)
	if err != nil {
		t.Fatal(err)
	}
	if limits.Incomplete || !limits.FetchedAt.Equal(now) || len(limits.Windows) != 1 {
		t.Fatalf("limits = %+v", limits)
	}
	w := limits.Windows[0]
	if w.ID != "weekly" || w.Label != "Weekly" || w.DurationMinutes != 7*24*60 || w.UsedPercent != 21 ||
		w.ResetsAt == nil || w.ResetsAt.Format(time.RFC3339) != "2026-12-05T05:42:29Z" {
		t.Fatalf("window = %+v", w)
	}
	if plan := billing.plan(); plan != "SuperGrok" {
		t.Fatalf("plan = %q, want SuperGrok", plan)
	}
}

func TestGrokLimitsPeriods(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	tests := []struct {
		name         string
		raw          string
		wantID       string
		wantLabel    string
		wantDuration int
		wantUsed     float64
		wantReset    string
		wantErr      bool
	}{
		{
			name:   "daily period",
			raw:    `{"config":{"creditUsagePercent":5,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_DAILY","start":"2026-12-01T00:00:00Z","end":"2026-12-02T00:00:00Z"}}}`,
			wantID: "daily", wantLabel: "Daily", wantDuration: 1440, wantUsed: 5, wantReset: "2026-12-02T00:00:00Z",
		},
		{
			name:   "monthly period takes its length from its dates",
			raw:    `{"config":{"creditUsagePercent":40.5,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_MONTHLY","start":"2026-11-01T00:00:00Z","end":"2026-12-01T00:00:00Z"}}}`,
			wantID: "monthly", wantLabel: "Monthly", wantDuration: 30 * 1440, wantUsed: 40.5, wantReset: "2026-12-01T00:00:00Z",
		},
		{
			name:   "a period type AO has not seen is named from the type",
			raw:    `{"config":{"creditUsagePercent":10,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_FIVE_HOUR","start":"2026-12-01T10:00:00Z","end":"2026-12-01T15:00:00Z"}}}`,
			wantID: "five_hour", wantLabel: "Five hour", wantDuration: 300, wantUsed: 10, wantReset: "2026-12-01T15:00:00Z",
		},
		{
			name:   "no current period falls back to the billing period",
			raw:    `{"config":{"creditUsagePercent":30,"billingPeriodStart":"2026-11-28T00:00:00Z","billingPeriodEnd":"2026-12-05T00:00:00Z"}}`,
			wantID: "weekly", wantLabel: "Weekly", wantDuration: 7 * 1440, wantUsed: 30, wantReset: "2026-12-05T00:00:00Z",
		},
		{
			name:   "a current period with only a start keeps the billing period end",
			raw:    `{"config":{"creditUsagePercent":15,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"2026-11-29T00:00:00Z"},"billingPeriodStart":"2026-11-28T00:00:00Z","billingPeriodEnd":"2026-12-05T00:00:00Z"}}`,
			wantID: "weekly", wantLabel: "Weekly", wantDuration: 6 * 1440, wantUsed: 15, wantReset: "2026-12-05T00:00:00Z",
		},
		{
			name:   "a current period with only an end keeps the billing period start",
			raw:    `{"config":{"creditUsagePercent":15,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","end":"2026-12-06T00:00:00Z"},"billingPeriodStart":"2026-11-28T00:00:00Z","billingPeriodEnd":"2026-12-05T00:00:00Z"}}`,
			wantID: "weekly", wantLabel: "Weekly", wantDuration: 8 * 1440, wantUsed: 15, wantReset: "2026-12-06T00:00:00Z",
		},
		{
			name:   "no dates and a known type keeps the type's length with no reset",
			raw:    `{"config":{"creditUsagePercent":0,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY"}}}`,
			wantID: "weekly", wantLabel: "Weekly", wantDuration: 7 * 1440, wantUsed: 0,
		},
		{
			name:   "a period with no type and no length is the billing period",
			raw:    `{"config":{"creditUsagePercent":12,"billingPeriodEnd":"2026-12-05T00:00:00Z"}}`,
			wantID: "billing_period", wantLabel: "Billing period", wantDuration: 0, wantUsed: 12, wantReset: "2026-12-05T00:00:00Z",
		},
		{
			name:    "usage over 100 is rejected",
			raw:     `{"config":{"creditUsagePercent":130,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY"}}}`,
			wantErr: true,
		},
		{
			name:   "epoch zero reset is dropped",
			raw:    `{"config":{"creditUsagePercent":1,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","start":"1970-01-01T00:00:00Z","end":"1970-01-01T00:00:00Z"}}}`,
			wantID: "weekly", wantLabel: "Weekly", wantDuration: 7 * 1440, wantUsed: 1,
		},
		{name: "no usage figure", raw: `{"config":{"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY"}}}`, wantErr: true},
		{name: "no config", raw: `{"subscription_tier":"SuperGrok"}`, wantErr: true},
		{name: "negative usage", raw: `{"config":{"creditUsagePercent":-5}}`, wantErr: true},
		{name: "null usage", raw: `{"config":{"creditUsagePercent":null}}`, wantErr: true},
		{name: "string usage", raw: `{"config":{"creditUsagePercent":"0"}}`, wantErr: true},
		{name: "overflowing usage", raw: `{"config":{"creditUsagePercent":1e999}}`, wantErr: true},
		{name: "boolean usage", raw: `{"config":{"creditUsagePercent":false}}`, wantErr: true},
		{name: "exactly 100", raw: `{"config":{"creditUsagePercent":100}}`, wantID: "billing_period", wantLabel: "Billing period", wantUsed: 100},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			limits, err := decodeGrokBilling(t, tt.raw).limits(now)
			if tt.wantErr {
				if err == nil || len(limits.Windows) != 0 {
					t.Fatalf("limits = %+v, err = %v; want error without windows", limits, err)
				}
				return
			}
			if err != nil || limits.Incomplete {
				t.Fatalf("limits = %+v, err = %v; want complete limits", limits, err)
			}
			if len(limits.Windows) != 1 {
				t.Fatalf("windows = %+v, want 1", limits.Windows)
			}
			w := limits.Windows[0]
			if w.ID != tt.wantID || w.Label != tt.wantLabel || w.DurationMinutes != tt.wantDuration || math.Abs(w.UsedPercent-tt.wantUsed) > 1e-9 {
				t.Fatalf("window = %+v, want id %q label %q duration %d used %v", w, tt.wantID, tt.wantLabel, tt.wantDuration, tt.wantUsed)
			}
			switch {
			case tt.wantReset == "" && w.ResetsAt != nil:
				t.Fatalf("ResetsAt = %v, want nil", w.ResetsAt)
			case tt.wantReset != "" && (w.ResetsAt == nil || w.ResetsAt.Format(time.RFC3339) != tt.wantReset):
				t.Fatalf("ResetsAt = %v, want %s", w.ResetsAt, tt.wantReset)
			}
		})
	}
}

func TestGrokPlanNames(t *testing.T) {
	for _, tt := range []struct{ raw, want string }{
		{`{"subscription_tier":"SuperGrok"}`, "SuperGrok"},
		{`{"subscription_tier":"SuperGrok Heavy"}`, "SuperGrok Heavy"},
		{`{"subscriptionTier":"Grok Plus"}`, "Grok Plus"},
		{`{"subscription_tier":"SUBSCRIPTION_TIER_SUPER_GROK_HEAVY"}`, "Super Grok Heavy"},
		{`{"subscription_tier":"free"}`, "Free"},
		{`{}`, ""},
	} {
		if got := decodeGrokBilling(t, tt.raw).plan(); got != tt.want {
			t.Errorf("plan(%s) = %q, want %q", tt.raw, got, tt.want)
		}
	}
}

func TestGrokReadAccountRefusesAnotherHomeAndMissingBinary(t *testing.T) {
	g := &Grok{Binary: func(context.Context) (string, error) { return "", errors.New("must not resolve") }}
	if probe := g.ReadAccount(context.Background(), "/some/folder"); !errors.Is(probe.IdentityErr, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("home probe = %+v, want provider mismatch", probe)
	}
	if probe := (&Grok{}).ReadAccount(context.Background(), ""); !errors.Is(probe.IdentityErr, ports.ErrAgentBinaryNotFound) {
		t.Fatalf("no binary probe = %+v, want binary not found", probe)
	}
	missing := &Grok{Binary: func(context.Context) (string, error) { return "", ports.ErrAgentBinaryNotFound }}
	if probe := missing.ReadAccount(context.Background(), ""); !errors.Is(probe.IdentityErr, ports.ErrAgentBinaryNotFound) {
		t.Fatalf("missing probe = %+v, want binary not found", probe)
	}
	if _, err := g.LoginArgv(context.Background()); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("LoginArgv = %v, want provider mismatch", err)
	}
	if err := g.Logout(context.Background(), ""); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("Logout = %v, want provider mismatch", err)
	}
}

func TestGrokReadAccountCLIExecution(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub")
	}
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	prev := grokNow
	grokNow = func() time.Time { return now }
	t.Cleanup(func() { grokNow = prev })

	// A stub that answers like `grok agent stdio`: it insists on its arguments,
	// reads each request line, and sends a notification ahead of the handshake.
	writeStub := func(t *testing.T, body string) string {
		t.Helper()
		bin := filepath.Join(t.TempDir(), "grok")
		script := "#!/bin/sh\n[ \"$1\" = agent ] && [ \"$2\" = stdio ] || { echo \"unexpected args: $*\" >&2; exit 4; }\n" + body + "\n"
		if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		return bin
	}
	const handshake = `
read -r init
case "$init" in *'"method":"initialize"'*) ;; *) echo "bad initialize: $init" >&2; exit 5;; esac
printf '%s\n' '{"jsonrpc":"2.0","method":"x.ai/notice","params":{"text":"hello"}}'
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"authMethods":[{"id":"cached_token"}]}}'
read -r billing
case "$billing" in *'"method":"_x.ai/billing"'*) ;; *) echo "bad billing: $billing" >&2; exit 6;; esac
`
	reader := func(bin string) *Grok {
		return &Grok{
			Binary:   func(context.Context) (string, error) { return bin, nil },
			Email:    func(context.Context) string { return " dev@example.com " },
			HasLogin: func(context.Context) bool { return false },
		}
	}

	t.Run("signed in returns the weekly window, email and plan", func(t *testing.T) {
		bin := writeStub(t, handshake+"printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":"+grokWeeklyBilling+"}'")
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.LimitsErr != nil || !probe.Identity.SignedIn || !probe.Identity.LoggedIn {
			t.Fatalf("probe = %+v", probe)
		}
		if probe.Identity.Email != "dev@example.com" || probe.Identity.Plan != "SuperGrok" {
			t.Fatalf("identity = %+v, want dev@example.com on SuperGrok", probe.Identity)
		}
		if probe.Limits == nil || len(probe.Limits.Windows) != 1 || probe.Limits.Windows[0].UsedPercent != 21 || !probe.Limits.FetchedAt.Equal(now) {
			t.Fatalf("limits = %+v", probe.Limits)
		}
	})

	for _, tt := range []struct {
		name    string
		config  string
		wantErr bool
	}{
		{"missing", "{}", true},
		{"null", `{"creditUsagePercent":null}`, true},
		{"negative", `{"creditUsagePercent":-5}`, true},
		{"over 100", `{"creditUsagePercent":130}`, true},
		{"malformed", `{"creditUsagePercent":"invalid"}`, true},
		{"overflow", `{"creditUsagePercent":1e999}`, true},
		{"valid zero", `{"creditUsagePercent":0}`, false},
	} {
		t.Run("utilization "+tt.name, func(t *testing.T) {
			result := `{"config":` + tt.config + `,"subscription_tier":"SuperGrok"}`
			bin := writeStub(t, handshake+"printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":"+result+"}'")
			g := reader(bin)
			probe := g.ReadAccount(context.Background(), "")
			if probe.IdentityErr != nil || !probe.Identity.SignedIn || !probe.Identity.LoggedIn || probe.Identity.Plan != "SuperGrok" || probe.Identity.Email != "dev@example.com" {
				t.Fatalf("identity must survive invalid utilization: %+v", probe)
			}
			if tt.wantErr {
				if probe.LimitsErr == nil || probe.Limits != nil {
					t.Fatalf("probe = %+v, want limits error without windows", probe)
				}
				if _, err := g.Limits(context.Background(), ""); err == nil {
					t.Fatal("Limits must propagate invalid utilization")
				}
			} else if probe.LimitsErr != nil || probe.Limits == nil || len(probe.Limits.Windows) != 1 || probe.Limits.Windows[0].UsedPercent != 0 {
				t.Fatalf("valid zero probe = %+v", probe)
			}
		})
	}

	t.Run("Identity and Limits read through the same probe", func(t *testing.T) {
		bin := writeStub(t, handshake+"printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":"+grokWeeklyBilling+"}'")
		g := reader(bin)
		identity, err := g.Identity(context.Background(), "")
		if err != nil || !identity.SignedIn || identity.Plan != "SuperGrok" {
			t.Fatalf("Identity = %+v, %v", identity, err)
		}
		limits, err := g.Limits(context.Background(), "")
		if err != nil || len(limits.Windows) != 1 {
			t.Fatalf("Limits = %+v, %v", limits, err)
		}
	})

	t.Run("no email hook still reads the limits", func(t *testing.T) {
		bin := writeStub(t, handshake+"printf '%s\\n' '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":"+grokWeeklyBilling+"}'")
		probe := (&Grok{Binary: func(context.Context) (string, error) { return bin, nil }}).ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || !probe.Identity.SignedIn || probe.Identity.Email != "" || probe.Limits == nil {
			t.Fatalf("probe = %+v", probe)
		}
	})

	t.Run("a login-less Grok reads as signed out", func(t *testing.T) {
		bin := writeStub(t, handshake+`printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required","data":"Authentication required to fetch billing data"}}'`)
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.Identity.SignedIn || probe.Identity.LoggedIn || probe.Limits != nil {
			t.Fatalf("signed-out probe = %+v, want a clean signed-out", probe)
		}
	})

	t.Run("an API key is logged in without a plan", func(t *testing.T) {
		bin := writeStub(t, handshake+`printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required","data":"Authentication required to fetch billing data"}}'`)
		g := reader(bin)
		g.HasLogin = func(context.Context) bool { return true }
		probe := g.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.Identity.SignedIn || !probe.Identity.LoggedIn || probe.Limits != nil {
			t.Fatalf("api-key probe = %+v, want LoggedIn without SignedIn", probe)
		}
	})

	t.Run("a Grok without the billing extension asks for an update", func(t *testing.T) {
		bin := writeStub(t, handshake+`printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"Method not found"}}'`)
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "update Grok Build") || probe.Identity.SignedIn || probe.Limits != nil {
			t.Fatalf("old-version probe = %+v, want an update error", probe)
		}
	})

	t.Run("another billing error is reported with its text", func(t *testing.T) {
		bin := writeStub(t, handshake+`printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Internal error","data":"billing backend is down"}}'`)
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "Internal error: billing backend is down") || probe.Identity.SignedIn {
			t.Fatalf("error probe = %+v", probe)
		}
	})

	t.Run("an initialize error is reported", func(t *testing.T) {
		bin := writeStub(t, `read -r init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"unsupported protocol"}}'`)
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "grok initialize: unsupported protocol") {
			t.Fatalf("initialize probe = %+v", probe)
		}
	})

	t.Run("a Grok that exits early reports its stderr", func(t *testing.T) {
		bin := writeStub(t, `echo "grok: cannot start" >&2; exit 1`)
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "grok: cannot start") || probe.Identity.SignedIn {
			t.Fatalf("early-exit probe = %+v", probe)
		}
	})

	t.Run("a Grok that floods stderr is still read and its error text stays short", func(t *testing.T) {
		bin := writeStub(t, `echo "grok: cannot start" >&2
i=0
while [ $i -lt 2000 ]; do printf '%0512d\n' 0 >&2; i=$((i+1)); done
exit 1`)
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || !strings.Contains(probe.IdentityErr.Error(), "grok: cannot start") || len(probe.IdentityErr.Error()) > 2*grokStderrBytes {
			t.Fatalf("flooded probe = %+v, want the first stderr line in a short error", probe)
		}
	})

	t.Run("an unreadable billing result is an error", func(t *testing.T) {
		bin := writeStub(t, handshake+`printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":"not an object"}'`)
		probe := reader(bin).ReadAccount(context.Background(), "")
		if probe.IdentityErr == nil || probe.Limits != nil {
			t.Fatalf("garbled probe = %+v", probe)
		}
	})

	t.Run("a Grok that never answers times out and is stopped", func(t *testing.T) {
		bin := writeStub(t, "read -r init\nsleep 30")
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer cancel()
		started := time.Now()
		probe := reader(bin).ReadAccount(ctx, "")
		if !errors.Is(probe.IdentityErr, context.DeadlineExceeded) {
			t.Fatalf("timeout probe = %+v, want deadline exceeded", probe)
		}
		if elapsed := time.Since(started); elapsed > 10*time.Second {
			t.Fatalf("probe took %v after its deadline", elapsed)
		}
	})
}

func TestGrokStderrKeepsOnlyItsPrefix(t *testing.T) {
	w := &grokStderr{limit: 8}
	for _, chunk := range []string{"abcd", "efghij", "klm"} {
		if n, err := w.Write([]byte(chunk)); n != len(chunk) || err != nil {
			t.Fatalf("Write(%q) = %d, %v; a bounded writer must report every byte consumed", chunk, n, err)
		}
	}
	if got := w.String(); got != "abcdefgh" {
		t.Fatalf("kept %q, want the first 8 bytes", got)
	}
}
