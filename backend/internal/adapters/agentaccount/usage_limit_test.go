package agentaccount

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestClaudeLimitsAutoResumeResetUsesOnlyUnambiguousRollingWindows(t *testing.T) {
	now := time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)
	const first = `{"utilization":100,"resets_at":"2026-08-02T10:01:00Z"}`
	for _, tc := range []struct {
		name  string
		body  string
		reset int64
	}{
		{"global session", `{"five_hour":` + first + `}`, 1785664860},
		{"latest saturated global window", `{"five_hour":` + first + `,"seven_day":{"utilization":100,"resets_at":"2026-08-02T10:02:00Z"}}`, 1785664920},
		{"unsaturated model is not blocking", `{"five_hour":` + first + `,"seven_day_opus":{"utilization":20}}`, 1785664860},
		{"saturated model cannot identify failed scope", `{"five_hour":` + first + `,"seven_day_opus":` + first + `}`, 0},
		{"unknown model scope", `{"five_hour":` + first + `,"model_scoped":[{"display_name":"other","utilization":100,"resets_at":"2026-08-02T10:02:00Z"}]}`, 0},
		{"incomplete model meter", `{"five_hour":` + first + `,"seven_day_sonnet":{}}`, 0},
		{"paid spend is ambiguous", `{"five_hour":` + first + `,"spend":{"enabled":true}}`, 0},
		{"disabled extra usage", `{"five_hour":` + first + `,"spend":{"enabled":false}}`, 1785664860},
		{"other saturated window missing reset", `{"five_hour":` + first + `,"seven_day":{"utilization":100}}`, 0},
		{"missing utilization", `{"five_hour":` + first + `,"seven_day":{"resets_at":"2026-08-02T10:02:00Z"}}`, 0},
		{"invalid utilization", `{"five_hour":{"utilization":101,"resets_at":"2026-08-02T10:01:00Z"}}`, 0},
		{"elapsed reset", `{"five_hour":{"utilization":100,"resets_at":"2026-08-02T10:00:00Z"}}`, 0},
		{"display date has no timezone", `{"five_hour":{"utilization":100,"resets_at":"10:01am"}}`, 0},
		{"not saturated", `{"five_hour":{"utilization":99,"resets_at":"2026-08-02T10:01:00Z"}}`, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var body claudeUsageBody
			if err := json.Unmarshal([]byte(`{"rate_limits":`+tc.body+`}`), &body); err != nil {
				t.Fatal(err)
			}
			got := body.limits(now)
			if (tc.reset == 0 && got.AutoResumeResetsAt != nil) ||
				(tc.reset != 0 && (got.AutoResumeResetsAt == nil || got.AutoResumeResetsAt.Unix() != tc.reset)) {
				t.Fatalf("safe account reset = %v, want Unix %d", got.AutoResumeResetsAt, tc.reset)
			}
		})
	}
}

func TestClaudeLimitsIncompleteWindow(t *testing.T) {
	for _, tc := range []struct {
		body       string
		incomplete bool
	}{
		{`{"five_hour":{"utilization":2},"seven_day":{"utilization":2}}`, false},
		{`{"five_hour":{"utilization":2},"seven_day_opus":null}`, false},
		{`{"five_hour":{"utilization":2},"seven_day":{"resets_at":"2026-08-02T10:02:00Z"}}`, true},
		{`{"five_hour":{"utilization":-1}}`, true},
	} {
		var body claudeUsageBody
		if err := json.Unmarshal([]byte(`{"rate_limits":`+tc.body+`}`), &body); err != nil {
			t.Fatal(err)
		}
		if got := body.limits(time.Now()).Incomplete; got != tc.incomplete {
			t.Fatalf("%s: incomplete = %v, want %v", tc.body, got, tc.incomplete)
		}
	}
}

func TestCodexLimitsIncomplete(t *testing.T) {
	window := &domain.CodexCapacityWindow{UsedPercent: 2}
	for _, tc := range []struct {
		name       string
		capacity   ports.CodexCapacityObservation
		incomplete bool
	}{
		{"complete", ports.CodexCapacityObservation{Overall: &domain.CodexCapacityBucket{LimitID: "codex", Primary: window, Reached: domain.CodexCapacityNotReached}}, false},
		{"dropped bucket", ports.CodexCapacityObservation{DroppedBucket: true, Overall: &domain.CodexCapacityBucket{LimitID: "codex", Primary: window, Reached: domain.CodexCapacityNotReached}}, true},
		{"partial read", ports.CodexCapacityObservation{Partial: true, Overall: &domain.CodexCapacityBucket{LimitID: "codex", Primary: window, Reached: domain.CodexCapacityNotReached}}, true},
		{"dropped window", ports.CodexCapacityObservation{Overall: &domain.CodexCapacityBucket{LimitID: "codex", Primary: window, Reached: domain.CodexCapacityNotReached, InvalidWindow: true}}, true},
		{"reached bucket", ports.CodexCapacityObservation{Overall: &domain.CodexCapacityBucket{LimitID: "codex", Primary: window, Reached: domain.CodexCapacityNotReached},
			AdditionalBuckets: []domain.CodexCapacityBucket{{LimitID: "spark", Primary: window, Reached: domain.CodexCapacityReached}}}, true},
	} {
		cli := &Codex{Accounts: &limitsAccountFactory{client: &limitsAccountClient{capacity: tc.capacity}}}
		limits, err := cli.Limits(context.Background(), "/bound-codex")
		if err != nil || limits.Incomplete != tc.incomplete {
			t.Fatalf("%s: incomplete = %v, want %v, err = %v", tc.name, limits.Incomplete, tc.incomplete, err)
		}
	}
}

type limitsAccountFactory struct {
	ports.CodexAccountClientFactory
	client *limitsAccountClient
	home   string
	opens  int
	err    error
}

func (f *limitsAccountFactory) Open(_ context.Context, account ports.CodexAccountContext) (ports.CodexAccountClient, error) {
	f.home = account.Home
	f.opens++
	return f.client, f.err
}

type limitsAccountClient struct {
	ports.CodexAccountClient
	account                           ports.CodexAccountObservation
	capacity                          ports.CodexCapacityObservation
	usage                             ports.CodexUsageObservation
	readErr, capacityErr, usageErr    error
	reads, capacities, usages, closes int
}

func (c *limitsAccountClient) Read(_ context.Context, refresh bool) (ports.CodexAccountObservation, error) {
	if refresh {
		panic("unexpected token refresh")
	}
	c.reads++
	return c.account, c.readErr
}

func (c *limitsAccountClient) ReadCapacity(context.Context) (ports.CodexCapacityObservation, error) {
	c.capacities++
	return c.capacity, c.capacityErr
}

func (c *limitsAccountClient) ReadUsage(context.Context) (ports.CodexUsageObservation, error) {
	c.usages++
	return c.usage, c.usageErr
}

func (c *limitsAccountClient) Close() error { c.closes++; return nil }

func TestCodexLimitsPreservesPrivateSafeReset(t *testing.T) {
	reset := time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)
	factory := &limitsAccountFactory{client: &limitsAccountClient{capacity: ports.CodexCapacityObservation{
		AutoResumeResetsAt: &reset,
		Overall: &domain.CodexCapacityBucket{LimitID: "codex", Primary: &domain.CodexCapacityWindow{
			UsedPercent: 100, ResetsAt: &reset,
		}},
	}}}
	cli := &Codex{Accounts: factory}
	for _, known := range []bool{true, false} {
		if !known {
			factory.client.capacity.AutoResumeResetsAt = nil
		}
		limits, err := cli.Limits(context.Background(), "/bound-codex")
		if err != nil || factory.home != "/bound-codex" || len(limits.Windows) != 1 {
			t.Fatalf("limits = %+v, home = %q, error = %v", limits, factory.home, err)
		}
		if known != (limits.AutoResumeResetsAt != nil) || (known && !limits.AutoResumeResetsAt.Equal(reset)) {
			t.Fatalf("native safe deadline was lost or inferred from display: %+v", limits)
		}
		encoded, err := json.Marshal(limits)
		if err != nil || strings.Contains(string(encoded), "AutoResume") || strings.Contains(string(encoded), "autoResume") {
			t.Fatalf("private reset leaked into account JSON: %s, %v", encoded, err)
		}
	}
}

func TestCodexLimitsReachedBucketLeavesNoHandoffRoom(t *testing.T) {
	spark := "GPT-5.3-Codex-Spark"
	for _, tc := range []struct {
		name     string
		capacity ports.CodexCapacityObservation
		model    string
		ok       bool
	}{
		{"reached overall bucket at 12%", ports.CodexCapacityObservation{
			Overall: &domain.CodexCapacityBucket{LimitID: "codex", Reached: domain.CodexCapacityReached, Primary: &domain.CodexCapacityWindow{UsedPercent: 12}},
		}, "", false},
		{"reached spark bucket without windows", ports.CodexCapacityObservation{
			Overall:           &domain.CodexCapacityBucket{LimitID: "codex", Primary: &domain.CodexCapacityWindow{UsedPercent: 20}},
			AdditionalBuckets: []domain.CodexCapacityBucket{{LimitID: "spark", DisplayName: &spark, Reached: domain.CodexCapacityReached}},
		}, "gpt-5.3-codex-spark", false},
		{"another model ignores the reached spark bucket", ports.CodexCapacityObservation{
			Overall:           &domain.CodexCapacityBucket{LimitID: "codex", Primary: &domain.CodexCapacityWindow{UsedPercent: 20}},
			AdditionalBuckets: []domain.CodexCapacityBucket{{LimitID: "spark", DisplayName: &spark, Reached: domain.CodexCapacityReached}},
		}, "gpt-5.5", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cli := &Codex{Accounts: &limitsAccountFactory{client: &limitsAccountClient{capacity: tc.capacity}}}
			limits, err := cli.Limits(context.Background(), "/codex")
			if err != nil {
				t.Fatal(err)
			}
			if room, ok := limits.HandoffHeadroom(domain.AgentAccountProviderCodex, tc.model); ok != tc.ok {
				t.Fatalf("HandoffHeadroom = %v, %v; want ok %v (windows %+v)", room, ok, tc.ok, limits.Windows)
			}
		})
	}
}

func TestClaudeLimitsReportsUnavailableUsageAsError(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub")
	}
	bin := filepath.Join(t.TempDir(), "claude")
	reply := `{"type":"control_response","response":{"subtype":"success","request_id":"ao-usage","response":{"rate_limits_available":true,"rate_limits":null}}}`
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nread -r _\necho '"+reply+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	for _, tc := range []struct {
		name          string
		credentials   string
		settings      string
		status        int
		wantSignedOut bool
		wantProbe     bool
		wantHost      string
	}{
		{"accepted login", fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-ok","refreshToken":"r","expiresAt":%d}}`, now+3600_000), "", http.StatusOK, false, true, "api.anthropic.com"},
		{"rejected login", fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-dead","refreshToken":"r","expiresAt":%d}}`, now+3600_000), "", http.StatusUnauthorized, true, true, "api.anthropic.com"},
		{"expired login the CLI renews", fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-old","refreshToken":"r","expiresAt":%d}}`, now-60_000), "", http.StatusUnauthorized, false, false, ""},
		{"no stored login", "", "", http.StatusUnauthorized, false, false, ""},
		{"login routed elsewhere by settings", fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-ok","refreshToken":"r","expiresAt":%d}}`, now+3600_000), `{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example"}}`, http.StatusUnauthorized, false, false, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("ANTHROPIC_BASE_URL", "https://ambient.example")
			home := t.TempDir()
			t.Setenv("TMPDIR", t.TempDir())
			if tc.credentials != "" {
				write(t, filepath.Join(home, ".credentials.json"), tc.credentials)
			}
			if tc.settings != "" {
				write(t, filepath.Join(home, "settings.json"), tc.settings)
			}
			probed, host := false, ""
			c := &Claude{
				Binary: func(context.Context) (string, error) { return bin, nil },
				HTTPClient: &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
					probed, host = true, r.URL.Host
					return &http.Response{StatusCode: tc.status, Body: io.NopCloser(strings.NewReader(`{"data":[]}`)), Header: http.Header{}}, nil
				})},
			}
			_, err := c.Limits(context.Background(), home)
			if err == nil || errors.Is(err, ports.ErrAgentAuthRequired) != tc.wantSignedOut {
				t.Fatalf("Limits error = %v, want signed out %v", err, tc.wantSignedOut)
			}
			if !tc.wantSignedOut && !strings.Contains(err.Error(), "could not fetch") && !errors.Is(err, ports.ErrAgentAccountRenewalPending) {
				t.Fatalf("Limits error = %v, want could not fetch", err)
			}
			if probed != tc.wantProbe {
				t.Fatalf("probed = %v, want %v", probed, tc.wantProbe)
			}
			if host != tc.wantHost {
				t.Fatalf("probed %q, want %q", host, tc.wantHost)
			}
		})
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCodexIdentityReportsTheWorkspaceAsTheOrganization(t *testing.T) {
	email := "a@example.com"
	client := &limitsAccountClient{account: ports.CodexAccountObservation{
		Authentication: domain.AgentAuthenticationAuthorized, Method: domain.CodexAuthMethodChatGPT,
		Email: &email, WorkspaceID: "ws-1", WorkspaceName: "Acme",
	}}
	cli := &Codex{Accounts: &limitsAccountFactory{client: client}}
	got, err := cli.Identity(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !got.SignedIn || got.Email != email || got.OrgID != "ws-1" || got.OrgName != "Acme" {
		t.Fatalf("identity = %+v", got)
	}
}

func TestCodexReadAccount(t *testing.T) {
	email, plan, model, day := "a@example.com", "pro", "Spark", "2026-12-01"
	session, week, tokens := int64(300), int64(10080), int64(42)
	reset := time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)
	client := &limitsAccountClient{
		account: ports.CodexAccountObservation{
			Authentication: domain.AgentAuthenticationAuthorized, Method: domain.CodexAuthMethodChatGPT,
			Email: &email, WorkspaceID: "ws-1", WorkspaceName: "Workspace one",
		},
		capacity: ports.CodexCapacityObservation{
			Plan: &plan, AutoResumeResetsAt: &reset, Partial: true, DroppedBucket: true,
			Overall: &domain.CodexCapacityBucket{LimitID: "codex", Reached: domain.CodexCapacityNotReached,
				Primary:   &domain.CodexCapacityWindow{UsedPercent: -1, WindowDurationMinutes: &session, ResetsAt: &reset},
				Secondary: &domain.CodexCapacityWindow{UsedPercent: 150, WindowDurationMinutes: &week}},
			AdditionalBuckets: []domain.CodexCapacityBucket{{LimitID: "spark", DisplayName: &model, Reached: domain.CodexCapacityReached,
				Primary: &domain.CodexCapacityWindow{UsedPercent: 30}}},
			ResetCredits: &domain.CodexResetCreditsSummary{AvailableCount: 2},
		},
		usage: ports.CodexUsageObservation{LatestDayTokens: &tokens, LifetimeTokens: &tokens, PeakDailyTokens: &tokens,
			LatestDayStartDate: &day, LongestRunningTurnSeconds: &tokens, CurrentStreakDays: &tokens},
	}
	factory := &limitsAccountFactory{client: client}
	cli := &Codex{Accounts: factory, DeviceHome: "/device"}
	reader := any(cli).(ports.AgentAccountCombinedReader)
	ctx := context.Background()
	identity, err := cli.Identity(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	limits, err := cli.Limits(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	probe := reader.ReadAccount(ctx, "")
	if probe.IdentityErr != nil || probe.LimitsErr != nil || probe.Limits == nil {
		t.Fatalf("probe = %+v", probe)
	}
	if !reflect.DeepEqual(probe.Identity, identity) || !identity.SignedIn || !identity.LoggedIn || identity.Email != email || identity.Plan != plan || identity.OrgID != "ws-1" || identity.OrgName != "Workspace one" {
		t.Fatalf("identity = %+v, standalone = %+v", probe.Identity, identity)
	}
	if probe.Limits.FetchedAt.IsZero() || probe.Limits.FetchedAt.Location() != time.UTC {
		t.Fatal("missing UTC fetch time")
	}
	probe.Limits.FetchedAt = limits.FetchedAt
	if !reflect.DeepEqual(*probe.Limits, limits) || len(limits.Windows) != 3 || limits.Windows[0].UsedPercent != 0 || limits.Windows[1].UsedPercent != 100 || limits.Activity == nil {
		t.Fatalf("limits = %+v, standalone = %+v", probe.Limits, limits)
	}
	if factory.home != "/device" || factory.opens != 3 || client.closes != 3 || client.reads != 2 || client.capacities != 3 || client.usages != 2 {
		t.Fatalf("factory = %+v, client = %+v", factory, client)
	}
	client.account.WorkspaceID, client.account.WorkspaceName = "ws-2", "Workspace two"
	other := reader.ReadAccount(ctx, "/account")
	if factory.home != "/account" || other.Identity.Email != identity.Email || other.Identity.OrgID != "ws-2" || other.Identity.OrgName != "Workspace two" {
		t.Fatalf("workspace identity = %+v, home = %q", other.Identity, factory.home)
	}
}

func TestCodexReadAccountFailures(t *testing.T) {
	failure := errors.New("unavailable")
	for _, tc := range []struct {
		name                                    string
		openErr, readErr, capacityErr, usageErr error
		signedOut, apiKey                       bool
		reads, capacities, usages, closes       int
	}{
		{name: "open", openErr: failure},
		{name: "identity", readErr: failure, reads: 1, closes: 1},
		{name: "capacity", capacityErr: ports.ErrCodexOAuthTokenRevoked, reads: 1, capacities: 1, closes: 1},
		{name: "usage", usageErr: failure, reads: 1, capacities: 1, usages: 1, closes: 1},
		{name: "signed out", signedOut: true, reads: 1, closes: 1},
		{name: "API key", apiKey: true, reads: 1, closes: 1},
		{name: "missing plan and email", reads: 1, capacities: 1, usages: 1, closes: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := &limitsAccountClient{
				account: ports.CodexAccountObservation{Authentication: domain.AgentAuthenticationAuthorized, Method: domain.CodexAuthMethodChatGPT},
				readErr: tc.readErr, capacityErr: tc.capacityErr, usageErr: tc.usageErr,
			}
			if tc.signedOut {
				client.account.Authentication = domain.AgentAuthenticationUnknown
			}
			if tc.apiKey {
				client.account.Method = domain.CodexAuthMethodAPIKey
			}
			factory := &limitsAccountFactory{client: client, err: tc.openErr}
			cli := &Codex{Accounts: factory}
			probe := any(cli).(ports.AgentAccountCombinedReader).ReadAccount(context.Background(), "/account")
			identityErr := tc.openErr
			if identityErr == nil {
				identityErr = tc.readErr
			}
			if !errors.Is(probe.IdentityErr, identityErr) || !errors.Is(probe.LimitsErr, tc.capacityErr) {
				t.Fatalf("probe errors = %v, %v", probe.IdentityErr, probe.LimitsErr)
			}
			if identityErr == nil && (probe.Identity.SignedIn != (!tc.signedOut && !tc.apiKey) || probe.Identity.LoggedIn != !tc.signedOut) {
				t.Fatalf("identity = %+v", probe.Identity)
			}
			wantLimits := identityErr == nil && tc.capacityErr == nil && !tc.signedOut && !tc.apiKey
			if (probe.Limits != nil) != wantLimits || (tc.usageErr != nil && probe.Limits.Activity != nil) {
				t.Fatalf("limits = %+v", probe.Limits)
			}
			if factory.opens != 1 || client.reads != tc.reads || client.capacities != tc.capacities || client.usages != tc.usages || client.closes != tc.closes {
				t.Fatalf("factory = %+v, client = %+v", factory, client)
			}
			if _, err := cli.Identity(context.Background(), "/account"); !errors.Is(err, identityErr) {
				t.Fatalf("standalone identity error = %v, want %v", err, identityErr)
			}
			limitsErr := tc.openErr
			if limitsErr == nil {
				limitsErr = tc.capacityErr
			}
			if _, err := cli.Limits(context.Background(), "/account"); !errors.Is(err, limitsErr) {
				t.Fatalf("standalone limits error = %v, want %v", err, limitsErr)
			}
		})
	}
}

func TestCodexRefreshCallCounts(t *testing.T) {
	for _, combined := range []bool{false, true} {
		name := "standalone"
		if combined {
			name = "combined"
		}
		t.Run(name, func(t *testing.T) {
			client := &limitsAccountClient{account: ports.CodexAccountObservation{
				Authentication: domain.AgentAuthenticationAuthorized, Method: domain.CodexAuthMethodChatGPT,
			}}
			factory := &limitsAccountFactory{client: client}
			cli := &Codex{Accounts: factory}
			ctx := context.Background()
			for range 65 {
				if combined {
					probe := any(cli).(ports.AgentAccountCombinedReader).ReadAccount(ctx, "/account")
					if probe.IdentityErr != nil || probe.LimitsErr != nil {
						t.Fatalf("probe = %+v", probe)
					}
				} else {
					if _, err := cli.Identity(ctx, "/account"); err != nil {
						t.Fatal(err)
					}
					if _, err := cli.Limits(ctx, "/account"); err != nil {
						t.Fatal(err)
					}
				}
			}
			t.Logf("fake-client counts: refreshes=65 opens=%d closes=%d account=%d capacity=%d usage=%d RPCs=%d",
				factory.opens, client.closes, client.reads, client.capacities, client.usages, client.reads+client.capacities+client.usages)
			want := 130
			if combined {
				want = 65
			}
			if factory.opens != want || client.closes != want || client.capacities != want || client.reads != 65 || client.usages != 65 {
				t.Fatal("unexpected fake-client counts")
			}
		})
	}
}

func TestCodexReadAccountCheckedSkipsUsage(t *testing.T) {
	email, plan := "a@example.com", "pro"
	client := &limitsAccountClient{
		account: ports.CodexAccountObservation{Authentication: domain.AgentAuthenticationAuthorized,
			Method: domain.CodexAuthMethodChatGPT, Email: &email, WorkspaceID: "ws-2"},
		capacity: ports.CodexCapacityObservation{Plan: &plan, Overall: &domain.CodexCapacityBucket{
			Primary: &domain.CodexCapacityWindow{UsedPercent: 42},
		}},
	}
	factory := &limitsAccountFactory{client: client}
	cli := &Codex{Accounts: factory}
	checked := false
	probe := cli.ReadAccountChecked(context.Background(), "/account", func(identity domain.AgentAccountIdentityCheck) bool {
		checked = true
		if identity.Email != email || identity.Plan != plan || identity.OrgID != "ws-2" {
			t.Fatalf("identity = %+v", identity)
		}
		return false
	})
	if !checked || probe.IdentityErr != nil || probe.LimitsErr != nil || probe.Limits == nil || !probe.Identity.SignedIn {
		t.Fatalf("checked = %v, probe = %+v", checked, probe)
	}
	if len(probe.Limits.Windows) != 1 || probe.Limits.Windows[0].UsedPercent != 42 || probe.Limits.Activity != nil {
		t.Fatalf("expected capacity without activity, got %+v", probe.Limits)
	}
	if factory.opens != 1 || client.reads != 1 || client.capacities != 1 || client.usages != 0 || client.closes != 1 {
		t.Fatalf("factory = %+v, client = %+v", factory, client)
	}
}

func TestClaudeLimitsWorkWhenTheCLIRefusesTheLeanFlags(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the CLI")
	}
	bin := filepath.Join(t.TempDir(), "claude")
	script := `#!/bin/sh
case "$*" in *--strict-mcp-config*) echo "You cannot use --strict-mcp-config when an enterprise MCP config is present" >&2; exit 1;; esac
read -r _
echo '{"type":"control_response","response":{"subtype":"success","request_id":"ao-usage","response":{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":42}}}}}'
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	c := &Claude{Binary: func(context.Context) (string, error) { return bin, nil }}
	limits, err := c.Limits(context.Background(), "")
	if err != nil || len(limits.Windows) != 1 || limits.Windows[0].UsedPercent != 42 {
		t.Fatalf("limits = %+v, %v", limits, err)
	}
}
