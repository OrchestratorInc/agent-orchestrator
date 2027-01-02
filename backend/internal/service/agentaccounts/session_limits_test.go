package agentaccounts

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type sessionLimitsProvider struct {
	*fakeClaude
	homes []string
	read  func(context.Context, string) (domain.AgentAccountLimits, error)
}

func (p *sessionLimitsProvider) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	p.homes = append(p.homes, home)
	return p.fakeClaude.Identity(ctx, home)
}

func (p *sessionLimitsProvider) Limits(ctx context.Context, home string) (domain.AgentAccountLimits, error) {
	return p.read(ctx, home)
}

func sessionLimitsFixture(t *testing.T) (*Service, *memStore, *sessionLimitsProvider) {
	t.Helper()
	store := &memStore{
		accounts: []domain.AgentAccount{
			{ID: "a", Provider: domain.AgentAccountProviderClaude, Home: "/account-a", Email: "a@example.com"},
			{ID: "b", Provider: domain.AgentAccountProviderClaude, Home: "/account-b", Email: "b@example.com"},
		},
		defaults: map[domain.AgentAccountProvider]string{domain.AgentAccountProviderClaude: "a"},
		bindings: map[domain.SessionID]string{"session": "b"},
	}
	provider := &sessionLimitsProvider{fakeClaude: &fakeClaude{
		signedInAs: map[string]string{"/account-a": "a@example.com", "/account-b": "b@example.com"},
		failing:    map[string]bool{},
	}}
	provider.read = func(context.Context, string) (domain.AgentAccountLimits, error) {
		return domain.AgentAccountLimits{FetchedAt: time.Unix(1, 0)}, nil
	}
	return New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil), store, provider
}

func TestSessionLimitsRefreshesOnlyPinnedAccount(t *testing.T) {
	svc, store, provider := sessionLimitsFixture(t)
	ctx := context.Background()
	var reads int64
	provider.read = func(context.Context, string) (domain.AgentAccountLimits, error) {
		reads++
		return domain.AgentAccountLimits{FetchedAt: time.Unix(reads, 0)}, nil
	}
	for i, refresh := range []bool{false, false, true} {
		accountID, limits, err := svc.SessionLimits(ctx, "session", domain.HarnessClaudeCode, refresh)
		want := []int64{1, 1, 2}[i]
		if err != nil || accountID != "b" || limits.FetchedAt.Unix() != want {
			t.Fatalf("limits = %q, %+v, %v", accountID, limits, err)
		}
		// A changed default must not redirect an existing binding or its reads.
		store.defaults[domain.AgentAccountProviderClaude] = "device-claude"
	}
	if !reflect.DeepEqual(provider.homes, []string{"/account-b", "/account-b"}) {
		t.Fatalf("queried homes = %v", provider.homes)
	}
}

func TestLimitsCacheExpiresAtWindowReset(t *testing.T) {
	svc, _, provider := sessionLimitsFixture(t)
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	reset := now.Add(time.Minute)
	svc.now = func() time.Time { return now }
	provider.read = func(context.Context, string) (domain.AgentAccountLimits, error) {
		return domain.AgentAccountLimits{FetchedAt: now, Windows: []domain.AgentAccountLimitWindow{{ID: "five_hour", ResetsAt: &reset}}}, nil
	}
	read := func() time.Time {
		t.Helper()
		_, limits, err := svc.SessionLimits(t.Context(), "session", domain.HarnessClaudeCode, false)
		if err != nil {
			t.Fatal(err)
		}
		return limits.FetchedAt
	}
	first := read()
	now = reset.Add(-time.Nanosecond)
	if !read().Equal(first) || svc.needsReading("b", false) {
		t.Fatal("reading expired before reset")
	}
	now = reset
	if !svc.needsReading("b", false) {
		t.Error("display cache still fresh at reset")
	}
	if !read().Equal(reset) || svc.needsReading("b", false) {
		t.Fatal("expected a single new session reading at reset")
	}
}

func TestSessionLimitsNeverUsesRetainedDisplayLimitsAfterReadFailure(t *testing.T) {
	for _, failure := range []string{"identity", "limits", "cancelled"} {
		t.Run(failure, func(t *testing.T) {
			svc, _, provider := sessionLimitsFixture(t)
			if _, _, err := svc.SessionLimits(context.Background(), "session", domain.HarnessClaudeCode, true); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			switch failure {
			case "identity":
				provider.failing["/account-b"] = true
			case "limits":
				provider.read = func(context.Context, string) (domain.AgentAccountLimits, error) {
					return domain.AgentAccountLimits{}, errors.New("temporary provider failure")
				}
			case "cancelled":
				provider.read = func(context.Context, string) (domain.AgentAccountLimits, error) {
					cancel()
					return domain.AgentAccountLimits{FetchedAt: time.Unix(2, 0)}, nil
				}
			}
			_, limits, err := svc.SessionLimits(ctx, "session", domain.HarnessClaudeCode, true)
			if err == nil || !limits.FetchedAt.IsZero() {
				t.Fatalf("failed fresh read returned stale limits: %+v, %v", limits, err)
			}
			if failure == "cancelled" && !errors.Is(err, context.Canceled) {
				t.Fatalf("cancelled read = %v", err)
			}
		})
	}
}

func TestSessionLimitsRefusesChangedBindingWithoutDefaultFallback(t *testing.T) {
	for _, change := range []string{"unbound", "removed", "removing", "provider", "during read", "removed during read", "identity"} {
		t.Run(change, func(t *testing.T) {
			svc, store, provider := sessionLimitsFixture(t)
			switch change {
			case "unbound":
				delete(store.bindings, "session")
			case "removed":
				store.accounts = store.accounts[:1]
			case "removing":
				svc.removing["b"] = true
			case "provider":
				store.accounts[1].Provider = domain.AgentAccountProviderCodex
			case "during read":
				provider.onIdentity = func(string) { store.bindings["session"] = "a" }
			case "removed during read":
				provider.onIdentity = func(string) { store.accounts = store.accounts[:1] }
			case "identity":
				provider.signedInAs["/account-b"] = "another@example.com"
			}
			_, limits, err := svc.SessionLimits(context.Background(), "session", domain.HarnessClaudeCode, true)
			if !errors.Is(err, ports.ErrAgentAccountChanged) || !limits.FetchedAt.IsZero() {
				t.Fatalf("changed account limits = %+v, %v", limits, err)
			}
			if len(provider.homes) > 1 || (len(provider.homes) == 1 && provider.homes[0] != "/account-b") {
				t.Fatalf("read another account: %v", provider.homes)
			}
		})
	}
}

func TestAgySessionLimitsKeepTheOriginDuringSwitches(t *testing.T) {
	for _, next := range []string{"b", "a", ""} {
		t.Run("end="+next, func(t *testing.T) {
			store := &memStore{
				accounts: []domain.AgentAccount{
					{ID: "a", Provider: domain.AgentAccountProviderAgy, Home: "a", Email: "a@example.com"},
					{ID: "b", Provider: domain.AgentAccountProviderAgy, Home: "b", Email: "b@example.com"},
				},
				bindings: map[domain.SessionID]string{"session": "a"},
				defaults: map[domain.AgentAccountProvider]string{domain.AgentAccountProviderAgy: "b"},
			}
			started, release := make(chan struct{}), make(chan struct{})
			provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
			provider.probe = func(ctx context.Context, home string) ports.AgentAccountProbe {
				result := refreshProbe(20)
				result.Identity.Email = home + "@example.com"
				if home == "a" {
					close(started)
					select {
					case <-release:
					case <-ctx.Done():
					}
					result.Limits.Windows[0].UsedPercent = 80
				}
				return result
			}
			svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
			log := &fakeLimitLog{}
			svc.SetLimitLog(log)
			type answer struct {
				id     string
				limits domain.AgentAccountLimits
				err    error
			}
			done := make(chan answer, 1)
			go func() {
				id, limits, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true)
				done <- answer{id, limits, err}
			}()
			waitRefreshSignal(t, started)
			store.bindings["session"] = "b"
			id, b, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true)
			if err != nil || id != "b" || len(b.Windows) != 1 || b.Windows[0].UsedPercent != 20 {
				t.Fatalf("b: %q %+v %v", id, b, err)
			}
			if next == "" {
				delete(store.bindings, "session")
			} else {
				store.bindings["session"] = next
			}
			close(release)
			got := <-done
			if next == "a" {
				if got.err != nil || got.id != "a" || len(got.limits.Windows) != 1 || got.limits.Windows[0].UsedPercent != 80 {
					t.Fatalf("late A: %+v", got)
				}
			} else if !errors.Is(got.err, ports.ErrAgentAccountChanged) || len(got.limits.Windows) != 0 {
				t.Fatalf("superseded A: %+v", got)
			}
			if rows := log.all(); len(rows) != 2 || rows[0].AccountID != "b" || rows[0].UsedPercent != 20 || rows[1].AccountID != "a" || rows[1].UsedPercent != 80 {
				t.Fatalf("usage history: %+v", rows)
			}
		})
	}
}

func TestSessionLimitsUnverifiedRequiresUnchangedBinding(t *testing.T) {
	for _, change := range []string{"none", "rebound", "unbound", "home", "login", "folder"} {
		t.Run(change, func(t *testing.T) {
			store := &memStore{
				accounts: []domain.AgentAccount{
					{ID: "a", Provider: domain.AgentAccountProviderAgy, Home: "a", Email: "a@example.com"},
					{ID: "b", Provider: domain.AgentAccountProviderAgy, Home: "b", Email: "b@example.com"},
				},
				bindings: map[domain.SessionID]string{"session": "a"},
			}
			provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
			provider.probe = func(context.Context, string) ports.AgentAccountProbe {
				result := refreshProbe(99)
				reset := time.Unix(2_000_000_000, 0)
				result.Limits.AutoResumeResetsAt = &reset
				result.Identity.Email = "A@example.com"
				result.LimitsErr = ports.ErrAgentAccountLimitsUnverified
				switch change {
				case "rebound":
					store.bindings["session"] = "b"
				case "unbound":
					delete(store.bindings, "session")
				case "home":
					store.accounts[0].Home = "other"
				case "login":
					store.accounts[0].Email = "other@example.com"
				case "folder":
					result.Identity.Email = "other@example.com"
				}
				return result
			}
			svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
			log := &fakeLimitLog{}
			svc.SetLimitLog(log)
			id, limits, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true)
			if id != "a" || !errors.Is(err, ports.ErrAgentAccountChanged) || errors.Is(err, ports.ErrAgentAccountLimitsUnverified) != (change == "none") {
				t.Fatalf("conflict for %q: %v", id, err)
			}
			if !reflect.DeepEqual(limits, domain.AgentAccountLimits{}) || svc.cachedReading("a").limits != nil || len(log.all()) != 0 {
				t.Fatal("unverified limits escaped the probe")
			}
		})
	}
}

func TestSessionLimitsPreserveUsageLoginConflict(t *testing.T) {
	for _, signedIn := range []bool{true, false} {
		want := ports.ErrAgentAccountChanged
		if signedIn {
			want = ports.ErrAgentAccountLimitsUnverified
		}
		provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
		provider.probe = func(context.Context, string) ports.AgentAccountProbe {
			result := refreshProbe(0)
			result.Identity = domain.AgentAccountIdentityCheck{SignedIn: signedIn}
			if signedIn {
				result.Identity.Email = "a@example.com"
			}
			result.Limits, result.LimitsErr = nil, want
			return result
		}
		store := &memStore{
			accounts: []domain.AgentAccount{{ID: "a", Provider: domain.AgentAccountProviderAgy, Home: "a", Email: "a@example.com"}},
			bindings: map[domain.SessionID]string{"session": "a"},
		}
		svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
		_, limits, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true)
		if !errors.Is(err, want) || len(limits.Windows) != 0 {
			t.Fatalf("login conflict: %+v, %v", limits, err)
		}
		if _, _, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, false); !errors.Is(err, want) {
			t.Fatalf("cached conflict: %v", err)
		}
		provider.probe = func(context.Context, string) ports.AgentAccountProbe {
			return ports.AgentAccountProbe{IdentityErr: context.DeadlineExceeded}
		}
		if _, _, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true); !errors.Is(err, want) {
			t.Fatalf("failed probe cleared login conflict: %v", err)
		}
		partial := func(context.Context, string) ports.AgentAccountProbe {
			return ports.AgentAccountProbe{
				Identity:  domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: "a@example.com"},
				LimitsErr: context.DeadlineExceeded,
			}
		}
		provider.probe = partial
		if _, _, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true); !errors.Is(err, want) {
			t.Fatalf("failed CLI check cleared login conflict: %v", err)
		}
		provider.probe = func(context.Context, string) ports.AgentAccountProbe {
			result := refreshProbe(7)
			result.Identity.Email = "a@example.com"
			return result
		}
		if _, limits, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true); err != nil || len(limits.Windows) != 1 || limits.Windows[0].UsedPercent != 7 {
			t.Fatalf("verified login did not recover: %+v, %v", limits, err)
		}
		if signedIn {
			provider.probe = func(ctx context.Context, home string) ports.AgentAccountProbe {
				provider.probe = partial
				svc.read(ctx, store.accounts[0])
				conflict := partial(ctx, home)
				conflict.LimitsErr = want
				return conflict
			}
			if _, _, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, true); !errors.Is(err, want) {
				t.Fatalf("newer partial check masked the conflict: %v", err)
			}
			if cached := svc.cachedReading("a"); !errors.Is(cached.limitsConflict, want) || cached.limits != nil {
				t.Fatalf("cache retained conflicting limits: %+v", cached)
			}
		}
	}
}

func TestSessionLimitsOrderLoginConflictsAcrossFailedChecks(t *testing.T) {
	for _, wantConflict := range []bool{false, true} {
		for _, order := range [][3]int{{0, 1, 2}, {0, 2, 1}, {1, 0, 2}, {1, 2, 0}, {2, 0, 1}, {2, 1, 0}} {
			svc, store, provider := sessionLimitsFixture(t)
			results := [3]error{ports.ErrAgentAccountChanged, nil, context.DeadlineExceeded}
			if wantConflict {
				results[0], results[1] = results[1], results[0]
			}
			started := make(chan struct{})
			done := make(chan struct{})
			var probes [3]chan error
			for i := range probes {
				probes[i] = make(chan error)
				provider.read = func(context.Context, string) (domain.AgentAccountLimits, error) {
					started <- struct{}{}
					return domain.AgentAccountLimits{FetchedAt: time.Unix(2, 0)}, <-probes[i]
				}
				go func() {
					svc.read(t.Context(), store.accounts[1])
					done <- struct{}{}
				}()
				waitRefreshSignal(t, started)
			}
			for _, i := range order {
				probes[i] <- results[i]
				waitRefreshSignal(t, done)
			}
			provider.read = func(context.Context, string) (domain.AgentAccountLimits, error) {
				return domain.AgentAccountLimits{}, context.DeadlineExceeded
			}
			for _, refresh := range []bool{false, true} {
				_, limits, err := svc.SessionLimits(t.Context(), "session", domain.HarnessClaudeCode, refresh)
				if err == nil || errors.Is(err, ports.ErrAgentAccountChanged) != wantConflict || !limits.FetchedAt.IsZero() {
					t.Fatalf("order=%v conflict=%v refresh=%v: %v, %v", order, wantConflict, refresh, limits, err)
				}
			}
		}
	}
}

func TestSessionLimitsLateSuccessAfterIdentityError(t *testing.T) {
	for _, switched := range []bool{false, true} {
		store := &memStore{
			accounts: []domain.AgentAccount{{ID: "a", Provider: domain.AgentAccountProviderAgy, Home: "a", Email: "test@example.com"}},
			bindings: map[domain.SessionID]string{"session": "a"},
		}
		provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
		svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
		account := store.accounts[0]
		partial := refreshProbe(0)
		partial.Limits, partial.LimitsErr = nil, ports.ErrAgentAccountLimitsUnverified
		provider.probe = func(context.Context, string) ports.AgentAccountProbe { return partial }
		svc.read(t.Context(), account)
		provider.probe = func(ctx context.Context, _ string) ports.AgentAccountProbe {
			provider.probe = func(context.Context, string) ports.AgentAccountProbe { return partial }
			if switched {
				partial.Identity.Email = "other@example.com"
				svc.read(ctx, account)
				partial.Identity.Email = account.Email
			}
			partial.LimitsErr = context.DeadlineExceeded
			svc.read(ctx, account)
			provider.probe = func(context.Context, string) ports.AgentAccountProbe {
				return ports.AgentAccountProbe{IdentityErr: context.DeadlineExceeded}
			}
			svc.read(ctx, account)
			return refreshProbe(24)
		}
		svc.read(t.Context(), account)
		for _, refresh := range []bool{false, true} {
			provider.probe = func(context.Context, string) ports.AgentAccountProbe { return partial }
			_, limits, err := svc.SessionLimits(t.Context(), "session", domain.HarnessAgy, refresh)
			if err == nil || errors.Is(err, ports.ErrAgentAccountChanged) != switched || len(limits.Windows) > 0 || svc.cachedReading("a").limits != nil {
				t.Fatalf("conflict after switch=%v refresh=%v: %v", switched, refresh, err)
			}
		}
	}
}
