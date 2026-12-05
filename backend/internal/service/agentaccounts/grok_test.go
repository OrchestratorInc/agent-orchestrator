package agentaccounts

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// fakeGrokCombined is a single-probe provider that names Grok.
type fakeGrokCombined struct{ *fakeAgyCombined }

func (fakeGrokCombined) Provider() domain.AgentAccountProvider {
	return domain.AgentAccountProviderGrok
}

func TestGrokDeviceOnlyAccountLifecycle(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	reset := now.Add(4 * 24 * time.Hour)
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	limitLog := &fakeLimitLog{}

	currentProbe := ports.AgentAccountProbe{IdentityErr: ports.ErrAgentBinaryNotFound}
	grokCLI := fakeGrokCombined{&fakeAgyCombined{probe: func() ports.AgentAccountProbe { return currentProbe }}}
	svc := New(store, []ports.AgentAccountProviderCLI{grokCLI}, t.TempDir(), fakeTerminals{}, nil)
	svc.now = func() time.Time { return now }
	svc.SetLimitLog(limitLog)

	// A computer without Grok Build lists no Grok row and no warning.
	views, err := svc.List(ctx, false)
	if err != nil {
		t.Fatalf("List (missing): %v", err)
	}
	if len(views) != 0 {
		t.Fatalf("views when grok is missing = %+v, want empty", views)
	}

	// Installed and signed in: one probe reads the sign-in and the weekly window.
	currentProbe = ports.AgentAccountProbe{
		Identity: domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: "dev@example.com", Plan: "SuperGrok"},
		Limits: &domain.AgentAccountLimits{
			FetchedAt: now,
			Windows:   []domain.AgentAccountLimitWindow{{ID: "weekly", Label: "Weekly", UsedPercent: 21, DurationMinutes: 10080, ResetsAt: &reset}},
		},
	}
	views, err = svc.List(ctx, true)
	if err != nil {
		t.Fatalf("List (signed in): %v", err)
	}
	if grokCLI.calls.Load() != 2 {
		t.Fatalf("probe calls = %d, want 2 (one per List)", grokCLI.calls.Load())
	}
	if len(views) != 1 || views[0].Account.ID != "device-grok" || views[0].Account.Provider != domain.AgentAccountProviderGrok ||
		!views[0].SignedIn || views[0].Default || views[0].Limits == nil || len(views[0].Limits.Windows) != 1 {
		t.Fatalf("views = %+v", views)
	}
	if len(limitLog.readings) != 1 || limitLog.readings[0].Provider != domain.AgentAccountProviderGrok || limitLog.readings[0].WindowID != "weekly" || limitLog.readings[0].Plan != "SuperGrok" {
		t.Fatalf("recorded limit readings = %+v", limitLog.readings)
	}
	if len(store.devices) != 0 {
		t.Fatalf("device-only grok must not save auto-color identity rows: %+v", store.devices)
	}

	// Limits resolve to the computer's login without a session binding.
	accountID, limits, err := svc.SessionLimits(ctx, "sess-1", domain.HarnessGrok, false)
	if err != nil || accountID != "device-grok" || len(limits.Windows) != 1 {
		t.Fatalf("SessionLimits = %q, %+v, %v", accountID, limits, err)
	}

	// A failed utilization refresh keeps the confirmed identity and last good
	// reading, but must not write a fabricated percentage to history.
	currentProbe.Limits = nil
	currentProbe.LimitsErr = errors.New("grok billing reported invalid credit usage percent")
	views, err = svc.List(ctx, true)
	if err != nil || len(views) != 1 || !views[0].SignedIn || !views[0].LoggedIn || views[0].LimitsErr == "" || views[0].Limits == nil || len(views[0].Limits.Windows) != 1 || views[0].Limits.Windows[0].UsedPercent != 21 {
		t.Fatalf("failed refresh = %+v, %v; want previous limits and confirmed login", views, err)
	}
	if len(limitLog.readings) != 1 {
		t.Fatalf("invalid refresh wrote history: %+v", limitLog.readings)
	}

	// Multi-account actions refuse Grok, and nothing is bound for it.
	if _, err := svc.StartLogin(ctx, domain.AgentAccountProviderGrok, LoginRequest{}); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("StartLogin(grok) = %v, want ErrAgentAccountProviderMismatch", err)
	}
	if err := svc.SetDefault(ctx, "device-grok"); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("SetDefault(device-grok) = %v, want ErrAgentAccountProviderMismatch", err)
	}
	if err := svc.CommitSession(ctx, "sess-1", domain.HarnessGrok, "device-grok"); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("CommitSession(grok) = %v, want ErrAgentAccountProviderMismatch", err)
	}
	if err := svc.BindSession(ctx, "sess-1", domain.HarnessGrok, ""); err != nil {
		t.Fatalf("BindSession(grok, default) = %v", err)
	}
	if err := svc.BindSession(ctx, "sess-1", domain.HarnessGrok, "other-id"); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("BindSession(grok, other) = %v, want ErrAgentAccountProviderMismatch", err)
	}
	if len(store.bindings) != 0 {
		t.Fatalf("BindSession(grok) wrote bindings: %+v", store.bindings)
	}
	if env, err := svc.SessionLaunchEnv(ctx, "sess-1", domain.HarnessGrok); err != nil || len(env) != 0 {
		t.Fatalf("SessionLaunchEnv = %v, %v", env, err)
	}
	if target, err := svc.HandoffTarget(ctx, "sess-1", domain.HarnessGrok, "grok-4.7"); err != nil || target != "" {
		t.Fatalf("HandoffTarget(grok) = %q, %v", target, err)
	}
}
