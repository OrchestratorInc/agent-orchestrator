package agentaccount

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	perplexityAccountJSON = `{"signed_in":true,"email":"person@example.com","org_uuid":null,"capabilities":{"standing":"active","plan":{"tier":"pro"}}}`
	perplexityBalance     = `"balance":{"kind":"credits","credits":0.0,"pool_depleted":false}`
)

func TestPerplexityUsageParsing(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	reset := time.Date(2026, 12, 27, 14, 52, 31, 780000000, time.UTC)
	weekly := func(id, label string, used float64, resetsAt *time.Time) domain.AgentAccountLimitWindow {
		return domain.AgentAccountLimitWindow{ID: id, Label: label, UsedPercent: used, ResetsAt: resetsAt, DurationMinutes: perplexityWeekMinutes}
	}
	for _, test := range []struct {
		name     string
		out      string
		windows  []domain.AgentAccountLimitWindow
		noLimits bool
		err      string
		is       error
	}{
		{name: "used up", out: `{` + perplexityBalance + `,"included":{"kind":"weekly","percent_used":100,"percent_left":0,"resets_at":"2026-12-27T14:52:31.780000Z"}}`,
			windows: []domain.AgentAccountLimitWindow{weekly("included-weekly", "Weekly", 100, &reset)}},
		{name: "not started", out: `{"included":{"kind":"weekly","percent_used":0,"percent_left":100,"resets_at":null}}`,
			windows: []domain.AgentAccountLimitWindow{weekly("included-weekly", "Weekly", 0, nil)}},
		{name: "only percent left", out: `{"included":{"kind":"weekly","percent_left":63}}`,
			windows: []domain.AgentAccountLimitWindow{weekly("included-weekly", "Weekly", 37, nil)}},
		{name: "separate modes", out: `{"included":{"kind":"weekly","instant":{"kind":"weekly","percent_used":10},"higher_modes":{"kind":"weekly","percent_used":20}}}`,
			windows: []domain.AgentAccountLimitWindow{weekly("instant-weekly", "Instant · Weekly", 10, nil), weekly("higher_modes-weekly", "Higher modes · Weekly", 20, nil)}},
		{name: "separate modes beside included", out: `{"included":null,"instant":{"kind":"weekly","percent_used":10}}`,
			windows: []domain.AgentAccountLimitWindow{weekly("instant-weekly", "Instant · Weekly", 10, nil)}},
		{name: "plan without limits", out: `{` + perplexityBalance + `,"included":null}`, noLimits: true},
		{name: "provider read error", out: `{` + perplexityBalance + `,"included":null,"included_error":"unavailable"}`, err: "could not be read"},
		{name: "older CLI", out: `{` + perplexityBalance + `}`, is: ports.ErrAgentAccountCLIOutdated},
		{name: "window already reset", out: `{"included":{"kind":"weekly","percent_used":80,"resets_at":"2026-12-26T11:59:59Z"}}`, err: "already reset"},
		{name: "renamed percent", out: `{"included":{"kind":"weekly","used":80}}`, err: "unrecognized answer"},
		{name: "percent out of range", out: `{"included":{"kind":"weekly","percent_used":180}}`, err: "unrecognized answer"},
		{name: "reset in another format", out: `{"included":{"kind":"weekly","percent_used":8,"resets_at":1798383151}}`, err: "unrecognized answer"},
		{name: "not JSON", out: `Included in Pro: 63% left`, err: "unrecognized answer"},
		{name: "empty object", out: `{}`, err: "unrecognized answer"},
	} {
		t.Run(test.name, func(t *testing.T) {
			limits, err := parsePerplexityUsage([]byte(test.out), now)
			if test.err != "" || test.is != nil {
				if err == nil || !strings.Contains(err.Error(), test.err) || (test.is != nil && !errors.Is(err, test.is)) {
					t.Fatalf("err = %v, want %q / %v", err, test.err, test.is)
				}
				if len(limits.Windows) != 0 || limits.NoPlanLimits {
					t.Fatalf("a failed read returned limits: %+v", limits)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if limits.NoPlanLimits != test.noLimits || !limits.FetchedAt.Equal(now) || len(limits.Windows) != len(test.windows) {
				t.Fatalf("limits = %+v", limits)
			}
			for i, want := range test.windows {
				got := limits.Windows[i]
				sameReset := (got.ResetsAt == nil) == (want.ResetsAt == nil) && (got.ResetsAt == nil || got.ResetsAt.Equal(*want.ResetsAt))
				got.ResetsAt, want.ResetsAt = nil, nil
				if got != want || !sameReset {
					t.Errorf("window %d = %+v, want %+v", i, limits.Windows[i], test.windows[i])
				}
			}
		})
	}
}

func TestPerplexityReadAccount(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in CLI is a shell script")
	}
	usage := `{"included":{"kind":"weekly","percent_used":40,"percent_left":60,"resets_at":"2999-01-01T00:00:00Z"}}`
	fail := func(status, code string) string {
		return `echo '{"error":"private text","code":"` + code + `"}'; exit ` + status
	}
	answer := func(json string) string { return `echo '` + json + `'` }
	for _, test := range []struct {
		name                   string
		account, usage         string
		signedIn               bool
		identityErr, limitsErr error
		limitsText             string
	}{
		{name: "success", account: answer(perplexityAccountJSON), usage: answer(usage), signedIn: true},
		{name: "signed out", account: fail("3", "sign_in_required"), usage: "exit 1"},
		{name: "signed out in between", account: answer(perplexityAccountJSON), usage: fail("3", "sign_in_required")},
		{name: "expired", account: fail("4", "credentials_rejected"), usage: "exit 1", identityErr: ports.ErrAgentAccountSignInExpired},
		{name: "expired at the limits", account: answer(perplexityAccountJSON), usage: fail("4", "credentials_rejected"), identityErr: ports.ErrAgentAccountSignInExpired},
		{name: "no access", account: answer(perplexityAccountJSON), usage: fail("6", "not_enabled"), signedIn: true, limitsErr: ports.ErrAgentAccountNoAccess},
		{name: "outdated", account: answer(perplexityAccountJSON), usage: fail("8", "update_required"), signedIn: true, limitsErr: ports.ErrAgentAccountCLIOutdated},
		{name: "rate limited", account: answer(perplexityAccountJSON), usage: fail("7", "rate_limited"), signedIn: true, limitsText: "rate_limited"},
		{name: "changed format", account: answer(perplexityAccountJSON), usage: answer(`{"weekly":4}`), signedIn: true, limitsText: "unrecognized answer"},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			bin := filepath.Join(dir, "perplexity")
			script := "#!/bin/sh\n" +
				`[ "$PERPLEXITY_CLI_LOG" = off ] && [ "$DO_NOT_TRACK" = 1 ] || exit 90` + "\n" +
				`case "$*" in` + "\n'account status --json') " + test.account + " ;;\n'computer usage --json') " + test.usage + " ;;\n*) exit 91 ;;\nesac\n"
			if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			provider := &Perplexity{Binary: func(context.Context) (string, error) { return bin, nil }}
			probe := provider.ReadAccount(context.Background(), "")
			if !errors.Is(probe.IdentityErr, test.identityErr) || (test.identityErr == nil && probe.IdentityErr != nil) {
				t.Fatalf("IdentityErr = %v, want %v", probe.IdentityErr, test.identityErr)
			}
			if probe.Identity.SignedIn != test.signedIn {
				t.Fatalf("SignedIn = %v, want %v", probe.Identity.SignedIn, test.signedIn)
			}
			if test.signedIn && (probe.Identity.Email != "person@example.com" || probe.Identity.Plan != "pro") {
				t.Fatalf("Identity = %+v", probe.Identity)
			}
			wantLimitsErr := test.limitsErr != nil || test.limitsText != ""
			if (probe.LimitsErr != nil) != wantLimitsErr || (test.limitsErr != nil && !errors.Is(probe.LimitsErr, test.limitsErr)) {
				t.Fatalf("LimitsErr = %v, want %v", probe.LimitsErr, test.limitsErr)
			}
			for _, err := range []error{probe.IdentityErr, probe.LimitsErr} {
				if err != nil && (!strings.Contains(err.Error(), test.limitsText) || strings.Contains(err.Error(), "private text")) {
					t.Fatalf("error text = %q", err)
				}
			}
			if hasLimits := probe.Limits != nil; hasLimits != (test.signedIn && !wantLimitsErr) {
				t.Fatalf("Limits = %+v", probe.Limits)
			}
		})
	}
}

func TestPerplexityRejectsUsageOfAnotherLogin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in CLI is a shell script")
	}
	dir := t.TempDir()
	bin, switched := filepath.Join(dir, "perplexity"), filepath.Join(dir, "switched")
	script := "#!/bin/sh\n" +
		`if [ "$1" = computer ]; then : > "` + switched + `"; echo '{"included":{"kind":"weekly","percent_used":40}}'; exit; fi` + "\n" +
		`if [ -e "` + switched + `" ]; then echo '{"signed_in":true,"email":"other@example.com"}'; else echo '` + perplexityAccountJSON + "'; fi\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	provider := &Perplexity{Binary: func(context.Context) (string, error) { return bin, nil }}
	probe := provider.ReadAccount(t.Context(), "")
	if probe.Limits != nil || !errors.Is(probe.LimitsErr, ports.ErrAgentAccountChanged) || probe.Identity.Email != "other@example.com" {
		t.Fatalf("usage kept across a login change: %+v", probe)
	}
}
