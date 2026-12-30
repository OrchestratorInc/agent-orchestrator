//go:build !windows

package agentaccount

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	grokagent "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/grok"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	grokUnifiedBanner = "grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]"
	grokShellBanner   = "grok 1.0.116 (d45bc0d81417)"
	grokUnifiedEntry  = "cursor::session"
	grokShellEntry    = "https://auth.x.ai::client"
)

type fakeGrok struct {
	*Grok
	dir string
}

// newFakeGrok installs a Grok that prints banner for --version and otherwise
// records that it started and runs body.
func newFakeGrok(t *testing.T, banner, body string) fakeGrok {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("GROK_HOME", dir)
	for _, name := range append([]string{"GROK_AUTH_PATH", "GROK_AUTH_EARLY_INVALIDATION_SECS"}, grokLoginEnv...) {
		t.Setenv(name, "")
	}
	bin := filepath.Join(dir, "fake-grok")
	script := fmt.Sprintf("#!/bin/sh\ncd %q\nif [ \"$1\" = --version ]; then echo %q; exit 0; fi\necho \"$@\" >> started\n%s\n", dir, banner, body)
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil { //nolint:gosec // an executable test double
		t.Fatal(err)
	}
	return fakeGrok{Grok: &Grok{Binary: func(context.Context) (string, error) { return bin, nil }}, dir: dir}
}

func (f fakeGrok) signIn(t *testing.T, entry string, expiresIn time.Duration, refreshToken string) string {
	t.Helper()
	data, err := json.Marshal(map[string]any{entry: map[string]any{
		"key": "secret-token", "refresh_token": refreshToken, "auth_mode": "oidc", "email": "dev@example.com",
		"create_time": time.Now().Add(-time.Hour), "expires_at": time.Now().Add(expiresIn),
	}})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(f.dir, "auth.json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func (f fakeGrok) started() bool {
	_, err := os.Stat(filepath.Join(f.dir, "started"))
	return err == nil
}

func (f fakeGrok) login(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.dir, "auth.json"))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// Grok renews a login it finds near expiry, and empties auth.json when that is
// refused, so a read must not start it then.
func TestGrokIsNotStartedNearLoginExpiry(t *testing.T) {
	for _, route := range []struct{ name, banner, entry string }{
		{"unified", grokUnifiedBanner, grokUnifiedEntry},
		{"shell", grokShellBanner, grokShellEntry},
	} {
		for _, tc := range []struct {
			name      string
			expiresIn time.Duration
			refresh   string
			want      error
		}{
			{"expired and renewable", -time.Hour, "refresh", errGrokRenewalPending},
			{"in Grok's renewal window", 4 * time.Minute, "refresh", errGrokRenewalPending},
			{"would enter the window during the read", 330 * time.Second, "refresh", errGrokRenewalPending},
			{"expired for good", -time.Hour, "", ports.ErrAgentAccountSignInExpired},
		} {
			t.Run(route.name+"/"+tc.name, func(t *testing.T) {
				grok := newFakeGrok(t, route.banner, "echo '{}' > auth.json")
				saved := grok.signIn(t, route.entry, tc.expiresIn, tc.refresh)
				probe := grok.ReadAccount(context.Background(), "")
				if !errors.Is(probe.LimitsErr, tc.want) || probe.Limits != nil {
					t.Fatalf("limits = %v, error = %v; want %v", probe.Limits, probe.LimitsErr, tc.want)
				}
				if !probe.Identity.SignedIn || probe.Identity.Email != "dev@example.com" {
					t.Fatalf("identity = %+v", probe.Identity)
				}
				if grok.started() || grok.login(t) != saved {
					t.Fatal("Grok was started or its login changed")
				}
			})
		}
	}
}

func TestGrokReadHoldsTheLoginLock(t *testing.T) {
	grok := newFakeGrok(t, grokUnifiedBanner, `while [ -f auth.json ] && [ ! -f go ]; do sleep 0.02; done; echo '{"status":"ok","period":"weekly","usedPercent":5}'`)
	grok.signIn(t, grokUnifiedEntry, time.Hour, "refresh")

	lock, err := grokagent.HoldLogin()
	if err != nil {
		t.Fatal(err)
	}
	if probe := grok.ReadAccount(context.Background(), ""); !errors.Is(probe.LimitsErr, grokagent.ErrLoginBusy) || grok.started() {
		t.Fatalf("error = %v, started = %v; want a busy login and no Grok", probe.LimitsErr, grok.started())
	}
	lock.Release()

	done := make(chan ports.AgentAccountProbe, 1)
	go func() { done <- grok.ReadAccount(context.Background(), "") }()
	for deadline := time.Now().Add(10 * time.Second); !grok.started(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("Grok was not started")
		}
	}
	if _, err := grokagent.HoldLogin(); !errors.Is(err, grokagent.ErrLoginBusy) {
		t.Fatalf("login lock during a read = %v, want busy", err)
	}
	if err := os.WriteFile(filepath.Join(grok.dir, "go"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if probe := <-done; probe.LimitsErr != nil || len(probe.Limits.Windows) != 1 {
		t.Fatalf("probe = %+v", probe)
	}
	lock, err = grokagent.HoldLogin()
	if err != nil {
		t.Fatalf("login lock after a read: %v", err)
	}
	lock.Release()
}

// The Grok a killed daemon leaves behind must not run beside one that renews the login.
func TestGrokKeepsTheLoginLockWhenTheDaemonDies(t *testing.T) {
	if bin := os.Getenv("AO_TEST_GROK_READER"); bin != "" {
		(&Grok{Binary: func(context.Context) (string, error) { return bin, nil }}).ReadAccount(context.Background(), "")
		return
	}
	for _, route := range []struct{ name, banner, entry string }{
		{"unified", grokUnifiedBanner, grokUnifiedEntry},
		{"shell", grokShellBanner, grokShellEntry},
	} {
		t.Run(route.name, func(t *testing.T) {
			grok := newFakeGrok(t, route.banner, "while [ -f auth.json ] && [ ! -f go ]; do sleep 0.02; done")
			grok.signIn(t, route.entry, time.Hour, "refresh")
			daemon := exec.Command(os.Args[0], "-test.run=^TestGrokKeepsTheLoginLockWhenTheDaemonDies$") //nolint:gosec // this test binary
			daemon.Env = append(os.Environ(), "AO_TEST_GROK_READER="+filepath.Join(grok.dir, "fake-grok"))
			if err := daemon.Start(); err != nil {
				t.Fatal(err)
			}
			await := func(what string, done func() bool) {
				t.Helper()
				for deadline := time.Now().Add(10 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
					if time.Now().After(deadline) {
						t.Fatal("timed out waiting for " + what)
					}
				}
			}
			t.Cleanup(func() { _ = os.WriteFile(filepath.Join(grok.dir, "go"), nil, 0o600) })
			await("Grok to start", grok.started)
			_ = daemon.Process.Kill()
			_ = daemon.Wait()
			if _, err := grokagent.HoldLogin(); !errors.Is(err, grokagent.ErrLoginBusy) {
				t.Fatalf("login lock while the left-behind Grok runs = %v, want busy", err)
			}
			if err := os.WriteFile(filepath.Join(grok.dir, "go"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			await("the login lock", func() bool {
				lock, err := grokagent.HoldLogin()
				if err == nil {
					lock.Release()
				}
				return err == nil
			})
		})
	}
}

func TestGrokUsageAnswers(t *testing.T) {
	unified := func(answer string) string { return "cat <<'EOF'\n" + answer + "\nEOF" }
	fails := func(message string) string { return "echo '" + message + "' >&2; exit 1" }
	shell := func(reply string) string {
		return `read line; echo '{"jsonrpc":"2.0","method":"_x.ai/notice","params":{}}'; echo '{"jsonrpc":"2.0","id":1,"result":{}}'; read line; echo '{"jsonrpc":"2.0","id":2,` + reply + `}'; cat > /dev/null`
	}
	billing := func(body string) string { return shell(`"result":` + body) }
	const none = -1
	for _, tc := range []struct {
		name, banner, body string
		used               float64
		label, plan        string
		err                error
	}{
		{"unified weekly", grokUnifiedBanner, unified(`{"status":"ok","plan":"Premium","period":"weekly","usedPercent":42.5,"resetsAt":"2027-01-03T00:00:00Z","payAsYouGo":{"mode":"disabled"},"partialFailure":null}`), 42.5, "Weekly", "Premium", nil},
		{"unified over the limit", grokUnifiedBanner, unified(`{"status":"ok","period":"monthly","usedPercent":130}`), 100, "Monthly", "", nil},
		{"unified no percent", grokUnifiedBanner, unified(`{"status":"ok","plan":"Free","period":null,"usedPercent":null}`), none, "", "Free", nil},
		{"unified no billing", grokUnifiedBanner, unified(`{"status":"noBillingData"}`), none, "", "", nil},
		{"unified team", grokUnifiedBanner, unified(`{"status":"managedByTeam"}`), none, "", "", ports.ErrAgentAccountNoAccess},
		{"unified team text", grokUnifiedBanner, unified(`Usage limits are managed by your team.`), none, "", "", ports.ErrAgentAccountNoAccess},
		{"unified renamed field", grokUnifiedBanner, unified(`{"status":"ok","period":"weekly","percentUsed":42}`), none, "", "", errGrokFormat},
		{"unified new status", grokUnifiedBanner, unified(`{"status":"paused"}`), none, "", "", errGrokFormat},
		{"unified not JSON", grokUnifiedBanner, unified(`42% used`), none, "", "", errGrokFormat},
		{"unified expired", grokUnifiedBanner, fails("Error: Your sign-in was rejected or has expired."), none, "", "", ports.ErrAgentAccountSignInExpired},
		{"unified rate limited", grokUnifiedBanner, fails("Error: HTTP 429 secret-token"), none, "", "", errGrokRateLimited},
		{"unified old service", grokUnifiedBanner, fails("Grok background service can" + `'"'"'` + "t report usage yet"), none, "", "", ports.ErrAgentAccountCLIOutdated},
		{"unified other failure", grokUnifiedBanner, fails("Error: secret-token"), none, "", "", errGrokUsage},
		{"shell weekly", grokShellBanner, billing(`{"config":{"creditUsagePercent":12,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","end":"2027-01-03T00:00:00Z"}},"subscription_tier":"SuperGrok"}`), 12, "Weekly", "SuperGrok", nil},
		{"shell omitted zero", grokShellBanner, billing(`{"config":{"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY","end":"2027-01-03T00:00:00Z"}}}`), 0, "Weekly", "", nil},
		{"shell renamed field", grokShellBanner, billing(`{"config":{"usagePercentage":80,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY"}}}`), none, "", "", errGrokFormat},
		{"shell budget", grokShellBanner, billing(`{"config":{"monthlyLimit":{"val":2000},"used":{"val":500},"billingPeriodEnd":"2027-01-03T00:00:00Z"}}`), 25, "Monthly", "", nil},
		{"shell no plan", grokShellBanner, billing(`{"config":null}`), none, "", "", nil},
		{"shell changed", grokShellBanner, billing(`{"usage":[]}`), none, "", "", errGrokFormat},
		{"shell expired", grokShellBanner, shell(`"error":{"code":-32603,"message":"Internal error","data":"Billing service error: Invalid or expired credentials"}`), none, "", "", ports.ErrAgentAccountSignInExpired},
		{"shell rate limited", grokShellBanner, shell(`"error":{"code":-32603,"message":"Internal error","data":"Billing service error: HTTP 429"}`), none, "", "", errGrokRateLimited},
		{"shell too old", grokShellBanner, shell(`"error":{"code":-32601,"message":"Method not found"}`), none, "", "", ports.ErrAgentAccountCLIOutdated},
	} {
		t.Run(tc.name, func(t *testing.T) {
			grok := newFakeGrok(t, tc.banner, tc.body)
			entry := grokShellEntry
			if tc.banner == grokUnifiedBanner {
				entry = grokUnifiedEntry
			}
			grok.signIn(t, entry, time.Hour, "refresh")
			probe := grok.ReadAccount(context.Background(), "")
			if probe.IdentityErr != nil || !probe.Identity.SignedIn || probe.Identity.Plan != tc.plan {
				t.Fatalf("identity = %+v, error = %v", probe.Identity, probe.IdentityErr)
			}
			if !errors.Is(probe.LimitsErr, tc.err) || (tc.err == nil) != (probe.LimitsErr == nil) {
				t.Fatalf("error = %v, want %v", probe.LimitsErr, tc.err)
			}
			if probe.LimitsErr != nil {
				if strings.Contains(probe.LimitsErr.Error(), "secret-token") {
					t.Fatal("the error repeats Grok's own text")
				}
				return
			}
			if tc.used == none {
				if len(probe.Limits.Windows) != 0 {
					t.Fatalf("windows = %+v, want none", probe.Limits.Windows)
				}
				return
			}
			if len(probe.Limits.Windows) != 1 || probe.Limits.Windows[0].UsedPercent != tc.used || probe.Limits.Windows[0].Label != tc.label {
				t.Fatalf("windows = %+v", probe.Limits.Windows)
			}
		})
	}
}

func TestGrokWithoutPlanLogin(t *testing.T) {
	for _, key := range []string{"", "xai-key"} {
		grok := newFakeGrok(t, grokUnifiedBanner, "exit 1")
		grok.signIn(t, grokShellEntry, time.Hour, "refresh")
		t.Setenv("XAI_API_KEY", key)
		probe := grok.ReadAccount(context.Background(), "")
		if probe.IdentityErr != nil || probe.LimitsErr != nil || probe.Identity.SignedIn || probe.Identity.LoggedIn != (key != "") || grok.started() {
			t.Fatalf("key %q: probe = %+v, started = %v", key, probe, grok.started())
		}
	}
	grok := newFakeGrok(t, grokShellBanner, "exit 1")
	grok.signIn(t, "xai::api_key", time.Hour, "")
	t.Setenv("XAI_API_KEY", "")
	if probe := grok.ReadAccount(context.Background(), ""); probe.IdentityErr != nil || probe.Identity.SignedIn || !probe.Identity.LoggedIn || grok.started() {
		t.Fatalf("saved key: probe = %+v, started = %v", probe, grok.started())
	}
}
