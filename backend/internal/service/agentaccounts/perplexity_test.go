package agentaccounts

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakePerplexity struct {
	fakeDeviceOnly
	probe ports.AgentAccountProbe
	reads int
}

func (*fakePerplexity) Provider() domain.AgentAccountProvider {
	return domain.AgentAccountProviderPerplexity
}

func (*fakePerplexity) HarnessScoped() bool { return true }

func (f *fakePerplexity) ReadAccount(context.Context, string) ports.AgentAccountProbe {
	f.reads++
	return f.probe
}

func newPerplexityService(t *testing.T) (*Service, *memStore, *fakePerplexity, *time.Time) {
	t.Helper()
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	provider := &fakePerplexity{}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), fakeTerminals{}, nil)
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	svc.now = func() time.Time { return now }
	return svc, store, provider, &now
}

func TestPerplexityLimitsNeverAffectALaunch(t *testing.T) {
	ctx := context.Background()
	svc, store, _, _ := newPerplexityService(t)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "session-1", domain.HarnessPerplexity, ""); err != nil {
		t.Fatalf("BindSession = %v, want a signed-out reading not to refuse the session", err)
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessPerplexity, domain.HarnessClaudeCode} {
		if env, err := svc.SessionLaunchEnv(ctx, "session-1", harness); err != nil || len(env) != 0 {
			t.Fatalf("%s: SessionLaunchEnv = %v, %v", harness, env, err)
		}
	}
	if len(store.bindings) != 0 {
		t.Fatalf("bindings = %v, want none", store.bindings)
	}
	if err := svc.SetDefault(ctx, "device-perplexity"); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("SetDefault = %v, want ErrAgentAccountProviderMismatch", err)
	}
}

func TestPerplexityReadingStates(t *testing.T) {
	ctx := context.Background()
	svc, _, provider, now := newPerplexityService(t)
	list := func(refresh bool) AccountView {
		t.Helper()
		views, err := svc.List(ctx, refresh)
		if err != nil || len(views) != 1 {
			t.Fatalf("List = %+v, %v", views, err)
		}
		return views[0]
	}
	identity := domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: "person@example.com", Plan: "pro"}
	readAt := *now
	provider.probe = ports.AgentAccountProbe{Identity: identity, Limits: &domain.AgentAccountLimits{
		FetchedAt: readAt, Windows: []domain.AgentAccountLimitWindow{{ID: "included-weekly", UsedPercent: 40}},
	}}
	if view := list(false); view.LimitsErr != "" || view.Limits == nil || view.Limits.Windows[0].UsedPercent != 40 {
		t.Fatalf("success = %+v", view)
	}

	*now = now.Add(freshFor + time.Second)
	provider.probe = ports.AgentAccountProbe{Identity: identity, LimitsErr: errors.New("exit status 7 (rate_limited)")}
	view := list(false)
	if view.LimitsProblem != domain.AgentAccountProblemRateLimited || view.Limits == nil || !view.Limits.FetchedAt.Equal(readAt) {
		t.Fatalf("rate limited = %+v, want the earlier numbers with the time they were read", view)
	}
	reads := provider.reads
	*now = now.Add(freshFor - time.Second)
	if list(false); provider.reads != reads {
		t.Fatal("a rate-limited read was repeated inside the cache window")
	}

	provider.probe = ports.AgentAccountProbe{IdentityErr: ports.ErrAgentAccountSignInExpired}
	if view = list(true); view.IdentityProblem != domain.AgentAccountProblemSignInExpired {
		t.Fatalf("expired = %+v", view)
	}

	provider.probe = ports.AgentAccountProbe{}
	if view = list(true); view.SignedIn || view.IdentityErr != "" || view.Limits != nil {
		t.Fatalf("signed out = %+v, want no numbers", view)
	}

	provider.probe = ports.AgentAccountProbe{Identity: identity, Limits: &domain.AgentAccountLimits{NoPlanLimits: true}}
	list(true)
	reads = provider.reads
	*now = now.Add(freshFor - time.Second)
	if list(false); provider.reads != reads {
		t.Fatal("a plan without limits was read again inside the cache window")
	}
}
