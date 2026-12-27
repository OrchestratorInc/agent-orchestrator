package agent

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestRecheckAgentLogsFailure(t *testing.T) {
	var logs lockedBuffer
	svc := NewWithDeps(Deps{Logger: slog.New(slog.NewTextHandler(&logs, nil))})
	svc.RecheckAgent("not-a-real-agent")
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && !strings.Contains(logs.String(), "readiness recheck failed") {
		time.Sleep(time.Millisecond)
	}
	if !strings.Contains(logs.String(), "readiness recheck failed") {
		t.Fatalf("log = %q, want readiness failure", logs.String())
	}
}

type lockedBuffer struct {
	mu sync.Mutex
	bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.String()
}

type readinessTestAgent struct {
	resolveCalls atomic.Int32
	authCalls    atomic.Int32
	resolve      func(context.Context) (string, error)
	auth         func(context.Context) (ports.AgentAuthStatus, error)
}

type readinessWaitContext struct {
	context.Context
	waiting chan struct{}
	once    sync.Once
}

func (c *readinessWaitContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

type blockingPresenceAgent struct {
	readinessTestAgent
	normalResolveCalls   atomic.Int32
	presenceCalls        atomic.Int32
	presenceStarted      chan struct{}
	presenceCompleted    atomic.Bool
	normalBeforePresence atomic.Bool
	releasePresence      chan struct{}
	startOnce            sync.Once
}

func (a *blockingPresenceAgent) ResolveBinary(context.Context) (string, error) {
	if !a.presenceCompleted.Load() {
		a.normalBeforePresence.Store(true)
	}
	a.normalResolveCalls.Add(1)
	return "", errors.New("normal Goose resolution failed")
}

func (a *blockingPresenceAgent) ResolveBinaryPresence(ctx context.Context) (string, error) {
	a.presenceCalls.Add(1)
	a.startOnce.Do(func() { close(a.presenceStarted) })
	select {
	case <-a.releasePresence:
		a.presenceCompleted.Store(true)
		return "", ports.ErrAgentBinaryIdentityUnknown
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (a *readinessTestAgent) ResolveBinary(ctx context.Context) (string, error) {
	a.resolveCalls.Add(1)
	return a.resolve(ctx)
}

func (a *readinessTestAgent) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	a.authCalls.Add(1)
	return a.auth(ctx)
}

func (a *readinessTestAgent) GetConfigSpec(context.Context) (ports.ConfigSpec, error) {
	return ports.ConfigSpec{}, nil
}
func (a *readinessTestAgent) GetLaunchCommand(context.Context, ports.LaunchConfig) ([]string, error) {
	return nil, nil
}
func (a *readinessTestAgent) GetPromptDeliveryStrategy(context.Context, ports.LaunchConfig) (ports.PromptDeliveryStrategy, error) {
	return ports.PromptDeliveryInCommand, nil
}
func (a *readinessTestAgent) GetAgentHooks(context.Context, ports.WorkspaceHookConfig) error {
	return nil
}
func (a *readinessTestAgent) GetRestoreCommand(context.Context, ports.RestoreConfig) ([]string, bool, error) {
	return nil, false, nil
}
func (a *readinessTestAgent) SessionInfo(context.Context, ports.SessionRef) (ports.SessionInfo, bool, error) {
	return ports.SessionInfo{}, false, nil
}

func readinessHarness(id, label string, a ports.Agent) agentregistry.HarnessAgent {
	return agentregistry.HarnessAgent{
		Harness: domain.AgentHarness(id),
		Manifest: adapters.Manifest{
			ID:   id,
			Name: label,
		},
		Agent: a,
	}
}

func TestReadinessCoordinatorStartsWithDeterministicUnknownSnapshots(t *testing.T) {
	t.Parallel()
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{
			readinessHarness("zeta", "Zeta", &readinessTestAgent{}),
			readinessHarness("alpha", "Alpha", &readinessTestAgent{}),
		},
	})

	got := coordinator.Snapshot()
	if len(got) != 2 || got[0].ID != "alpha" || got[1].ID != "zeta" {
		t.Fatalf("Snapshot() order = %#v, want alpha then zeta", got)
	}
	for _, item := range got {
		if item.Installation.State != domain.AgentInstallationUnknown || item.Authentication.State != domain.AgentAuthenticationUnknown {
			t.Fatalf("initial snapshot = %#v, want unknown observations", item)
		}
		if item.Installation.ReasonCode != domain.AgentReadinessReasonNotChecked || item.Authentication.ReasonCode != domain.AgentReadinessReasonNotChecked {
			t.Fatalf("initial reason codes = (%q, %q), want not_checked", item.Installation.ReasonCode, item.Authentication.ReasonCode)
		}
	}
}

func TestReadinessCoordinatorEnsureNormalizesInstalledAndAuthorized(t *testing.T) {
	t.Parallel()
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/codex", nil },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Factory: func() []agentregistry.HarnessAgent {
			return []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)}
		},
	})

	got, err := coordinator.Ensure(context.Background(), []string{"codex", "codex"}, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("Ensure() returned %d snapshots, want 1", len(got))
	}
	item := got[0]
	if item.Installation.State != domain.AgentInstallationInstalled || item.Installation.ReasonCode != domain.AgentReadinessReasonInstalled {
		t.Fatalf("installation = %#v", item.Installation)
	}
	if item.Authentication.State != domain.AgentAuthenticationAuthorized || item.Authentication.ReasonCode != domain.AgentReadinessReasonAuthorized {
		t.Fatalf("authentication = %#v", item.Authentication)
	}
	if item.EffectiveReadiness != domain.AgentReadinessReady {
		t.Fatalf("effective readiness = %q, want ready", item.EffectiveReadiness)
	}
	if agent.resolveCalls.Load() != 1 || agent.authCalls.Load() != 1 {
		t.Fatalf("probe calls = resolve %d auth %d, want one each", agent.resolveCalls.Load(), agent.authCalls.Load())
	}
}

func TestReadinessCoordinatorKeepsUnsupportedInstallationChecksDistinct(t *testing.T) {
	t.Parallel()
	// Expose the core agent contract without its optional binary resolver.
	agent := struct{ ports.Agent }{&readinessTestAgent{}}
	item := readinessHarness("custom", "Custom", agent)
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:  []agentregistry.HarnessAgent{item},
		Factory: func() []agentregistry.HarnessAgent { return []agentregistry.HarnessAgent{item} },
	})
	got, err := coordinator.Ensure(context.Background(), []string{"custom"}, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	installation := got[0].Installation
	if installation.State != domain.AgentInstallationUnknown || installation.Freshness != domain.AgentReadinessFresh || installation.ReasonCode != domain.AgentReadinessReasonInstallCheckUnsupported || installation.Reason != "Installation checks are not supported for this harness." {
		t.Fatalf("installation = %#v", installation)
	}
}

func TestReadinessCoordinatorNormalizesConfiguredAuthentication(t *testing.T) {
	t.Parallel()
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/fx", nil },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusConfigured, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("fx", "fx", agent)},
		Factory: func() []agentregistry.HarnessAgent {
			return []agentregistry.HarnessAgent{readinessHarness("fx", "fx", agent)}
		},
	})

	got, err := coordinator.Ensure(context.Background(), []string{"fx"}, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	auth := got[0].Authentication
	if auth.State != domain.AgentAuthenticationConfigured || auth.Freshness != domain.AgentReadinessFresh || auth.ReasonCode != domain.AgentReadinessReasonAuthConfigured {
		t.Fatalf("authentication = %#v, want fresh configured observation", auth)
	}
	if auth.CheckedAt == nil || auth.AttemptedAt == nil {
		t.Fatalf("authentication timestamps = (%v, %v), want both populated", auth.CheckedAt, auth.AttemptedAt)
	}
	if got[0].EffectiveReadiness != domain.AgentReadinessUnknown {
		t.Fatalf("effective readiness = %q, want unknown", got[0].EffectiveReadiness)
	}
}

type accountReadinessAgent struct {
	readinessTestAgent
	status  ports.AgentAuthStatus
	account domain.AgentAccountIdentity
}

func (a *accountReadinessAgent) AuthStatusWithDiagnostics(context.Context) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	return a.status, a.account, nil, nil
}

func TestReadinessCoordinatorReportsSignedInAccount(t *testing.T) {
	t.Parallel()
	account := domain.AgentAccountIdentity{Email: " dev@example.com ", Organization: "Acme", Plan: "pro", Method: domain.AgentAccountMethodAccount}
	for _, tt := range []struct {
		status ports.AgentAuthStatus
		want   *domain.AgentAccountIdentity
	}{
		{ports.AgentAuthStatusAuthorized, &domain.AgentAccountIdentity{Email: "dev@example.com", Organization: "Acme", Plan: "pro", Method: domain.AgentAccountMethodAccount}},
		{ports.AgentAuthStatusConfigured, &domain.AgentAccountIdentity{Email: "dev@example.com", Organization: "Acme", Plan: "pro", Method: domain.AgentAccountMethodAccount}},
		{ports.AgentAuthStatusUnauthorized, nil},
	} {
		t.Run(string(tt.status), func(t *testing.T) {
			agent := &accountReadinessAgent{
				readinessTestAgent: readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/claude", nil }},
				status:             tt.status, account: account,
			}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Agents: []agentregistry.HarnessAgent{readinessHarness("claude-code", "Claude Code", agent)},
				Factory: func() []agentregistry.HarnessAgent {
					return []agentregistry.HarnessAgent{readinessHarness("claude-code", "Claude Code", agent)}
				},
			})
			got, err := coordinator.Ensure(context.Background(), []string{"claude-code"}, domain.AgentReadinessPurposeLaunch)
			if err != nil {
				t.Fatal(err)
			}
			if account := got[0].Authentication.Account; (account == nil) != (tt.want == nil) || account != nil && *account != *tt.want {
				t.Fatalf("account = %+v, want %+v", account, tt.want)
			}
		})
	}
}

type evidenceReadinessAgent struct {
	readinessTestAgent
}

func (a *evidenceReadinessAgent) AuthStatus(ctx context.Context) (ports.AgentAuthStatus, error) {
	ports.RecordAuthEvidence(ctx, domain.EnvironmentSource("GROK_API_KEY").WithMethod(domain.AgentAccountMethodAPIKey))
	return ports.AgentAuthStatusConfigured, nil
}

func TestReadinessCoordinatorShowsRecordedAuthEvidence(t *testing.T) {
	t.Parallel()
	agent := &evidenceReadinessAgent{readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/grok", nil }}}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("grok", "Grok", agent)},
		Factory: func() []agentregistry.HarnessAgent {
			return []agentregistry.HarnessAgent{readinessHarness("grok", "Grok", agent)}
		},
	})
	got, err := coordinator.Ensure(context.Background(), []string{"grok"}, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	want := domain.AgentAccountIdentity{Method: domain.AgentAccountMethodAPIKey, SourceKind: domain.AgentCredentialSourceEnvironment, Source: "GROK_API_KEY"}
	if account := got[0].Authentication.Account; account == nil || *account != want {
		t.Fatalf("account = %+v, want %+v", account, want)
	}
}

func TestReadinessCoordinatorSingleFlightAndCallerCancellation(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	agent := &readinessTestAgent{
		resolve: func(ctx context.Context) (string, error) {
			once.Do(func() { close(started) })
			select {
			case <-release:
				return "/bin/codex", nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Factory: func() []agentregistry.HarnessAgent {
			return []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)}
		},
	})

	firstDone := make(chan error, 1)
	go func() {
		_, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
		firstDone <- err
	}()
	<-started
	checking := coordinator.Snapshot()[0]
	if checking.Installation.Freshness != domain.AgentReadinessChecking || checking.Installation.ReasonCode != domain.AgentReadinessReasonChecking {
		t.Fatalf("checking snapshot = %#v", checking.Installation)
	}

	waiterCtx, cancel := context.WithCancel(context.Background())
	waiterDone := make(chan error, 1)
	go func() {
		_, err := coordinator.Ensure(waiterCtx, []string{"codex"}, domain.AgentReadinessPurposeLaunch)
		waiterDone <- err
	}()
	cancel()
	if err := <-waiterDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled waiter error = %v, want context.Canceled", err)
	}
	close(release)
	if err := <-firstDone; err != nil {
		t.Fatalf("shared check failed after waiter canceled: %v", err)
	}
	if got := agent.resolveCalls.Load(); got != 1 {
		t.Fatalf("ResolveBinary calls = %d, want 1", got)
	}
}

func TestReadinessCoordinatorUsesPurposeSpecificFreshnessWindows(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 8, 28, 12, 0, 0, 0, time.UTC)
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/codex", nil },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:     []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Now:        func() time.Time { return now },
		DisplayTTL: 5 * time.Minute,
		LaunchTTL:  30 * time.Second,
	})
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	now = now.Add(31 * time.Second)
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeLaunch); err != nil {
		t.Fatal(err)
	}
	if got := agent.resolveCalls.Load(); got != 2 {
		t.Fatalf("launch checks after 31s = %d, want 2 total", got)
	}
	now = now.Add(31 * time.Second)
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	if got := agent.resolveCalls.Load(); got != 2 {
		t.Fatalf("display checks inside 5m = %d, want cached result", got)
	}
	now = now.Add(5 * time.Minute)
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	if got := agent.resolveCalls.Load(); got != 3 {
		t.Fatalf("display checks after 5m = %d, want recheck", got)
	}
}

func TestReadinessCoordinatorFailurePreservesKnownStateAndLaunchBypassesRetry(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 8, 28, 12, 0, 0, 0, time.UTC)
	var fail atomic.Bool
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			if fail.Load() {
				return "", errors.New("secret token must not leak")
			}
			return "/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Factory: func() []agentregistry.HarnessAgent {
			return []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)}
		},
		Now:         func() time.Time { return now },
		DisplayTTL:  5 * time.Minute,
		LaunchTTL:   30 * time.Second,
		RetryDelays: []time.Duration{15 * time.Second, time.Minute, 5 * time.Minute},
	})
	initial, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	initialCheckedAt := initial[0].Installation.CheckedAt

	fail.Store(true)
	now = now.Add(31 * time.Second)
	failed, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	if failed[0].Installation.State != domain.AgentInstallationInstalled || failed[0].Installation.Freshness != domain.AgentReadinessStale {
		t.Fatalf("failed recheck installation = %#v, want stale installed", failed[0].Installation)
	}
	if failed[0].Installation.ReasonCode != domain.AgentReadinessReasonInstallCheckFailed {
		t.Fatalf("failure reason code = %q", failed[0].Installation.ReasonCode)
	}
	if failed[0].Installation.CheckedAt == nil || initialCheckedAt == nil || !failed[0].Installation.CheckedAt.Equal(*initialCheckedAt) {
		t.Fatalf("failure checkedAt = %v, want last successful %v", failed[0].Installation.CheckedAt, initialCheckedAt)
	}
	if failed[0].Installation.AttemptedAt == nil || !failed[0].Installation.AttemptedAt.Equal(now) {
		t.Fatalf("failure attemptedAt = %v, want latest attempt %v", failed[0].Installation.AttemptedAt, now)
	}
	if got := failed[0].Installation.Reason; got == "" || got == "secret token must not leak" {
		t.Fatalf("failure reason is not safe: %q", got)
	}

	before := agent.resolveCalls.Load()
	if _, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	if agent.resolveCalls.Load() != before {
		t.Fatal("display ensure ignored retry delay")
	}
	if _, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch); err != nil {
		t.Fatal(err)
	}
	if agent.resolveCalls.Load() != before+1 {
		t.Fatal("launch ensure did not bypass retry delay")
	}
}

func TestReadinessCoordinatorUsesFreshAdapterInstances(t *testing.T) {
	t.Parallel()
	var generations atomic.Int32
	factory := func() []agentregistry.HarnessAgent {
		generations.Add(1)
		a := &readinessTestAgent{
			resolve: func(context.Context) (string, error) { return "/bin/codex", nil },
			auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
		}
		return []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", a)}
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:  factory(),
		Factory: factory,
	})
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeLaunch); err != nil {
		t.Fatal(err)
	}
	coordinator.Invalidate("codex", readinessInvalidateInstallation)
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeLaunch); err != nil {
		t.Fatal(err)
	}
	if generations.Load() != 3 {
		t.Fatalf("factory calls = %d, want metadata plus one fresh instance per check", generations.Load())
	}
}

func TestReadinessCoordinatorBoundsBatchConcurrency(t *testing.T) {
	t.Parallel()
	const workerLimit = 2
	var active atomic.Int32
	var maximum atomic.Int32
	started := make(chan struct{}, 6)
	release := make(chan struct{})
	agents := make([]agentregistry.HarnessAgent, 0, 6)
	for _, id := range []string{"a", "b", "c", "d", "e", "f"} {
		testAgent := &readinessTestAgent{
			resolve: func(context.Context) (string, error) {
				current := active.Add(1)
				defer active.Add(-1)
				for {
					previous := maximum.Load()
					if current <= previous || maximum.CompareAndSwap(previous, current) {
						break
					}
				}
				started <- struct{}{}
				<-release
				return "/bin/agent", nil
			},
			auth: func(context.Context) (ports.AgentAuthStatus, error) {
				return ports.AgentAuthStatusAuthorized, nil
			},
		}
		agents = append(agents, readinessHarness(id, id, testAgent))
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{Agents: agents, Workers: workerLimit})
	done := make(chan error, 1)
	go func() {
		_, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
		done <- err
	}()
	<-started
	<-started
	select {
	case <-started:
		t.Fatal("more checks started than the configured worker limit")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := maximum.Load(); got != workerLimit {
		t.Fatalf("maximum concurrent checks = %d, want %d", got, workerLimit)
	}
}

func TestReadinessCoordinatorClassifiesTimeouts(t *testing.T) {
	t.Parallel()
	agent := &readinessTestAgent{
		resolve: func(ctx context.Context) (string, error) {
			<-ctx.Done()
			return "", ctx.Err()
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusUnknown, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:         []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		InstallTimeout: 10 * time.Millisecond,
	})

	items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		t.Fatal(err)
	}
	if got := items[0].Installation.ReasonCode; got != domain.AgentReadinessReasonInstallCheckTimeout {
		t.Fatalf("installation reason code = %q, want install_check_timeout", got)
	}
	if items[0].Installation.AttemptedAt == nil || items[0].Installation.CheckedAt != nil {
		t.Fatalf("timeout timestamps = %#v", items[0].Installation)
	}
	if got := agent.authCalls.Load(); got != 0 {
		t.Fatalf("authentication checks = %d, want none after installation timeout", got)
	}
}

func TestReadinessCoordinatorAllowsSlowVersionProbeBudget(t *testing.T) {
	for _, id := range []string{"opencode", "opencode-v2", "gemini"} {
		t.Run(id, func(t *testing.T) {
			agent := &readinessTestAgent{resolve: func(ctx context.Context) (string, error) {
				deadline, ok := ctx.Deadline()
				if !ok || time.Until(deadline) < 9*time.Second {
					return "", context.DeadlineExceeded
				}
				return "opencode", nil
			}, auth: func(context.Context) (ports.AgentAuthStatus, error) {
				return ports.AgentAuthStatusUnknown, nil
			}}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Agents: []agentregistry.HarnessAgent{readinessHarness(id, id, agent)},
			})
			items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
			if err != nil {
				t.Fatal(err)
			}
			if got := items[0].Installation.State; got != domain.AgentInstallationInstalled {
				t.Fatalf("installation = %#v, want installed", items[0].Installation)
			}
		})
	}
}

type unsupportedVersionAgent struct{ readinessTestAgent }

func (a *unsupportedVersionAgent) ResolveBinaryPresence(context.Context) (string, error) {
	return "/usr/local/bin/gemini", nil
}

func TestReadinessCoordinatorReportsUnsupportedVersionWithoutRetrying(t *testing.T) {
	t.Parallel()
	unsupported := &ports.AgentVersionUnsupportedError{Harness: domain.HarnessGemini, Installed: "0.59.0", Minimum: "0.60.0"}
	for _, warm := range []bool{false, true} {
		t.Run(fmt.Sprintf("warm=%v", warm), func(t *testing.T) {
			t.Parallel()
			testAgent := &unsupportedVersionAgent{readinessTestAgent{
				resolve: func(context.Context) (string, error) { return "", unsupported },
				auth: func(context.Context) (ports.AgentAuthStatus, error) {
					return ports.AgentAuthStatusUnknown, unsupported
				},
			}}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Agents: []agentregistry.HarnessAgent{readinessHarness("gemini", "Gemini CLI", testAgent)},
			})
			if warm {
				<-coordinator.Warm()
			}
			items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
			if err != nil {
				t.Fatal(err)
			}
			install := items[0].Installation
			if install.State != domain.AgentInstallationNotInstalled || install.Freshness != domain.AgentReadinessFresh ||
				install.Reason != "Gemini CLI 0.59.0 is too old. Orchestrator needs version 0.60.0 or newer." {
				t.Fatalf("installation = %#v, want a fresh result naming the version", install)
			}
			if items[0].Authentication.ReasonCode != domain.AgentReadinessReasonAuthSkippedNotInstalled {
				t.Fatalf("authentication = %#v, want skipped", items[0].Authentication)
			}
			coordinator.mu.Lock()
			retry := coordinator.entries["gemini"].nextRetryAt
			coordinator.mu.Unlock()
			if !retry.IsZero() {
				t.Fatalf("retry scheduled at %v, want none", retry)
			}
		})
	}
}

func TestReadinessCoordinatorVerifiesAnAssumedInstallOnce(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	testAgent := &unsupportedVersionAgent{readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/usr/local/bin/gemini", nil },
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusUnknown, errors.New("network unavailable")
		},
	}}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("gemini", "Gemini CLI", testAgent)},
		Now:    func() time.Time { return now },
	})
	<-coordinator.Warm()
	now = now.Add(16 * time.Second)
	items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		t.Fatal(err)
	}
	if got := testAgent.authCalls.Load(); got != 2 {
		t.Fatalf("authentication checks = %d, want 2", got)
	}
	if got := testAgent.resolveCalls.Load(); got != 1 {
		t.Fatalf("full installation checks = %d, want 1", got)
	}
	if got := items[0].Installation.State; got != domain.AgentInstallationInstalled {
		t.Fatalf("installation = %#v, want installed", items[0].Installation)
	}
}

func TestReadinessCoordinatorReportsAFailedCheckOfAnAssumedInstall(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	var repaired atomic.Bool
	testAgent := &unsupportedVersionAgent{readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			if repaired.Load() {
				return "/usr/local/bin/gemini", nil
			}
			return "", errors.New("launcher crashed")
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			if repaired.Load() {
				return ports.AgentAuthStatusAuthorized, nil
			}
			return ports.AgentAuthStatusUnknown, errors.New("launcher crashed")
		},
	}}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("gemini", "Gemini CLI", testAgent)},
		Now:    func() time.Time { return now },
	})
	<-coordinator.Warm()
	install := coordinator.Snapshot()[0].Installation
	if install.ReasonCode != domain.AgentReadinessReasonInstallCheckFailed || install.Freshness != domain.AgentReadinessStale {
		t.Fatalf("installation = %#v, want a stale failed check", install)
	}

	repaired.Store(true)
	now = now.Add(16 * time.Second)
	items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		t.Fatal(err)
	}
	if got := items[0].Installation; got.ReasonCode != domain.AgentReadinessReasonInstalled || got.Freshness != domain.AgentReadinessFresh {
		t.Fatalf("installation after a repair = %#v, want a fresh installed result", got)
	}
}

func TestReadinessCoordinatorPresencePassKeepsAnUnsupportedVersion(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	var updated atomic.Bool
	testAgent := &unsupportedVersionAgent{readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			if updated.Load() {
				return "/usr/local/bin/gemini", nil
			}
			return "", &ports.AgentVersionUnsupportedError{Harness: domain.HarnessGemini, Installed: "0.59.0", Minimum: "0.60.0"}
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("gemini", "Gemini CLI", testAgent)},
		Now:    func() time.Time { return now },
	})
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		now = now.Add(31 * time.Second)
		if found, search := coordinator.FindInstalled(context.Background(), domain.AgentReadinessPurposeLaunch); search != PresenceUnconfirmed {
			t.Fatalf("FindInstalled() = (%#v, %v), want an outdated CLI left unconfirmed", found, search)
		}
		install := coordinator.Snapshot()[0].Installation
		if install.State != domain.AgentInstallationNotInstalled ||
			install.Reason != "Gemini CLI 0.59.0 is too old. Orchestrator needs version 0.60.0 or newer." {
			t.Fatalf("installation after a presence pass = %#v, want the verified result kept", install)
		}
	}
	if got := testAgent.resolveCalls.Load(); got != 1 {
		t.Fatalf("full installation checks = %d, want 1", got)
	}

	updated.Store(true)
	items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		t.Fatal(err)
	}
	if got := items[0].Installation.State; got != domain.AgentInstallationInstalled {
		t.Fatalf("installation after an update = %#v, want installed", items[0].Installation)
	}
	now = now.Add(31 * time.Second)
	if _, search := coordinator.FindInstalled(context.Background(), domain.AgentReadinessPurposeLaunch); search != PresenceFound {
		t.Fatalf("FindInstalled() after an update = %v, want found", search)
	}
}

func TestReadinessCoordinatorDoesNotSurfaceSeparateOpenCodeVersionAsMismatch(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		id                  string
		label               string
		expected, found     int
		version, binaryPath string
		wantReasonHas       string
	}{
		// OpenCode 2 at OpenCode 1's default location replaced it; say so and how to repair it.
		{"opencode", "OpenCode", 1, 2, "2.0.0", "/usr/local/bin/opencode", "/usr/local/bin/opencode is OpenCode 2 (2.0.0), which replaced OpenCode 1"},
		// OpenCode 2 only where AO keeps it apart: OpenCode 1 simply is not installed.
		{"opencode", "OpenCode", 1, 2, "2.0.0", "/opt/homebrew/opt/opencode-v2/bin/opencode", ""},
		{"opencode-v2", "OpenCode 2", 2, 1, "1.18.33", "/opt/homebrew/bin/opencode", ""},
	} {
		t.Run(tc.id+tc.binaryPath, func(t *testing.T) {
			t.Parallel()
			if runtime.GOOS == "windows" && strings.Contains(tc.binaryPath, "/opt/homebrew/opt/") {
				t.Skip("Homebrew opt links do not exist on Windows")
			}
			testAgent := &readinessTestAgent{
				resolve: func(context.Context) (string, error) {
					return "", &opencode.IncompatibleVersionError{
						ExpectedMajor: tc.expected,
						FoundMajor:    tc.found,
						FoundVersion:  tc.version,
						Path:          tc.binaryPath,
					}
				},
			}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Agents: []agentregistry.HarnessAgent{readinessHarness(tc.id, tc.label, testAgent)},
			})

			items, err := coordinator.Ensure(context.Background(), []string{tc.id}, domain.AgentReadinessPurposeDisplay)
			if err != nil {
				t.Fatal(err)
			}
			observation := items[0].Installation
			if observation.State != domain.AgentInstallationNotInstalled || observation.Freshness != domain.AgentReadinessFresh {
				t.Fatalf("installation = %#v, want fresh not_installed", observation)
			}
			if observation.ReasonCode != domain.AgentReadinessReasonNotInstalled {
				t.Fatalf("installation reason code = %q, want not_installed", observation.ReasonCode)
			}
			if tc.wantReasonHas != "" {
				if !strings.Contains(observation.Reason, tc.wantReasonHas) || !strings.Contains(observation.Reason, "first reinstall OpenCode 2 from Orchestrator") {
					t.Fatalf("installation reason = %q, want replacement explanation %q with repair steps", observation.Reason, tc.wantReasonHas)
				}
			} else if wantReason := tc.label + " is not installed."; observation.Reason != wantReason {
				t.Fatalf("installation reason = %q, want %q", observation.Reason, wantReason)
			}
			if items[0].EffectiveReadiness != domain.AgentReadinessNotReady {
				t.Fatalf("effective readiness = %q, want not_ready", items[0].EffectiveReadiness)
			}
			if got := testAgent.authCalls.Load(); got != 0 {
				t.Fatalf("authentication checks = %d, want none", got)
			}
		})
	}
}

func TestLaunchReadinessRunsSavedOpenCodeOnInstalledVersion(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name                  string
		asked                 string
		v1, v2                bool
		launch, saved, listed string
	}{
		{"1.x with only 2.x", "opencode", false, true, "opencode-v2", "opencode-v2", "opencode-v2"},
		{"2.x with only 1.x", "opencode-v2", true, false, "opencode", "opencode-v2", "opencode"},
		{"1.x with only 1.x", "opencode", true, false, "opencode", "opencode", "opencode"},
		{"1.x with both", "opencode", true, true, "opencode", "opencode-v2", "opencode-v2"},
		{"1.x with neither", "opencode", false, false, "opencode", "opencode", "opencode-v2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			version := func(installed bool) *readinessTestAgent {
				return &readinessTestAgent{
					resolve: func(context.Context) (string, error) {
						if !installed {
							return "", ports.ErrAgentBinaryNotFound
						}
						return "opencode", nil
					},
					auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
				}
			}
			svc := NewWithAgents([]agentregistry.HarnessAgent{
				readinessHarness("opencode", "opencode", version(tc.v1)),
				readinessHarness("opencode-v2", "OpenCode", version(tc.v2)),
			})
			launch, err := svc.EnsureReadiness(context.Background(), []string{tc.asked}, domain.AgentReadinessPurposeLaunch)
			if err != nil {
				t.Fatal(err)
			}
			if got := launch.Agents[0].ID; got != tc.launch {
				t.Fatalf("launch agent = %q, want %q", got, tc.launch)
			}
			display, err := svc.EnsureReadiness(context.Background(), []string{tc.asked}, domain.AgentReadinessPurposeDisplay)
			if err != nil {
				t.Fatal(err)
			}
			if got := display.Agents[0].ID; got != tc.asked {
				t.Fatalf("display agent = %q, want the asked %q", got, tc.asked)
			}
			all, err := svc.EnsureReadiness(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
			if err != nil {
				t.Fatal(err)
			}
			listed := []string{}
			for _, info := range projectInventory(all.Agents).Supported {
				listed = append(listed, info.ID)
			}
			if !slices.Equal(listed, []string{tc.listed}) {
				t.Fatalf("listed agents = %q, want only %q", listed, tc.listed)
			}
			if got := ports.SavedOpenCode(context.Background(), svc, domain.AgentHarness(tc.asked)); string(got) != tc.saved {
				t.Fatalf("saved agent = %q, want %q", got, tc.saved)
			}
		})
	}
}

func TestReadinessCoordinatorClassifiesAuthenticationTimeout(t *testing.T) {
	t.Parallel()
	for _, id := range []string{"codex", "opencode-v2"} {
		t.Run(id, func(t *testing.T) {
			agent := &readinessTestAgent{
				resolve: func(context.Context) (string, error) { return "/bin/" + id, nil },
				auth: func(ctx context.Context) (ports.AgentAuthStatus, error) {
					<-ctx.Done()
					return ports.AgentAuthStatusUnknown, ctx.Err()
				},
			}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Agents:      []agentregistry.HarnessAgent{readinessHarness(id, id, agent)},
				AuthTimeout: 10 * time.Millisecond,
			})

			items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
			if err != nil {
				t.Fatal(err)
			}
			if got := items[0].Authentication.ReasonCode; got != domain.AgentReadinessReasonAuthCheckTimeout {
				t.Fatalf("authentication reason code = %q, want auth_check_timeout", got)
			}
			if items[0].Authentication.State != domain.AgentAuthenticationUnknown || items[0].Authentication.Freshness != domain.AgentReadinessStale {
				t.Fatalf("authentication timeout snapshot = %#v", items[0].Authentication)
			}
		})
	}
}

func TestReadinessCoordinatorOpenCodeV2MigrationOutlivesWaiter(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(fmt.Sprintf("shutdown=%t", shutdown), func(t *testing.T) {
			daemonCtx, stop := context.WithCancel(context.Background())
			defer stop()
			release := make(chan struct{})
			completed := make(chan error, 1)
			testAgent := &readinessTestAgent{
				resolve: func(context.Context) (string, error) { return "/bin/opencode", nil },
				auth: func(ctx context.Context) (ports.AgentAuthStatus, error) {
					select {
					case <-release:
						completed <- nil
						return ports.AgentAuthStatusAuthorized, nil
					case <-ctx.Done():
						completed <- ctx.Err()
						return ports.AgentAuthStatusUnknown, ctx.Err()
					}
				},
			}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Context: daemonCtx,
				Agents: []agentregistry.HarnessAgent{
					readinessHarness("opencode-v2", "OpenCode 2", testAgent),
				},
			})
			waitCtx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
			defer cancel()
			if _, err := coordinator.Ensure(waitCtx, nil, domain.AgentReadinessPurposeLaunch); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("waiter error = %v, want deadline while migration continues", err)
			}
			if shutdown {
				stop()
			} else {
				timer := time.NewTimer(defaultAuthCheckTimeout + 100*time.Millisecond)
				defer timer.Stop()
				select {
				case err := <-completed:
					t.Fatalf("migration ended at the ordinary auth deadline: %v", err)
				case <-timer.C:
				}
				close(release)
			}
			select {
			case err := <-completed:
				if shutdown && !errors.Is(err, context.Canceled) || !shutdown && err != nil {
					t.Fatalf("migration error = %v, shutdown=%t", err, shutdown)
				}
			case <-time.After(time.Second):
				t.Fatal("migration did not stop or complete")
			}
			if !shutdown {
				finishCtx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				items, err := coordinator.Ensure(finishCtx, nil, domain.AgentReadinessPurposeLaunch)
				if err != nil || items[0].Authentication.State != domain.AgentAuthenticationAuthorized {
					t.Fatalf("readiness = %#v, %v, want authorized after migration", items, err)
				}
			}
			if calls := testAgent.authCalls.Load(); calls != 1 {
				t.Fatalf("authentication calls = %d, want one uninterrupted migration", calls)
			}
		})
	}
}

func TestReadinessCoordinatorJoinCompletesChecksMissingFromInFlightWork(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	release := make(chan struct{})
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			close(started)
			<-release
			return "/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
	})

	presenceDone := make(chan error, 1)
	go func() {
		_, err := coordinator.EnsureInstallation(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
		presenceDone <- err
	}()
	<-started

	fullDone := make(chan error, 1)
	go func() {
		_, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
		fullDone <- err
	}()
	close(release)
	if err := <-presenceDone; err != nil {
		t.Fatal(err)
	}
	if err := <-fullDone; err != nil {
		t.Fatal(err)
	}
	if got := agent.resolveCalls.Load(); got != 1 {
		t.Fatalf("installation checks = %d, want shared check", got)
	}
	if got := agent.authCalls.Load(); got != 1 {
		t.Fatalf("authentication checks = %d, want follow-up auth check", got)
	}
}

func TestReadinessCoordinatorNormalWaitsForPresenceOnlyCheck(t *testing.T) {
	t.Parallel()
	agent := &blockingPresenceAgent{
		presenceStarted: make(chan struct{}),
		releasePresence: make(chan struct{}),
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("goose", "Goose", agent)},
	})
	coordinator.Invalidate("goose", readinessInvalidateInstallation)
	var releaseOnce sync.Once
	releasePresence := func() { releaseOnce.Do(func() { close(agent.releasePresence) }) }
	t.Cleanup(releasePresence)

	go func() {
		_, _ = coordinator.ensureMode(
			context.Background(),
			[]string{"goose"},
			domain.AgentReadinessPurposeLaunch,
			readinessInvalidateInstallation,
			true,
		)
	}()
	select {
	case <-agent.presenceStarted:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("presence-only check did not start")
	}

	findWaiting := make(chan struct{})
	findDone := make(chan error, 1)
	go func() {
		_, err := coordinator.ensureOne(
			&readinessWaitContext{Context: context.Background(), waiting: findWaiting},
			"goose",
			domain.AgentReadinessPurposeLaunch,
			readinessInvalidateInstallation,
			true, false,
		)
		findDone <- err
	}()
	select {
	case <-findWaiting:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("FindInstalled caller did not reach the presence wait")
	}

	normalWaiting := make(chan struct{})
	normalDone := make(chan error, 1)
	go func() {
		_, err := coordinator.ensureOne(
			&readinessWaitContext{Context: context.Background(), waiting: normalWaiting},
			"goose",
			domain.AgentReadinessPurposeDisplay,
			readinessInvalidateInstallation,
			false, false,
		)
		normalDone <- err
	}()
	select {
	case <-normalWaiting:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("normal caller did not reach the presence wait")
	}

	releasePresence()
	findTimeout := time.After(500 * time.Millisecond)
	select {
	case err := <-findDone:
		if err != nil {
			t.Fatalf("FindInstalled presence check: %v", err)
		}
	case <-findTimeout:
		t.Fatal("FindInstalled presence check did not finish after release")
	}
	normalTimeout := time.After(500 * time.Millisecond)
	select {
	case err := <-normalDone:
		if err != nil {
			t.Fatalf("normal check: %v", err)
		}
	case <-normalTimeout:
		t.Fatal("normal check did not finish after presence release")
	}
	if got := agent.presenceCalls.Load(); got != 1 {
		t.Fatalf("presence checks = %d, want one shared check", got)
	}
	if got := agent.normalResolveCalls.Load(); got != 1 {
		t.Fatalf("normal Goose resolution calls = %d, want 1", got)
	}
	if agent.normalBeforePresence.Load() {
		t.Fatal("normal Goose resolution started before presence completion")
	}
}

func TestReadinessCoordinatorCredentialRemovalForgetsSignInWhenRecheckIsInconclusive(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	for _, tc := range []struct {
		name     string
		agent    string
		inFlight bool
		before   ports.AgentAuthStatus
		recheck  error
		want     domain.AgentAuthenticationState

		installFails bool
	}{
		{"signed in", "autohand", false, ports.AgentAuthStatusAuthorized, nil, domain.AgentAuthenticationUnknown, false},
		{"signed in, check in flight", "autohand", true, ports.AgentAuthStatusAuthorized, nil, domain.AgentAuthenticationUnknown, false},
		{"signed in, install check fails", "autohand", false, ports.AgentAuthStatusAuthorized, nil, domain.AgentAuthenticationUnknown, true},
		{"signed out", "autohand", false, ports.AgentAuthStatusUnauthorized, nil, domain.AgentAuthenticationUnauthorized, false},
		{"OpenCode 2 signed out", "opencode-v2", false, ports.AgentAuthStatusUnauthorized, context.DeadlineExceeded, domain.AgentAuthenticationUnauthorized, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			inFlight := tc.inFlight
			var removed, hold atomic.Bool
			started, release := make(chan struct{}), make(chan struct{})
			agent := &readinessTestAgent{
				resolve: func(context.Context) (string, error) {
					if removed.Load() && tc.installFails {
						return "", context.DeadlineExceeded
					}
					return "/bin/autohand", nil
				},
				auth: func(context.Context) (ports.AgentAuthStatus, error) {
					if removed.Load() {
						return ports.AgentAuthStatusUnknown, tc.recheck
					}
					if hold.Load() {
						close(started)
						<-release
					}
					return tc.before, nil
				},
			}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Agents: []agentregistry.HarnessAgent{readinessHarness(tc.agent, tc.agent, agent)},
			})
			coordinator.storeFingerprint = func(context.Context) string { return "unchanged" }
			ensure := func() domain.AgentReadinessSnapshot {
				t.Helper()
				items, err := coordinator.Ensure(t.Context(), []string{tc.agent}, domain.AgentReadinessPurposeLaunch)
				if err != nil {
					t.Fatal(err)
				}
				return items[0]
			}
			hold.Store(inFlight)
			first := make(chan error, 1)
			go func() {
				_, err := coordinator.Ensure(t.Context(), []string{tc.agent}, domain.AgentReadinessPurposeLaunch)
				first <- err
			}()
			if inFlight {
				<-started
			} else if err := <-first; err != nil {
				t.Fatal(err)
			}
			removed.Store(true)
			coordinator.CredentialRemoved()
			if tc.installFails {
				coordinator.Invalidate(tc.agent, readinessInvalidateInstallation)
			}
			if inFlight {
				close(release)
				if err := <-first; err != nil {
					t.Fatal(err)
				}
			}
			for range 2 {
				if got := ensure(); got.Authentication.State != tc.want || got.EffectiveReadiness == domain.AgentReadinessReady {
					t.Fatalf("after key removal: %s / %s, want %s and not ready", got.EffectiveReadiness, got.Authentication.State, tc.want)
				}
			}
		})
	}
}

func TestReadinessCoordinatorInvalidationDuringCheckRemainsStale(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			if calls.Add(1) == 1 {
				close(started)
				<-release
			}
			return "/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
	})

	initialDone := make(chan error, 1)
	go func() {
		_, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
		initialDone <- err
	}()
	<-started
	coordinator.Invalidate("codex", readinessInvalidateInstallation)
	recheckDone := make(chan error, 1)
	go func() {
		_, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
		recheckDone <- err
	}()
	close(release)
	if err := <-initialDone; err != nil {
		t.Fatal(err)
	}
	if err := <-recheckDone; err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("installation checks = %d, want invalidation to trigger a second check", got)
	}
	if got := coordinator.Snapshot()[0].Installation.Freshness; got != domain.AgentReadinessFresh {
		t.Fatalf("installation freshness = %q, want fresh after recheck", got)
	}
}

func TestReadinessCoordinatorUsesConfiguredRetryBackoff(t *testing.T) {
	t.Parallel()
	daemonCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	now := time.Date(2026, 8, 28, 12, 0, 0, 0, time.UTC)
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "", errors.New("probe failed") },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusUnknown, nil },
	}
	delays := []time.Duration{15 * time.Second, time.Minute, 5 * time.Minute}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:      []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Context:     daemonCtx,
		Now:         func() time.Time { return now },
		RetryDelays: delays,
	})

	for attempt, wantDelay := range []time.Duration{delays[0], delays[1], delays[2], delays[2]} {
		if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeLaunch); err != nil {
			t.Fatal(err)
		}
		coordinator.mu.Lock()
		gotDelay := coordinator.entries["codex"].nextRetryAt.Sub(now)
		coordinator.mu.Unlock()
		if gotDelay != wantDelay {
			t.Fatalf("attempt %d retry delay = %s, want %s", attempt+1, gotDelay, wantDelay)
		}
	}
}

func TestReadinessCoordinatorInvalidationTargetsOnlyRequiredObservation(t *testing.T) {
	t.Parallel()
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/codex", nil },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
	})
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeLaunch); err != nil {
		t.Fatal(err)
	}

	coordinator.Invalidate("codex", readinessInvalidateAuthentication)
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeLaunch); err != nil {
		t.Fatal(err)
	}
	if got := agent.resolveCalls.Load(); got != 1 {
		t.Fatalf("installation checks = %d, want cached installation", got)
	}
	if got := agent.authCalls.Load(); got != 2 {
		t.Fatalf("authentication checks = %d, want targeted recheck", got)
	}
}

func TestReadinessCoordinatorRechecksAuthenticationAfterInstallTransition(t *testing.T) {
	t.Parallel()
	var installed atomic.Bool
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			if !installed.Load() {
				return "", ports.ErrAgentBinaryNotFound
			}
			return "/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
	})

	initial, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	if got := initial[0].Installation.State; got != domain.AgentInstallationNotInstalled {
		t.Fatalf("initial installation state = %q, want not_installed", got)
	}
	if got := agent.authCalls.Load(); got != 0 {
		t.Fatalf("initial authentication checks = %d, want none", got)
	}

	installed.Store(true)
	coordinator.Invalidate("codex", readinessInvalidateInstallation)
	updated, err := coordinator.Ensure(context.Background(), []string{"codex"}, domain.AgentReadinessPurposeLaunch)
	if err != nil {
		t.Fatal(err)
	}
	if got := updated[0].Authentication.State; got != domain.AgentAuthenticationAuthorized {
		t.Fatalf("authentication state after install = %q, want authorized", got)
	}
	if got := agent.authCalls.Load(); got != 1 {
		t.Fatalf("authentication checks after install = %d, want 1", got)
	}
}

func TestReadinessCoordinatorWarmDoesNotBlock(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	release := make(chan struct{})
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			close(started)
			<-release
			return "/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
	})
	returned := make(chan struct{})
	go func() {
		coordinator.Warm()
		close(returned)
	}()
	select {
	case <-returned:
	case <-time.After(100 * time.Millisecond):
		t.Fatal("Warm blocked on native readiness work")
	}
	<-started
	close(release)
}

func TestReadinessCoordinatorFindInstalledIsBoundedAndDoesNotWaitForAuth(t *testing.T) {
	t.Parallel()
	daemonCtx, cancelDaemon := context.WithCancel(context.Background())
	defer cancelDaemon()
	slowRelease := make(chan struct{})
	installed := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/codex", nil },
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			<-slowRelease
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	slow := &readinessTestAgent{
		resolve: func(ctx context.Context) (string, error) {
			select {
			case <-slowRelease:
				return "", ports.ErrAgentBinaryNotFound
			case <-ctx.Done():
				return "", ctx.Err()
			}
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusUnknown, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{
			readinessHarness("codex", "Codex", installed),
			readinessHarness("slow", "Slow", slow),
		},
		Context: daemonCtx,
		Workers: 2,
	})

	found, search := coordinator.FindInstalled(context.Background(), domain.AgentReadinessPurposeLaunch)
	if search != PresenceFound || found.ID != "codex" {
		t.Fatalf("FindInstalled() = (%#v, %v), want Codex", found, search)
	}
	if got := installed.authCalls.Load(); got != 0 {
		t.Fatalf("authentication checks = %d, want none in startup presence path", got)
	}
	close(slowRelease)
}

func TestReadinessCoordinatorFindInstalledDoesNotStarveLaterHarnesses(t *testing.T) {
	t.Parallel()
	daemonCtx, cancelDaemon := context.WithCancel(context.Background())
	defer cancelDaemon()
	release := make(chan struct{})
	defer close(release)
	agents := make([]agentregistry.HarnessAgent, 0, 5)
	for _, id := range []string{"a", "b", "c", "d"} {
		slow := &readinessTestAgent{
			resolve: func(ctx context.Context) (string, error) {
				select {
				case <-release:
					return "", ports.ErrAgentBinaryNotFound
				case <-ctx.Done():
					return "", ctx.Err()
				}
			},
			auth: func(context.Context) (ports.AgentAuthStatus, error) {
				return ports.AgentAuthStatusUnknown, nil
			},
		}
		agents = append(agents, readinessHarness(id, id, slow))
	}
	installed := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/z", nil },
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	agents = append(agents, readinessHarness("z", "Z", installed))
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: agents, Context: daemonCtx, Workers: 4,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	found, search := coordinator.FindInstalled(ctx, domain.AgentReadinessPurposeLaunch)
	if search != PresenceFound || found.ID != "z" {
		t.Fatalf("FindInstalled() = (%#v, %v), want Z", found, search)
	}
}

// The startup gate may only report "no agent" when every installation check
// finished and said so. A check that is still running, timed out, or failed is
// not evidence of absence.
func TestReadinessCoordinatorFindInstalledOnlyReportsMissingWhenEveryCheckSaysSo(t *testing.T) {
	t.Parallel()
	notInstalled := func(context.Context) (string, error) { return "", ports.ErrAgentBinaryNotFound }
	noAuth := func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusUnknown, nil }
	for _, tc := range []struct {
		name    string
		resolve func(context.Context) (string, error)
		want    Presence
	}{
		{name: "every check says not installed", resolve: notInstalled, want: PresenceMissing},
		{name: "a check is still running", resolve: func(ctx context.Context) (string, error) {
			<-ctx.Done()
			return "", ctx.Err()
		}, want: PresenceUnconfirmed},
		{name: "a check timed out", resolve: func(context.Context) (string, error) {
			return "", context.DeadlineExceeded
		}, want: PresenceUnconfirmed},
		{name: "a check failed", resolve: func(context.Context) (string, error) {
			return "", errors.New("stat: access is denied")
		}, want: PresenceUnconfirmed},
		// Present but unverified is not absent: it must not be found, and it must
		// not block startup either.
		{name: "an executable's identity is not confirmed yet", resolve: func(context.Context) (string, error) {
			return "", ports.ErrAgentBinaryIdentityUnknown
		}, want: PresenceUnconfirmed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			daemonCtx, cancelDaemon := context.WithCancel(context.Background())
			defer cancelDaemon()
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
				Agents: []agentregistry.HarnessAgent{
					readinessHarness("missing", "Missing", &readinessTestAgent{resolve: notInstalled, auth: noAuth}),
					readinessHarness("other", "Other", &readinessTestAgent{resolve: tc.resolve, auth: noAuth}),
				},
				Context:        daemonCtx,
				InstallTimeout: time.Second,
				Workers:        2,
			})

			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
			defer cancel()
			if _, got := coordinator.FindInstalled(ctx, domain.AgentReadinessPurposeLaunch); got != tc.want {
				t.Fatalf("FindInstalled() search = %v, want %v", got, tc.want)
			}
		})
	}
}

// Only a fresh, completed observation is a definite answer. A re-check in
// flight, a stale result, or a failure can all show an earlier "not installed"
// that proves nothing now.
func TestInstallationSettledOnlyTrustsFreshCompletedAnswers(t *testing.T) {
	t.Parallel()
	notInstalled := func(freshness domain.AgentReadinessFreshness, code string) domain.AgentInstallationObservation {
		return domain.AgentInstallationObservation{State: domain.AgentInstallationNotInstalled, Freshness: freshness, ReasonCode: code}
	}
	unknown := func(code string) domain.AgentInstallationObservation {
		return domain.AgentInstallationObservation{State: domain.AgentInstallationUnknown, Freshness: domain.AgentReadinessFresh, ReasonCode: code}
	}
	for _, tc := range []struct {
		name        string
		observation domain.AgentInstallationObservation
		want        bool
	}{
		{"fresh not installed", notInstalled(domain.AgentReadinessFresh, domain.AgentReadinessReasonNotInstalled), true},
		{"no installation check", unknown(domain.AgentReadinessReasonInstallCheckUnsupported), true},
		{"earlier absence while a re-check runs", notInstalled(domain.AgentReadinessChecking, domain.AgentReadinessReasonChecking), false},
		{"earlier absence gone stale", notInstalled(domain.AgentReadinessStale, domain.AgentReadinessReasonNotInstalled), false},
		{"earlier absence kept by a timed-out check", notInstalled(domain.AgentReadinessStale, domain.AgentReadinessReasonInstallCheckTimeout), false},
		{"identity not confirmed yet", unknown(domain.AgentReadinessReasonInstallIdentityPending), false},
	} {
		if got := installationSettled(tc.observation); got != tc.want {
			t.Errorf("installationSettled(%s) = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// A failed re-check keeps the state an earlier check recorded, with the
// failure as its reason. An earlier "not installed" must not turn that failure
// into proof of absence.
func TestReadinessCoordinatorFindInstalledDoesNotTrustAnEarlierAbsenceAfterAFailedCheck(t *testing.T) {
	t.Parallel()
	daemonCtx, cancelDaemon := context.WithCancel(context.Background())
	defer cancelDaemon()
	var fail atomic.Bool
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			if fail.Load() {
				return "", context.DeadlineExceeded
			}
			return "", ports.ErrAgentBinaryNotFound
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusUnknown, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:  []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Context: daemonCtx,
	})

	if _, got := coordinator.FindInstalled(context.Background(), domain.AgentReadinessPurposeLaunch); got != PresenceMissing {
		t.Fatalf("first FindInstalled() search = %v, want missing after a completed not-found check", got)
	}
	fail.Store(true)
	coordinator.Invalidate("codex", readinessInvalidateInstallation)
	if _, got := coordinator.FindInstalled(context.Background(), domain.AgentReadinessPurposeLaunch); got != PresenceUnconfirmed {
		t.Fatalf("FindInstalled() after a timed-out re-check = %v, want unconfirmed", got)
	}
}

func TestReadinessCoordinatorWarmFinishesPresenceBeforeAuthentication(t *testing.T) {
	t.Parallel()
	installDone := make(chan struct{})
	authStarted := make(chan struct{})
	authRelease := make(chan struct{})
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			select {
			case <-installDone:
			default:
				close(installDone)
			}
			return "/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			close(authStarted)
			<-authRelease
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
	})
	coordinator.Warm()
	<-installDone
	<-authStarted

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	found, search := coordinator.FindInstalled(ctx, domain.AgentReadinessPurposeLaunch)
	if search != PresenceFound || found.ID != "codex" {
		t.Fatalf("FindInstalled() while auth is running = (%#v, %v), want cached Codex presence", found, search)
	}
	close(authRelease)
}

func TestReadinessCoordinatorWarmSignalsAfterInstallationAndAuthentication(t *testing.T) {
	t.Parallel()
	installStarted := make(chan struct{})
	installRelease := make(chan struct{})
	authStarted := make(chan struct{})
	authRelease := make(chan struct{})
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			close(installStarted)
			<-installRelease
			return "/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			close(authStarted)
			<-authRelease
			return ports.AgentAuthStatusAuthorized, nil
		},
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
	})
	done := coordinator.Warm()
	<-installStarted
	select {
	case <-done:
		t.Fatal("warm completed before installation check")
	default:
	}
	close(installRelease)
	<-authStarted
	select {
	case <-done:
		t.Fatal("warm completed before authentication check")
	default:
	}
	close(authRelease)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("warm completion was not signaled")
	}
}

func TestReadinessCoordinatorRejectsInvalidPurposeAndUnknownAgent(t *testing.T) {
	t.Parallel()
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", &readinessTestAgent{})},
	})
	if _, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurpose("force")); err == nil {
		t.Fatal("invalid purpose error = nil")
	}
	if _, err := coordinator.Ensure(context.Background(), []string{"missing"}, domain.AgentReadinessPurposeDisplay); err == nil {
		t.Fatal("unknown agent error = nil")
	} else {
		var unsupported unsupportedAgentError
		if !errors.As(err, &unsupported) {
			t.Fatalf("unknown agent error = %T, want unsupportedAgentError", err)
		}
	}
}

// A credential AO could not validate must sit between the two definite
// answers: it is not ready, so nothing renders green, and it is not not_ready,
// so nothing is blocked. The old behaviour collapsed it into authorized, which
// is how a revoked key rendered as a working agent.
func TestReadinessCoordinatorTreatsConfiguredAsUnverified(t *testing.T) {
	t.Parallel()
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/bin/claude", nil },
		auth: func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusConfigured, nil
		},
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("claude-code", "Claude Code", agent)},
	})

	items, err := coordinator.Ensure(context.Background(), nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		t.Fatal(err)
	}
	if got := items[0].Authentication.State; got != domain.AgentAuthenticationConfigured {
		t.Fatalf("authentication state = %q, want %q", got, domain.AgentAuthenticationConfigured)
	}
	if got := items[0].Authentication.ReasonCode; got != domain.AgentReadinessReasonAuthConfigured {
		t.Fatalf("reason code = %q, want %q", got, domain.AgentReadinessReasonAuthConfigured)
	}
	if got := items[0].EffectiveReadiness; got != domain.AgentReadinessUnknown {
		t.Fatalf("effective readiness = %q, want %q — an unverified credential is neither ready nor blocked", got, domain.AgentReadinessUnknown)
	}
	// Recorded as an observation, not a failure, so it is not retried as one.
	if items[0].Authentication.CheckedAt == nil {
		t.Fatal("a configured verdict is a definite observation and must be marked checked")
	}
}

type readinessClaudeTokenAgent struct {
	*claudecode.Plugin
	t       *testing.T
	dataDir string
	status  ports.AgentAuthStatus
}

func (a *readinessClaudeTokenAgent) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	a.t.Error("readiness used an auth probe without the runtime credentials")
	return ports.AgentAuthStatusUnauthorized, nil
}

func (a *readinessClaudeTokenAgent) AuthStatusForRuntime(_ context.Context, dataDir string) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	if dataDir != a.dataDir {
		a.t.Errorf("runtime auth data directory = %q, want %q", dataDir, a.dataDir)
	}
	return a.status, domain.AgentAccountIdentity{}, []domain.AgentAuthDiagnostic{domain.NewAgentAuthDiagnostic("setup token probe", "token_probe_completed")}, nil
}

// The adapter owns which credential a launch uses (see claudecode's local
// credential tests); readiness only has to route the check through it with the
// daemon's data directory.
func TestReadinessChecksAuthenticationWithRuntimeCredentials(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status ports.AgentAuthStatus
		want   domain.AgentAuthenticationState
	}{
		{"accepted setup token", ports.AgentAuthStatusAuthorized, domain.AgentAuthenticationAuthorized},
		{"rejected setup token", ports.AgentAuthStatusUnauthorized, domain.AgentAuthenticationUnauthorized},
		{"unverified setup token", ports.AgentAuthStatusConfigured, domain.AgentAuthenticationConfigured},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const dataDir = "/daemon/data"
			agent := &readinessClaudeTokenAgent{Plugin: claudecode.New(), t: t, dataDir: dataDir, status: tc.status}
			coordinator := newReadinessCoordinator(readinessCoordinatorConfig{DataDir: dataDir})
			observation, failed := coordinator.checkAuthentication(readinessHarness("claude-code", "Claude Code", agent), domain.AgentReadinessPurposeDisplay)
			if failed || observation.State != tc.want {
				t.Fatalf("authentication = %q, failed = %v; want %q", observation.State, failed, tc.want)
			}
			if len(observation.Diagnostics) == 0 || observation.Diagnostics[0].Code != "token_probe_completed" {
				t.Fatal("runtime credential verification lost its diagnostics")
			}
		})
	}
}

func TestEnsureInstallationReadinessSeesExternalInstallWithoutAuthChecks(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	now := time.Unix(1_000, 0)
	installed := false
	agent := &readinessTestAgent{
		resolve: func(context.Context) (string, error) {
			mu.Lock()
			defer mu.Unlock()
			if !installed {
				return "", ports.ErrAgentBinaryNotFound
			}
			return "/usr/local/bin/codex", nil
		},
		auth: func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	coordinator := newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)},
		Factory: func() []agentregistry.HarnessAgent {
			return []agentregistry.HarnessAgent{readinessHarness("codex", "Codex", agent)}
		},
		Now: func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
	})
	svc := &Service{readiness: coordinator}
	state := func() domain.AgentInstallationState {
		got, err := svc.EnsureInstallationReadiness(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return got.Agents[0].Installation.State
	}
	if got := state(); got != domain.AgentInstallationNotInstalled {
		t.Fatalf("first pass = %q, want not_installed", got)
	}
	// The user installs Codex outside AO; the next periodic pass is hours later.
	mu.Lock()
	installed = true
	now = now.Add(6 * time.Hour)
	mu.Unlock()
	if got := state(); got != domain.AgentInstallationInstalled {
		t.Fatalf("later pass = %q, want installed", got)
	}
	if calls := agent.authCalls.Load(); calls != 0 {
		t.Fatalf("auth checks = %d, want none from an installation refresh", calls)
	}
}

type diagnosticReadinessAgent struct{ accountReadinessAgent }

func (a *diagnosticReadinessAgent) AuthStatusWithDiagnostics(context.Context) (ports.AgentAuthStatus, domain.AgentAccountIdentity, []domain.AgentAuthDiagnostic, error) {
	return a.status, a.account, []domain.AgentAuthDiagnostic{domain.NewAgentAuthDiagnostic("native status", "probe_timeout")}, nil
}

func TestReadinessCoordinatorRetainsAuthDiagnosticWithoutInventingSignOut(t *testing.T) {
	a := &diagnosticReadinessAgent{accountReadinessAgent: accountReadinessAgent{status: ports.AgentAuthStatusUnknown}}
	c := newReadinessCoordinator(readinessCoordinatorConfig{})
	observation, failed := c.checkAuthentication(readinessHarness("test", "Test", a), domain.AgentReadinessPurposeDisplay)
	if !failed || len(observation.Diagnostics) != 1 || observation.Diagnostics[0].Code != "probe_timeout" {
		t.Fatalf("observation=%+v failed=%v", observation, failed)
	}
	checked := time.Now().Add(-time.Hour)
	previous := domain.AgentAuthenticationObservation{State: domain.AgentAuthenticationAuthorized, CheckedAt: &checked}
	preserveAuthenticationFailure(&previous, observation)
	if previous.State != domain.AgentAuthenticationAuthorized || previous.Freshness != domain.AgentReadinessStale || len(previous.Diagnostics) != 1 || previous.CheckedAt != &checked {
		t.Fatalf("previous=%+v", previous)
	}
}

func TestOpenCodeV2DisplayAuth(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	dir := t.TempDir()
	data := filepath.Join(dir, "data")
	config := filepath.Join(dir, "config.json")
	t.Setenv("PATH", dir)
	t.Setenv("HOME", dir)
	t.Setenv("XDG_DATA_HOME", data)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(dir, "config-home"))
	t.Setenv("OPENCODE_CONFIG", config)
	write := func(path, text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	store := filepath.Join(data, "opencode-v2-home", "opencode")
	t.Setenv("OPENCODE_DB", filepath.Join(dir, "source.db"))
	legacy := filepath.Join(data, "opencode")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(legacy, "auth.json"), "{}")
	write(filepath.Join(dir, "opencode"), `#!/bin/sh
if [ "$1" = --version ]; then echo 2.0.0; exit; fi
[ "$*" = 'auth list --standalone --format json' ] || exit 99
[ "$OPENCODE_DB" = "$XDG_DATA_HOME/opencode-v2-home/opencode/opencode.db" ] || exit 97
echo auth >> "$HOME/count"
case "$XDG_DATA_HOME" in
  "$HOME/data")
    /bin/cat "$HOME/response"
    if [ -f "$HOME/login" ]; then
      /bin/mv "$HOME/login" "$HOME/response"
      /bin/mv "$HOME/login.db" "$OPENCODE_DB"
    fi ;;
  "$HOME/other") echo '[]' ;;
  *) exit 98 ;;
esac
`)
	response := filepath.Join(dir, "response")
	const connected = `[{"connections":[{"type":"credential"}]}]`
	write(response, connected)
	now := time.Unix(10000, 0)
	ids := []string{string(domain.HarnessOpenCodeV2)}
	svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness(ids[0], "OpenCode 2", opencodev2.New())})
	svc.readiness.now = func() time.Time { return now }
	svc.readiness.ctx = t.Context()
	check := func(want int, state domain.AgentAuthenticationState, freshness domain.AgentReadinessFreshness) {
		t.Helper()
		calls, err := os.ReadFile(filepath.Join(dir, "count"))
		auth := svc.readiness.Snapshot()[0].Authentication
		if err != nil || bytes.Count(calls, []byte("auth")) != want || auth.State != state || auth.Freshness != freshness {
			t.Fatalf("calls=%q err=%v auth=%+v, want %d %s %s", calls, err, auth, want, state, freshness)
		}
	}
	ensure := func(targets []string, purpose domain.AgentReadinessPurpose) {
		t.Helper()
		if _, err := svc.EnsureReadiness(t.Context(), targets, purpose); err != nil {
			t.Fatal(err)
		}
	}
	installed := svc.readiness.factory
	svc.readiness.factory = func() []agentregistry.HarnessAgent {
		missing := &readinessTestAgent{resolve: func(context.Context) (string, error) {
			return "", ports.ErrAgentBinaryNotFound
		}}
		return []agentregistry.HarnessAgent{readinessHarness(ids[0], "OpenCode 2", missing)}
	}
	<-svc.WarmReadiness()
	if got := svc.readiness.Snapshot()[0]; got.Authentication.ReasonCode != domain.AgentReadinessReasonAuthSkippedNotInstalled {
		t.Fatalf("before install = %+v", got)
	}
	svc.readiness.factory = installed
	svc.InvalidateAgentInstallation(ids[0])
	prepared, resume := make(chan struct{}), make(chan struct{})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	refreshCtx, cancelRefresh := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancelRefresh()
	var samples atomic.Int32
	svc.readiness.storeFingerprint = func(ctx context.Context) string {
		switch samples.Add(1) {
		case 2:
			close(prepared)
			<-resume
		case 3:
			cancel()
		case 4:
			cancelRefresh()
		}
		return opencodev2.AuthStoreFingerprint(ctx)
	}
	rechecked := make(chan error, 1)
	go func() {
		_, err := svc.EnsureReadiness(t.Context(), ids, domain.AgentReadinessPurposeDisplay)
		rechecked <- err
	}()
	select {
	case <-prepared:
	case err := <-rechecked:
		t.Fatalf("install recheck skipped migration: %v", err)
	}
	_, probeErr := svc.Probe(ctx, ids[0])
	_, refreshErr := svc.Refresh(refreshCtx)
	close(resume)
	if err := <-rechecked; err != nil {
		t.Fatal(err)
	}
	svc.readiness.storeFingerprint = opencodev2.AuthStoreFingerprint
	if !errors.Is(probeErr, context.Canceled) {
		t.Fatalf("verify during migration returned %v", probeErr)
	}
	if !errors.Is(refreshErr, context.Canceled) || svc.readiness.Snapshot()[0].Installation.Freshness != domain.AgentReadinessStale {
		t.Fatalf("refresh during migration = %v, snapshot = %+v", refreshErr, svc.readiness.Snapshot())
	}
	check(1, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	for range 9 {
		now = now.Add(6 * time.Minute)
		ensure(nil, domain.AgentReadinessPurposeDisplay)
	}
	check(1, domain.AgentAuthenticationAuthorized, domain.AgentReadinessStale)
	now = now.Add(6 * time.Minute)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(2, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	now = now.Add(5 * time.Minute)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	ensure(ids, domain.AgentReadinessPurposeDisplay)
	check(3, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	now = now.Add(30 * time.Second)
	ensure(ids, domain.AgentReadinessPurposeLaunch)
	ensure(ids, domain.AgentReadinessPurposeLaunch)
	check(4, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)

	write(response, "[]")
	if _, err := svc.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	check(5, domain.AgentAuthenticationUnknown, domain.AgentReadinessFresh)
	if !svc.readiness.entries[ids[0]].nextRetryAt.IsZero() {
		t.Fatal("empty connection list scheduled a retry")
	}
	write(response, connected)
	if _, err := svc.Probe(t.Context(), ids[0]); err != nil {
		t.Fatal(err)
	}
	check(6, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)

	t.Setenv("XDG_DATA_HOME", filepath.Join(dir, "other"))
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(7, domain.AgentAuthenticationUnknown, domain.AgentReadinessFresh)
	t.Setenv("XDG_DATA_HOME", data)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(8, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	login, err := sql.Open("sqlite", filepath.Join(dir, "login.db"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = login.Exec(`
		CREATE TABLE credential (id TEXT, active INTEGER, time_updated INTEGER);
		CREATE TABLE account (id TEXT, time_updated INTEGER);
		CREATE TABLE control_account (active INTEGER, time_updated INTEGER);
		CREATE TABLE account_state (active_account_id TEXT, active_org_id TEXT);
		CREATE TABLE session_message (data TEXT);
		INSERT INTO credential VALUES ('synthetic', 1, 1);`)
	if closeErr := login.Close(); err != nil || closeErr != nil {
		t.Fatalf("prepare login: %v, %v", err, closeErr)
	}
	write(response, "[]")
	write(filepath.Join(dir, "login"), connected)
	write(config, `{"provider":"one"}`)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(9, domain.AgentAuthenticationUnknown, domain.AgentReadinessFresh)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(10, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	db, err := sql.Open("sqlite", filepath.Join(store, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec("PRAGMA journal_mode=WAL"); err != nil {
		t.Fatal(err)
	}
	message := func() {
		t.Helper()
		if _, err := db.Exec("INSERT INTO session_message VALUES ('message')"); err != nil {
			t.Fatal(err)
		}
	}
	for range 37 {
		message()
		now = now.Add(10 * time.Second)
		ensure(nil, domain.AgentReadinessPurposeDisplay)
	}
	check(10, domain.AgentAuthenticationAuthorized, domain.AgentReadinessStale)
	write(response, "[]")
	if _, err := db.Exec("DELETE FROM credential"); err != nil {
		t.Fatal(err)
	}
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(11, domain.AgentAuthenticationUnknown, domain.AgentReadinessFresh)
	write(response, "invalid")
	info, err := os.Stat(config)
	if err != nil {
		t.Fatal(err)
	}
	replacement := config + ".new"
	write(replacement, `{"provider":"two"}`)
	if err := os.Chtimes(replacement, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, config); err != nil {
		t.Fatal(err)
	}
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(12, domain.AgentAuthenticationUnknown, domain.AgentReadinessStale)
	blockConfig := func() {
		t.Helper()
		if err := os.Rename(config, replacement); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(config, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	restoreConfig := func() {
		t.Helper()
		if err := os.Remove(config); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(replacement, config); err != nil {
			t.Fatal(err)
		}
	}
	blockConfig()
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	restoreConfig()
	write(response, connected)
	message()
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(12, domain.AgentAuthenticationUnknown, domain.AgentReadinessStale)
	ensure(ids, domain.AgentReadinessPurposeLaunch)
	check(13, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	probe := func(first, second bool, want ports.AgentAuthStatus) {
		t.Helper()
		reads := 0
		svc.readiness.storeFingerprint = func(ctx context.Context) string {
			reads++
			if (reads == 1 && !first) || (reads == 2 && !second) {
				return ""
			}
			return opencodev2.AuthStoreFingerprint(ctx)
		}
		verified, err := svc.Probe(t.Context(), ids[0])
		svc.readiness.storeFingerprint = opencodev2.AuthStoreFingerprint
		if err != nil || verified.Agent.AuthStatus != want || reads != 2 {
			t.Fatalf("verification = %+v, %v, reads = %d", verified, err, reads)
		}
	}
	write(response, "invalid")
	probe(false, true, ports.AgentAuthStatusUnknown)
	ensure(ids, domain.AgentReadinessPurposeDisplay)
	check(14, domain.AgentAuthenticationAuthorized, domain.AgentReadinessStale)
	probe(true, false, ports.AgentAuthStatusUnknown)
	ensure(ids, domain.AgentReadinessPurposeDisplay)
	check(15, domain.AgentAuthenticationUnknown, domain.AgentReadinessStale)
	probe(false, false, ports.AgentAuthStatusUnknown)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(16, domain.AgentAuthenticationUnknown, domain.AgentReadinessStale)
	if _, err := db.Exec("INSERT INTO credential VALUES ('new', 1, 2)"); err != nil {
		t.Fatal(err)
	}
	write(response, connected)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(17, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	probe(true, false, ports.AgentAuthStatusAuthorized)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(18, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	write(response, "[]")
	now = now.Add(5 * time.Minute)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(19, domain.AgentAuthenticationUnknown, domain.AgentReadinessFresh)
	blockConfig()
	write(response, connected)
	t.Setenv("OPENCODE_CONFIG_CONTENT", "{}")
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(20, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	restoreConfig()
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(20, domain.AgentAuthenticationAuthorized, domain.AgentReadinessFresh)
	write(response, "[]")
	now = now.Add(5 * time.Minute)
	ensure(nil, domain.AgentReadinessPurposeDisplay)
	check(21, domain.AgentAuthenticationUnknown, domain.AgentReadinessFresh)
}

func TestOpenCodeV2AuthRetriesStop(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		a := &readinessTestAgent{}
		a.resolve = func(context.Context) (string, error) {
			if a.resolveCalls.Load() <= 4 {
				return "", errors.New("installation check failed")
			}
			return "/bin/opencode", nil
		}
		a.auth = func(context.Context) (ports.AgentAuthStatus, error) {
			return ports.AgentAuthStatusUnknown, errors.New("command failed")
		}
		c := newReadinessCoordinator(readinessCoordinatorConfig{
			Context: t.Context(),
			Agents:  []agentregistry.HarnessAgent{readinessHarness("opencode-v2", "OpenCode 2", a)},
		})
		<-c.Warm()
		time.Sleep(time.Hour)
		synctest.Wait()
		if got := a.authCalls.Load(); got != 4 {
			t.Fatalf("auth calls = %d, want one failure and three retries after installation recovers", got)
		}
	})
}

func TestOpenCodeV2AuthInvalidationDuringProbe(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		var calls int
		a := &readinessTestAgent{
			resolve: func(context.Context) (string, error) { return "/bin/opencode", nil },
			auth: func(context.Context) (ports.AgentAuthStatus, error) {
				calls++
				if calls == 1 {
					<-release
					return ports.AgentAuthStatusAuthorized, nil
				}
				return ports.AgentAuthStatusUnknown, nil
			},
		}
		c := newReadinessCoordinator(readinessCoordinatorConfig{
			Context: t.Context(),
			Agents:  []agentregistry.HarnessAgent{readinessHarness("opencode-v2", "OpenCode 2", a)},
		})
		warm := c.Warm()
		synctest.Wait()
		ctx, cancel := context.WithCancel(t.Context())
		waiter := make(chan error, 1)
		go func() {
			_, err := c.Ensure(ctx, nil, domain.AgentReadinessPurposeLaunch)
			waiter <- err
		}()
		synctest.Wait()
		cancel()
		if err := <-waiter; !errors.Is(err, context.Canceled) {
			t.Fatalf("waiter returned %v", err)
		}
		t.Setenv("OPENCODE_CONFIG_CONTENT", "{}")
		for range 5 {
			go func() {
				snapshots, err := c.Ensure(t.Context(), nil, domain.AgentReadinessPurposeLaunch)
				if err != nil || snapshots[0].Authentication.State != domain.AgentAuthenticationUnknown ||
					snapshots[0].Authentication.Freshness != domain.AgentReadinessFresh {
					t.Errorf("new account readiness = %+v, %v", snapshots, err)
				}
			}()
		}
		synctest.Wait()
		if calls != 1 {
			t.Fatalf("concurrent probes = %d, want 1", calls)
		}
		close(release)
		<-warm
		synctest.Wait()
		if calls != 2 {
			t.Fatalf("probes = %d, want one per account", calls)
		}
	})
}

func TestOpenCodeV2TimeoutKeepsOnlyTheSameLogin(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		a := &readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/opencode", nil }}
		const timeout ports.AgentAuthStatus = "timeout"
		replies := make(chan ports.AgentAuthStatus, 1)
		a.auth = func(context.Context) (ports.AgentAuthStatus, error) {
			status := <-replies
			if status == timeout {
				return ports.AgentAuthStatusUnknown, context.DeadlineExceeded
			}
			return status, nil
		}
		svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness("opencode-v2", "OpenCode 2", a)})
		c := svc.readiness
		c.ctx = t.Context()
		replies <- ports.AgentAuthStatusAuthorized
		<-svc.WarmReadiness()
		fallback := c.Snapshot()[0]
		fallback.ID = string(domain.HarnessAider)
		time.Sleep(31 * time.Second)
		replies <- timeout
		got, err := c.Ensure(t.Context(), nil, domain.AgentReadinessPurposeLaunch)
		if err != nil {
			t.Fatal(err)
		}
		auth := got[0].Authentication
		if auth.CheckedAt == nil || !auth.CheckedAt.Equal(*fallback.Authentication.CheckedAt) || auth.Freshness != domain.AgentReadinessStale ||
			domain.PreferredInstalledProjectAgent(append(got, fallback)) != domain.HarnessOpenCodeV2 {
			t.Fatalf("timeout lost the previous login: %+v", auth)
		}
		replies <- ports.AgentAuthStatusAuthorized
		time.Sleep(16 * time.Second)
		synctest.Wait()
		if a.authCalls.Load() != 3 || c.Snapshot()[0].Authentication.Freshness != domain.AgentReadinessFresh {
			t.Fatal("authentication did not recover during the display interval")
		}
		const id = "opencode-v2"
		verify := func(reply, want ports.AgentAuthStatus) domain.AgentAuthenticationObservation {
			t.Helper()
			replies <- reply
			verified, err := svc.Probe(t.Context(), id)
			if err != nil || verified.Agent.AuthStatus != want {
				t.Fatalf("verification = %+v, %v, want %s", verified, err, want)
			}
			return c.Snapshot()[0].Authentication
		}
		checked := c.Snapshot()[0].Authentication.CheckedAt
		auth = verify(timeout, ports.AgentAuthStatusUnknown)
		if auth.CheckedAt == nil || !auth.CheckedAt.Equal(*checked) || auth.Freshness != domain.AgentReadinessStale ||
			domain.PreferredInstalledProjectAgent(append(c.Snapshot(), fallback)) != domain.HarnessOpenCodeV2 {
			t.Fatalf("verification lost the previous login: %+v", auth)
		}
		replies <- ports.AgentAuthStatusAuthorized
		launch, err := svc.EnsureAgentReadiness(t.Context(), id, domain.AgentReadinessPurposeLaunch)
		if err != nil || launch.Authentication.Freshness != domain.AgentReadinessFresh {
			t.Fatalf("launch did not retry verification: %+v, %v", launch, err)
		}
		t.Setenv("XDG_DATA_HOME", t.TempDir())
		if auth = verify(timeout, ports.AgentAuthStatusUnknown); auth.State != domain.AgentAuthenticationUnknown || auth.CheckedAt != nil {
			t.Fatalf("timeout reused a different login: %+v", auth)
		}
		verify(ports.AgentAuthStatusAuthorized, ports.AgentAuthStatusAuthorized)
		svc.InvalidateAgentAuthentication(id)
		if auth = verify(timeout, ports.AgentAuthStatusUnknown); auth.State != domain.AgentAuthenticationUnknown || auth.CheckedAt != nil {
			t.Fatalf("timeout reused an invalidated login: %+v", auth)
		}
		verify(ports.AgentAuthStatusAuthorized, ports.AgentAuthStatusAuthorized)
		if auth = verify(ports.AgentAuthStatusUnknown, ports.AgentAuthStatusUnknown); auth.State != domain.AgentAuthenticationUnknown || auth.Freshness != domain.AgentReadinessFresh {
			t.Fatalf("verification retained a signed-out login: %+v", auth)
		}
		config := filepath.Join(t.TempDir(), "config")
		t.Setenv("OPENCODE_CONFIG", config)
		if err := os.Mkdir(config, 0o700); err != nil {
			t.Fatal(err)
		}
		verify(ports.AgentAuthStatusAuthorized, ports.AgentAuthStatusAuthorized)
		if err := os.Remove(config); err != nil {
			t.Fatal(err)
		}
		if auth = verify(timeout, ports.AgentAuthStatusUnknown); auth.CheckedAt != nil || auth.State != domain.AgentAuthenticationUnknown {
			t.Errorf("timeout retained a login without a verified config: %+v", auth)
		}
		c.storeFingerprint = func(context.Context) string { return "" }
		verify(ports.AgentAuthStatusAuthorized, ports.AgentAuthStatusAuthorized)
		c.storeFingerprint = opencodev2.AuthStoreFingerprint
		if auth = verify(timeout, ports.AgentAuthStatusUnknown); auth.CheckedAt != nil || auth.State != domain.AgentAuthenticationUnknown {
			t.Errorf("timeout retained a login without a verified store: %+v", auth)
		}
	})
}

func TestOpenCodeV2DisplayJoinsLaunch(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		a := &readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/opencode", nil }}
		a.auth = func(context.Context) (ports.AgentAuthStatus, error) {
			if a.authCalls.Load() == 1 {
				return ports.AgentAuthStatusAuthorized, nil
			}
			<-release
			return ports.AgentAuthStatusUnknown, nil
		}
		svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness("opencode-v2", "OpenCode 2", a)})
		c := svc.readiness
		c.ctx = t.Context()
		<-c.Warm()
		time.Sleep(10 * time.Minute)
		if _, err := c.EnsureInstallation(t.Context(), nil, domain.AgentReadinessPurposeDisplay); err != nil {
			t.Fatal(err)
		}
		check := func(purpose domain.AgentReadinessPurpose) {
			items, err := c.Ensure(t.Context(), nil, purpose)
			if err != nil || items[0].Authentication.State != domain.AgentAuthenticationUnknown ||
				items[0].Authentication.Freshness != domain.AgentReadinessFresh {
				t.Errorf("%s missed logout: %+v, %v", purpose, items, err)
			}
		}
		go check(domain.AgentReadinessPurposeLaunch)
		synctest.Wait()
		go check(domain.AgentReadinessPurposeDisplay)
		synctest.Wait()
		ctx, cancel := context.WithCancel(t.Context())
		cancelled := make(chan error, 1)
		go func() {
			_, err := svc.Probe(ctx, "opencode-v2")
			cancelled <- err
		}()
		synctest.Wait()
		cancel()
		if err := <-cancelled; !errors.Is(err, context.Canceled) {
			t.Errorf("cancelled Verify returned %v", err)
		}
		close(release)
		synctest.Wait()
		if got := a.authCalls.Load(); got != 2 {
			t.Fatalf("got %d auth checks, want warm-up and one shared check", got)
		}
	})
}

func TestOpenCodeV2VerifyAfterMigration(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		a := &readinessTestAgent{
			resolve: func(context.Context) (string, error) { return "/bin/opencode", nil },
			auth: func(ctx context.Context) (ports.AgentAuthStatus, error) {
				select {
				case <-ctx.Done():
					return ports.AgentAuthStatusUnknown, ctx.Err()
				case <-time.After(35 * time.Second):
					return ports.AgentAuthStatusAuthorized, nil
				}
			},
		}
		svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness("opencode-v2", "OpenCode 2", a)})
		svc.readiness.ctx = t.Context()
		start := time.Now()
		var wait sync.WaitGroup
		for range 2 {
			wait.Go(func() {
				verified, err := svc.Probe(t.Context(), "opencode-v2")
				if err != nil || verified.Agent.AuthStatus != ports.AgentAuthStatusAuthorized {
					t.Errorf("verification after migration = %+v, %v", verified, err)
				}
			})
			synctest.Wait()
		}
		wait.Wait()
		auth := svc.readiness.Snapshot()[0].Authentication
		if a.authCalls.Load() != 1 || auth.AttemptedAt == nil || !auth.AttemptedAt.Equal(start) || auth.CheckedAt == nil || !auth.CheckedAt.Equal(time.Now()) {
			t.Fatalf("got %d checks after migration: %+v", a.authCalls.Load(), auth)
		}
	})
}

func TestOpenCodeV2DelayedDisplay(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		openCode := &readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/opencode", nil }}
		openCode.auth = func(context.Context) (ports.AgentAuthStatus, error) {
			if openCode.authCalls.Load() == 1 {
				return ports.AgentAuthStatusAuthorized, nil
			}
			return ports.AgentAuthStatusUnknown, nil
		}
		slow := &readinessTestAgent{
			resolve: func(context.Context) (string, error) { return "/bin/hermes", nil },
			auth: func(context.Context) (ports.AgentAuthStatus, error) {
				<-release
				return ports.AgentAuthStatusAuthorized, nil
			},
		}
		c := newReadinessCoordinator(readinessCoordinatorConfig{
			Context: t.Context(),
			Agents: []agentregistry.HarnessAgent{
				readinessHarness("opencode-v2", "OpenCode 2", openCode),
				readinessHarness("hermes", "Hermes", slow),
			},
		})
		ids := []string{"opencode-v2"}
		if _, err := c.Ensure(t.Context(), ids, domain.AgentReadinessPurposeDisplay); err != nil {
			t.Fatal(err)
		}
		time.Sleep(6 * time.Minute)
		go func() {
			batch, err := c.Ensure(t.Context(), nil, domain.AgentReadinessPurposeDisplay)
			if err != nil || batch[1].Authentication.ReasonCode != domain.AgentReadinessReasonAuthNoConnections {
				t.Errorf("delayed display missed logout: %+v, %v", batch, err)
			}
		}()
		synctest.Wait()
		if _, err := c.Ensure(t.Context(), ids, domain.AgentReadinessPurposeDisplay); err != nil {
			t.Fatal(err)
		}
		close(release)
		synctest.Wait()
	})
}

func TestOpenCodeV2DisplayWaitsForLateRetry(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	for _, invalidate := range []bool{false, true} {
		t.Run(fmt.Sprintf("invalidate=%t", invalidate), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				hermesDone, retryDone := make(chan struct{}), make(chan struct{})
				openCode := &readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/opencode", nil }}
				openCode.auth = func(context.Context) (ports.AgentAuthStatus, error) {
					if openCode.authCalls.Load() == 1 {
						return ports.AgentAuthStatusUnknown, context.DeadlineExceeded
					}
					<-retryDone
					return ports.AgentAuthStatusUnknown, nil
				}
				slow := &readinessTestAgent{
					resolve: func(context.Context) (string, error) { return "/bin/hermes", nil },
					auth: func(context.Context) (ports.AgentAuthStatus, error) {
						<-hermesDone
						return ports.AgentAuthStatusAuthorized, nil
					},
				}
				c := newReadinessCoordinator(readinessCoordinatorConfig{
					Context: t.Context(), RetryDelays: []time.Duration{time.Second},
					Agents: []agentregistry.HarnessAgent{
						readinessHarness("opencode-v2", "OpenCode 2", openCode),
						readinessHarness("hermes", "Hermes", slow),
					},
				})
				if _, err := c.Ensure(t.Context(), []string{"opencode-v2"}, domain.AgentReadinessPurposeDisplay); err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				cancelled := make(chan error, 1)
				go func() {
					_, err := c.Ensure(ctx, nil, domain.AgentReadinessPurposeDisplay)
					cancelled <- err
				}()
				go func() {
					batch, err := c.Ensure(t.Context(), nil, domain.AgentReadinessPurposeDisplay)
					want := domain.AgentReadinessReasonAuthNoConnections
					if invalidate {
						want = domain.AgentReadinessReasonNotChecked
					}
					if err != nil || batch[1].Authentication.ReasonCode != want {
						t.Errorf("late retry: %+v, %v, want %s", batch, err, want)
					}
				}()
				synctest.Wait()
				time.Sleep(time.Second)
				synctest.Wait()
				close(hermesDone)
				synctest.Wait()
				cancel()
				if err := <-cancelled; !errors.Is(err, context.Canceled) {
					t.Errorf("cancelled batch returned %v", err)
				}
				if _, err := c.Ensure(t.Context(), []string{"hermes"}, domain.AgentReadinessPurposeDisplay); err != nil {
					t.Error(err)
				}
				if invalidate {
					c.Invalidate("opencode-v2", readinessInvalidateAuthentication)
					c.Invalidate("opencode-v2", readinessInvalidateAuthentication)
				}
				close(retryDone)
				synctest.Wait()
				if got := openCode.authCalls.Load(); got != 2 {
					t.Fatalf("got %d probes, want only the first check and its retry", got)
				}
			})
		})
	}
}

func TestOpenCodeV2OlderStoreReadCannotInvalidateLogin(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		a := &readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/opencode", nil }}
		a.auth = func(context.Context) (ports.AgentAuthStatus, error) {
			if a.authCalls.Load() == 1 {
				return ports.AgentAuthStatusAuthorized, nil
			}
			return ports.AgentAuthStatusUnknown, context.DeadlineExceeded
		}
		c := newReadinessCoordinator(readinessCoordinatorConfig{
			Context: t.Context(),
			Agents:  []agentregistry.HarnessAgent{readinessHarness("opencode-v2", "OpenCode 2", a)},
		})
		release := make(chan struct{})
		var reads atomic.Int32
		c.storeFingerprint = func(context.Context) string {
			if reads.Add(1) == 1 {
				<-release
				return "before-login"
			}
			return "after-login"
		}
		check := func() {
			got, err := c.Ensure(t.Context(), nil, domain.AgentReadinessPurposeDisplay)
			if err != nil || got[0].Authentication.State != domain.AgentAuthenticationAuthorized {
				t.Errorf("lost newer login: %+v, %v", got, err)
			}
		}
		go check()
		synctest.Wait()
		check()
		close(release)
		synctest.Wait()
		if a.authCalls.Load() != 1 {
			t.Fatalf("got %d probes, want one", a.authCalls.Load())
		}
	})
}

func TestOpenCodeV2VerifyAfterBackgroundRetry(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	for _, timeout := range []bool{false, true} {
		t.Run(fmt.Sprintf("timeout=%t", timeout), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const id = "opencode-v2"
				release := make(chan struct{})
				a := &readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/opencode", nil }}
				a.auth = func(context.Context) (ports.AgentAuthStatus, error) {
					switch a.authCalls.Load() {
					case 1:
						return ports.AgentAuthStatusUnknown, context.DeadlineExceeded
					case 2:
						<-release
						return ports.AgentAuthStatusUnknown, nil
					default:
						if timeout && a.authCalls.Load() == 3 {
							return ports.AgentAuthStatusUnknown, context.DeadlineExceeded
						}
						return ports.AgentAuthStatusAuthorized, nil
					}
				}
				svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness(id, "OpenCode 2", a)})
				svc.readiness.ctx = t.Context()
				<-svc.WarmReadiness()
				time.Sleep(15 * time.Second)
				synctest.Wait()
				wantStatus, wantReason := ports.AgentAuthStatusAuthorized, domain.AgentReadinessReasonAuthorized
				if timeout {
					wantStatus, wantReason = ports.AgentAuthStatusUnknown, domain.AgentReadinessReasonAuthCheckTimeout
				}
				var wait sync.WaitGroup
				for range 2 {
					wait.Go(func() {
						verified, err := svc.Probe(t.Context(), id)
						if err != nil || verified.Agent.AuthStatus != wantStatus {
							t.Errorf("verify after plugin login = %+v, %v", verified, err)
						}
					})
				}
				synctest.Wait()
				if a.authCalls.Load() != 2 {
					t.Error("verification overlapped the retry")
				}
				close(release)
				wait.Wait()
				got, err := svc.EnsureAgentReadiness(t.Context(), id, domain.AgentReadinessPurposeDisplay)
				if err != nil || got.Authentication.ReasonCode != wantReason || a.authCalls.Load() != 3 {
					t.Fatalf("display after verification = %+v, %v, probes = %d", got, err, a.authCalls.Load())
				}
				if timeout {
					verified, err := svc.Probe(t.Context(), id)
					if err != nil || verified.Agent.AuthStatus != ports.AgentAuthStatusAuthorized || a.authCalls.Load() != 4 {
						t.Fatalf("next verification = %+v, %v, probes = %d", verified, err, a.authCalls.Load())
					}
				}
			})
		})
	}
}

func TestOpenCodeV2VerifyFollowsChangedInputs(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	synctest.Test(t, func(t *testing.T) {
		const id = "opencode-v2"
		old, current := make(chan struct{}), make(chan struct{})
		a := &readinessTestAgent{resolve: func(context.Context) (string, error) { return "/bin/opencode", nil }}
		a.auth = func(context.Context) (ports.AgentAuthStatus, error) {
			if a.authCalls.Load() == 1 {
				<-old
				return ports.AgentAuthStatusUnknown, nil
			}
			<-current
			return ports.AgentAuthStatusAuthorized, nil
		}
		svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness(id, "OpenCode 2", a)})
		svc.readiness.ctx = t.Context()
		var wait sync.WaitGroup
		for range 2 {
			wait.Go(func() {
				verified, err := svc.Probe(t.Context(), id)
				if err != nil || verified.Agent.AuthStatus != ports.AgentAuthStatusAuthorized {
					t.Errorf("verification of replacement = %+v, %v", verified, err)
				}
			})
			synctest.Wait()
		}
		t.Setenv("OPENCODE_CONFIG_CONTENT", "{}")
		wait.Go(func() {
			got, err := svc.EnsureAgentReadiness(t.Context(), id, domain.AgentReadinessPurposeDisplay)
			if err != nil || got.Authentication.State != domain.AgentAuthenticationAuthorized {
				t.Errorf("replacement display = %+v, %v", got, err)
			}
		})
		synctest.Wait()
		close(old)
		synctest.Wait()
		close(current)
		wait.Wait()
		if a.authCalls.Load() != 2 {
			t.Fatalf("got %d probes, want one per config", a.authCalls.Load())
		}
	})
}

func TestProbeLoginAuthenticationRefreshesWithoutSessionHistory(t *testing.T) {
	status := ports.AgentAuthStatusUnauthorized
	a := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/fake/gemini", nil },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return status, nil },
	}
	svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness("gemini", "Gemini", a)})
	svc.sessions = forbiddenCatalogSessionLookup{}
	for i, want := range []domain.AgentAuthenticationState{domain.AgentAuthenticationUnauthorized, domain.AgentAuthenticationAuthorized} {
		auth, err := svc.ProbeLoginAuthentication(t.Context(), "gemini")
		if err != nil || auth.State != want || auth.Freshness != domain.AgentReadinessFresh || a.authCalls.Load() != int32(i+1) {
			t.Fatalf("probe %d = %+v, %v, calls %d", i, auth, err, a.authCalls.Load())
		}
		status = ports.AgentAuthStatusAuthorized
	}
}

func TestSettingsProbeAndDisplayReadCurrentSessionUsage(t *testing.T) {
	a := &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "/fake/gemini", nil },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusAuthorized, nil },
	}
	svc := NewWithAgents([]agentregistry.HarnessAgent{readinessHarness("gemini", "Gemini", a)})
	at := time.Date(2026, 12, 12, 14, 30, 0, 0, time.UTC)
	usage := map[domain.AgentHarness]domain.HarnessSessionUsage{"gemini": {Count: 2, LastUsedAt: at}}
	svc.sessions = fakeSessionUsageLookup{usage: usage}
	probe, err := svc.Probe(t.Context(), "gemini")
	if err != nil || probe.Agent.UsageCount != 2 || probe.Agent.LastUsedAt == nil || !probe.Agent.LastUsedAt.Equal(at) {
		t.Fatalf("probe = %+v, %v", probe, err)
	}
	delete(usage, "gemini")
	display, err := svc.EnsureReadiness(t.Context(), []string{"gemini"}, domain.AgentReadinessPurposeDisplay)
	if err != nil || len(display.Agents) != 1 || display.Agents[0].UsageCount != 0 || display.Agents[0].LastUsedAt != nil {
		t.Fatalf("display after removal = %+v, %v", display, err)
	}
}
