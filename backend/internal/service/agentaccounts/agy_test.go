package agentaccounts

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type fakeAgyCombined struct {
	calls atomic.Int32
	probe func() ports.AgentAccountProbe
}

func (*fakeAgyCombined) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderAgy }
func (*fakeAgyCombined) LaunchEnv(string) map[string]string    { return nil }
func (*fakeAgyCombined) Prepare(string) error                  { return nil }
func (*fakeAgyCombined) OptionalCLI() bool                     { return true }
func (*fakeAgyCombined) LoginArgv(context.Context) ([]string, error) {
	return nil, ports.ErrAgentAccountProviderMismatch
}
func (*fakeAgyCombined) Logout(context.Context, string) error {
	return ports.ErrAgentAccountProviderMismatch
}
func (f *fakeAgyCombined) Identity(context.Context, string) (domain.AgentAccountIdentityCheck, error) {
	p := f.ReadAccount(context.Background(), "")
	return p.Identity, p.IdentityErr
}
func (f *fakeAgyCombined) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	p := f.ReadAccount(context.Background(), "")
	if p.Limits == nil {
		return domain.AgentAccountLimits{}, errors.New("no limits")
	}
	return *p.Limits, p.LimitsErr
}
func (f *fakeAgyCombined) ReadAccount(context.Context, string) ports.AgentAccountProbe {
	f.calls.Add(1)
	return f.probe()
}

// TestAgyComputerLoginLifecycle: agy's "This computer" account is hidden until
// agy is installed, then reads its sign-in and limits in one /usage run.
func TestAgyComputerLoginLifecycle(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	reset := now.Add(3 * time.Hour)
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	limitLog := &fakeLimitLog{}

	currentProbe := ports.AgentAccountProbe{IdentityErr: ports.ErrAgentBinaryNotFound}
	agyCLI := &fakeAgyCombined{probe: func() ports.AgentAccountProbe { return currentProbe }}
	svc := New(store, []ports.AgentAccountProviderCLI{agyCLI}, t.TempDir(), fakeTerminals{}, nil)
	svc.now = func() time.Time { return now }
	svc.SetLimitLog(limitLog)

	// Uninstalled Agy is omitted from List so users without Agy see no warning.
	views, err := svc.List(ctx, false)
	if err != nil {
		t.Fatalf("List (missing): %v", err)
	}
	if len(views) != 0 {
		t.Fatalf("views when agy missing = %+v, want empty", views)
	}
	if agyCLI.calls.Load() != 1 {
		t.Fatalf("combined probe calls = %d, want 1", agyCLI.calls.Load())
	}

	// Once installed and signed in, refresh reads identity and limits in ONE call.
	currentProbe = ports.AgentAccountProbe{
		Identity: domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true},
		Limits: &domain.AgentAccountLimits{
			FetchedAt: now,
			Windows: []domain.AgentAccountLimitWindow{
				{ID: "gemini-5h", Label: "Gemini · Session (5h)", UsedPercent: 12, DurationMinutes: 300, ResetsAt: &reset, Scope: "Gemini"},
			},
		},
	}
	views, err = svc.List(ctx, true)
	if err != nil {
		t.Fatalf("List (signed in): %v", err)
	}
	if agyCLI.calls.Load() != 2 {
		t.Fatalf("combined probe calls after refresh = %d, want 2 (1 per List)", agyCLI.calls.Load())
	}
	if len(views) != 1 || views[0].Account.ID != "device-agy" || views[0].Account.Provider != domain.AgentAccountProviderAgy ||
		!views[0].SignedIn || !views[0].Default || views[0].Limits == nil || len(views[0].Limits.Windows) != 1 {
		t.Fatalf("views = %+v", views)
	}
	if len(limitLog.readings) != 1 || limitLog.readings[0].Provider != domain.AgentAccountProviderAgy || limitLog.readings[0].WindowID != "gemini-5h" {
		t.Fatalf("recorded limit readings = %+v", limitLog.readings)
	}

	// A session launched with no account picked runs on device-agy, the default.
	if err := svc.BindSession(ctx, "sess-1", domain.HarnessAgy, ""); err != nil {
		t.Fatalf("BindSession(agy, default) = %v", err)
	}
	accountID, limits, err := svc.SessionLimits(ctx, "sess-1", domain.HarnessAgy, false)
	if err != nil || accountID != "device-agy" || len(limits.Windows) != 1 {
		t.Fatalf("SessionLimits = %q, %+v, %v", accountID, limits, err)
	}
}
