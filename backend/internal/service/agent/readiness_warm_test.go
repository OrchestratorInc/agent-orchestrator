package agent

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type blockingSessionLookup struct {
	release chan struct{}
	records []domain.SessionRecord
}

func (b blockingSessionLookup) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	select {
	case <-b.release:
		return b.records, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// warmFixture is a Service whose harnesses record their sign-in checks. Every
// harness but "used" blocks in its check until the test ends, so a check that
// finished ran before the warm-up signaled.
func warmFixture(t *testing.T, sessions SessionUsageLookup) (*Service, func(string) bool) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	var mu sync.Mutex
	checked := map[string]bool{}
	harness := func(id string) agentregistry.HarnessAgent {
		return readinessHarness(id, id, &readinessTestAgent{
			resolve: func(context.Context) (string, error) { return "/bin/" + id, nil },
			auth: func(ctx context.Context) (ports.AgentAuthStatus, error) {
				if id != "used" {
					<-ctx.Done()
				}
				mu.Lock()
				checked[id] = true
				mu.Unlock()
				return ports.AgentAuthStatusAuthorized, nil
			},
		})
	}
	svc := &Service{
		readiness: newReadinessCoordinator(readinessCoordinatorConfig{
			Agents:  []agentregistry.HarnessAgent{harness("used"), harness("unused")},
			Context: ctx,
		}),
		sessions:      sessions,
		readinessWarm: make(chan struct{}),
	}
	t.Cleanup(cancel)
	return svc, func(id string) bool {
		mu.Lock()
		defer mu.Unlock()
		return checked[id]
	}
}

func waitWarm(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("readiness warm-up was not signaled")
	}
}

// With sessions on record, launch checks sign-in for their harnesses only
// (once each, ignoring a record without one) before signaling.
func TestWarmReadinessChecksUsedHarnessesFirst(t *testing.T) {
	t.Parallel()
	svc, checked := warmFixture(t, fakeSessionUsageLookup{records: []domain.SessionRecord{
		{Harness: "used"}, {Harness: "used"}, {Harness: ""},
	}})
	waitWarm(t, svc.WarmReadiness())
	if !checked("used") || checked("unused") {
		t.Fatalf("checked before the signal: used=%v unused=%v, want only used", checked("used"), checked("unused"))
	}
	select {
	case <-svc.readinessWarm:
	default:
		t.Fatal("readinessWarm stayed open after the warm-up")
	}
}

// When the sessions cannot be read, launch checks every harness, as before.
func TestWarmReadinessChecksEveryHarnessWithoutSessions(t *testing.T) {
	t.Parallel()
	svc, _ := warmFixture(t, fakeSessionUsageLookup{err: errors.New("database unavailable")})
	done := svc.WarmReadiness()
	select {
	case <-done:
		t.Fatal("the warm-up signaled before the blocked harness's sign-in check")
	case <-time.After(100 * time.Millisecond):
	}
}

// The daemon calls WarmReadiness while starting, so listing the sessions must
// not hold the caller.
func TestWarmReadinessReturnsBeforeListingSessions(t *testing.T) {
	t.Parallel()
	lookup := blockingSessionLookup{release: make(chan struct{}), records: []domain.SessionRecord{{Harness: "used"}}}
	svc, checked := warmFixture(t, lookup)
	returned := make(chan (<-chan struct{}), 1)
	go func() { returned <- svc.WarmReadiness() }()
	var done <-chan struct{}
	select {
	case done = <-returned:
	case <-time.After(time.Second):
		t.Fatal("WarmReadiness waited for the session list")
	}
	select {
	case <-done:
		t.Fatal("the warm-up signaled before the sessions were listed")
	default:
	}
	close(lookup.release)
	waitWarm(t, done)
	if !checked("used") {
		t.Fatal("the used harness was not checked")
	}
}

// An invalidation (a login, an install, a forced re-check) starts a fresh
// retry budget: a failure after it gets its background retries even though
// earlier failures spent them.
func TestReadinessInvalidationRestoresBackgroundRetries(t *testing.T) {
	t.Parallel()
	daemonCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "", errors.New("probe failed") },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:      []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Context:     daemonCtx,
		RetryDelays: []time.Duration{time.Millisecond, time.Millisecond},
	})
	waitChecks := func(want int32) {
		t.Helper()
		for deadline := time.Now().Add(2 * time.Second); agent.resolveCalls.Load() < want; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("installation checks = %d, want %d", agent.resolveCalls.Load(), want)
			}
		}
		time.Sleep(50 * time.Millisecond)
		if got := agent.resolveCalls.Load(); got != want {
			t.Fatalf("installation checks = %d, want %d", got, want)
		}
	}
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	waitChecks(3) // the check and its two retries; the budget is spent
	coordinator.Invalidate("codex", readinessInvalidateInstallation)
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	waitChecks(6) // the re-check and two retries again
}
