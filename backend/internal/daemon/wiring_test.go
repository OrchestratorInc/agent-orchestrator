package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/freebuff"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runtime/runtimeselect"
	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systeminstall"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type wiringReadinessProvider struct {
	snapshot domain.AgentReadinessSnapshot
	err      error
	agentID  string
	purpose  domain.AgentReadinessPurpose
}

func (p *wiringReadinessProvider) EnsureAgentReadiness(_ context.Context, agentID string, purpose domain.AgentReadinessPurpose) (domain.AgentReadinessSnapshot, error) {
	p.agentID = agentID
	p.purpose = purpose
	return p.snapshot, p.err
}
func (*wiringReadinessProvider) InvalidateAgentInstallation(string)   {}
func (*wiringReadinessProvider) InvalidateAgentAuthentication(string) {}
func (*wiringReadinessProvider) RecheckAgent(string)                  {}

func TestReviewerAgentAuthUsesLaunchReadinessAndPreservesStrictStates(t *testing.T) {
	for _, test := range []struct {
		name  string
		state domain.AgentAuthenticationState
		want  ports.AgentAuthStatus
	}{
		{name: "authorized", state: domain.AgentAuthenticationAuthorized, want: ports.AgentAuthStatusAuthorized},
		{name: "configured", state: domain.AgentAuthenticationConfigured, want: ports.AgentAuthStatusConfigured},
		{name: "not applicable", state: domain.AgentAuthenticationNotApplicable, want: ports.AgentAuthStatusAuthorized},
		{name: "unauthorized", state: domain.AgentAuthenticationUnauthorized, want: ports.AgentAuthStatusUnauthorized},
		{name: "unknown", state: domain.AgentAuthenticationUnknown, want: ports.AgentAuthStatusUnknown},
	} {
		t.Run(test.name, func(t *testing.T) {
			provider := &wiringReadinessProvider{snapshot: domain.AgentReadinessSnapshot{
				Authentication: domain.AgentAuthenticationObservation{State: test.state},
			}}
			got, supported, err := (reviewerAgentAuth{readiness: provider}).AuthStatus(context.Background(), domain.ReviewerCodex)
			if err != nil || !supported || got != test.want {
				t.Fatalf("AuthStatus() = (%q, %v, %v), want (%q, true, nil)", got, supported, err, test.want)
			}
			if provider.agentID != "codex" || provider.purpose != domain.AgentReadinessPurposeLaunch {
				t.Fatalf("readiness request = (%q, %q)", provider.agentID, provider.purpose)
			}
		})
	}
}

func TestInstalledAgentHarnessMapsManagedHarnessInstalls(t *testing.T) {
	for _, test := range []struct {
		target  systeminstall.Target
		harness string
		ok      bool
	}{
		{target: systeminstall.TargetClaude, harness: "claude-code", ok: true},
		{target: systeminstall.TargetClaudeCode, harness: "claude-code", ok: true},
		{target: systeminstall.TargetCodex, harness: "codex", ok: true},
		{target: systeminstall.TargetOpencode, harness: "opencode", ok: true},
		{target: systeminstall.TargetCopilot, harness: "copilot", ok: true},
		{target: systeminstall.TargetKiro, harness: "kiro", ok: true},
		{target: systeminstall.TargetPi, harness: "pi", ok: true},
		{target: systeminstall.TargetVibe, harness: "vibe", ok: true},
		{target: systeminstall.TargetGH},
	} {
		got, ok := installedAgentHarness(test.target)
		if got != test.harness || ok != test.ok {
			t.Errorf("installedAgentHarness(%q) = (%q, %v), want (%q, %v)", test.target, got, ok, test.harness, test.ok)
		}
	}
}

type cachedBinaryAgent struct {
	ports.Agent
	invalidated int
}

func (a *cachedBinaryAgent) InvalidateBinaryResolution() { a.invalidated++ }

type cachedBinaryAgents map[domain.AgentHarness]ports.Agent

func (a cachedBinaryAgents) Agent(harness domain.AgentHarness) (ports.Agent, bool) {
	agent, ok := a[harness]
	return agent, ok
}

type installationInvalidations struct {
	wiringReadinessProvider
	harnesses []string
}

func (p *installationInvalidations) InvalidateAgentInstallation(harness string) {
	p.harnesses = append(p.harnesses, harness)
}

// Launches, Chat drivers and model discovery each hold their own plugins: an
// install that clears only the agent service's cache leaves them on the old binary.
func TestInvalidateHarnessBinaryClearsEveryCache(t *testing.T) {
	launch := &cachedBinaryAgent{}
	models := &cachedBinaryAgent{}
	readiness := &installationInvalidations{}

	invalidateHarnessBinary(readiness, "pi",
		resolverBinaryCache{agents: cachedBinaryAgents{"pi": launch}},
		pluginBinaryCache{harness: domain.HarnessCodex, plugin: models},
	)
	if launch.invalidated != 1 {
		t.Fatalf("launch adapter invalidations = %d, want 1", launch.invalidated)
	}
	if models.invalidated != 0 {
		t.Fatalf("another harness's plugin was invalidated %d times", models.invalidated)
	}
	if len(readiness.harnesses) != 1 || readiness.harnesses[0] != "pi" {
		t.Fatalf("service invalidations = %v, want [pi]", readiness.harnesses)
	}

	invalidateHarnessBinary(readiness, "codex", pluginBinaryCache{harness: domain.HarnessCodex, plugin: models})
	if models.invalidated != 1 {
		t.Fatalf("model discovery plugin invalidations = %d, want 1", models.invalidated)
	}
}

// TestWiring_WriteFlowsToBroadcaster exercises the real boot path end to end:
// a lifecycle write -> sqlite -> DB trigger -> change_log -> CDC poller ->
// broadcaster, through the same cdc.Source implementation the daemon uses.
func TestWiring_WriteFlowsToBroadcaster(t *testing.T) {
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	lcm := lifecycle.New(store, nil)

	bcast := cdc.NewBroadcaster()
	poller := cdc.NewPoller(store, bcast, cdc.PollerConfig{})
	if err := poller.SeekToHead(ctx); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var got []cdc.Event
	bcast.Subscribe(func(e cdc.Event) { mu.Lock(); got = append(got, e); mu.Unlock() })

	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: "/repo/mer"}); err != nil {
		t.Fatal(err)
	}
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "mer", Kind: domain.KindWorker,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
	})
	if err != nil {
		t.Fatal(err)
	}
	// A real transition through the engine, which writes the row and fires the
	// activity_state/is_terminated CDC trigger.
	if err := lcm.ApplyActivitySignal(ctx, rec.ID, ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: time.Now()}); err != nil {
		t.Fatal(err)
	}

	if err := poller.Poll(ctx); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	var sawSession bool
	for _, e := range got {
		if e.SessionID == string(rec.ID) {
			sawSession = true
		}
	}
	if !sawSession {
		t.Fatalf("expected a change_log event for %s to reach the broadcaster, got %d events", rec.ID, len(got))
	}
}

// TestWiring_AgentResolverResolvesRealAdapters asserts buildAgentResolver wires a
// real registry-backed per-session resolver: each harness resolves to the
// matching registered adapter, while empty and unknown harnesses miss.
func TestWiring_AgentResolverResolvesRealAdapters(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	resolver, err := buildAgentResolver("", log) // empty default → claude-code
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		harness domain.AgentHarness
		wantID  string
	}{
		{domain.HarnessClaudeCode, "claude-code"},
		{domain.HarnessCodex, "codex"},
		{domain.HarnessOpenCode, "opencode"},
		{domain.HarnessGrok, "grok"},
		{domain.HarnessCursor, "cursor"},
		{domain.HarnessQwen, "qwen"},
		{domain.HarnessCopilot, "copilot"},
		{domain.HarnessKimi, "kimi"},
		{domain.HarnessMuse, "muse"},
		{domain.HarnessDroid, "droid"},
		{domain.HarnessAmp, "amp"},
		{domain.HarnessAgy, "agy"},
		{domain.HarnessCrush, "crush"},
		{domain.HarnessAider, "aider"},
		{domain.HarnessGoose, "goose"},
		{domain.HarnessAuggie, "auggie"},
		{domain.HarnessContinue, "continue"},
		{domain.HarnessDevin, "devin"},
		{domain.HarnessCline, "cline"},
		{domain.HarnessKiro, "kiro"},
		{domain.HarnessKilocode, "kilocode"},
		{domain.HarnessVibe, "vibe"},
		{domain.HarnessPi, "pi"},
		{domain.HarnessPrimeAgent, "prime-agent"},
		{domain.HarnessAutohand, "autohand"},
		{domain.HarnessFX, "fx"},
		{domain.HarnessUnreal, "unreal-agent"},
		{domain.HarnessCommandCode, "command-code"},
		{domain.HarnessOpenInterpreter, "open-interpreter"},
		{domain.HarnessMemcode, "memcode"},
		{domain.HarnessStakpak, "stakpak"},
		{domain.HarnessPerplexity, "perplexity"},
		{domain.HarnessFreebuff, "freebuff"},
	} {
		agent, ok := resolver.Agent(tc.harness)
		if !ok {
			t.Fatalf("resolver has no agent for harness %q", tc.harness)
		}
		described, ok := agent.(adapters.Adapter)
		if !ok {
			t.Fatalf("agent for harness %q is %T, not a registered adapters.Adapter", tc.harness, agent)
		}
		if got := described.Manifest().ID; got != tc.wantID {
			t.Fatalf("harness %q resolved to adapter %q, want %q", tc.harness, got, tc.wantID)
		}
	}
	if _, ok := resolver.Agent("definitely-not-an-agent"); ok {
		t.Fatal("unknown harness resolved to an agent; want a miss")
	}
	if _, ok := resolver.Agent(""); ok {
		t.Fatal("empty harness resolved to an agent; want a miss")
	}
}

// TestWiring_ActiveTurnSteeringComesFromAdapters asserts the active-turn
// steering policy lifecycle consumes is resolved from the agent adapters
// (ports.ActiveTurnSteerer) rather than from any harness knowledge baked into
// the shared domain package. A harness whose adapter does not declare the
// capability — and an unresolvable one — must answer false, so an unknown
// harness is never written to mid-turn.
func TestWiring_ActiveTurnSteeringComesFromAdapters(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	agents, err := buildAgentResolver(config.DefaultAgent, log)
	if err != nil {
		t.Fatal(err)
	}
	steers := activeTurnSteering(agents)

	if !steers(domain.HarnessCodex) {
		t.Error("codex declares SteersActiveTurn; want true from the adapter-backed policy")
	}
	if !steers(domain.HarnessPrimeAgent) {
		t.Error("prime-agent declares SteersActiveTurn; want true from the adapter-backed policy")
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessAider, "definitely-not-an-agent", ""} {
		if steers(harness) {
			t.Errorf("harness %q must not be steerable mid-turn", harness)
		}
	}
	if activeTurnSteering(nil)(domain.HarnessCodex) {
		t.Error("a nil resolver must answer false, not steer")
	}
}

func TestWiring_StartupSignalGateComesFromAdapters(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	agents, err := buildAgentResolver(config.DefaultAgent, log)
	if err != nil {
		t.Fatal(err)
	}
	gates := startupSignalGatesInput(agents)

	if !gates(domain.HarnessCursor) {
		t.Error("cursor declares startup-ready signaling; want its TUI input gated")
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessAider, domain.HarnessOMP, "definitely-not-an-agent", ""} {
		if gates(harness) {
			t.Errorf("harness %q must not require a startup signal", harness)
		}
	}
	if startupSignalGatesInput(nil)(domain.HarnessCursor) {
		t.Error("a nil resolver must leave startup input ungated")
	}
}

// TestWiring_UrgentNudgeGateComesFromAdapters asserts the urgent merge-conflict
// nudge is fail-closed at a waiting_input prompt: it is only safe on a harness
// that reports a permission dialog AS blocked (ports.BlockedActivitySignaler),
// so a waiting_input prompt there is a genuine idle composer rather than a
// masked permission decision. Codex, Droid, and the shared-hook harnesses all
// fold permission prompts into waiting_input and must stay suppressed; only
// blocked-signalling adapters (claude-code, kimchi) open the boundary.
func TestWiring_UrgentNudgeGateComesFromAdapters(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	agents, err := buildAgentResolver(config.DefaultAgent, log)
	if err != nil {
		t.Fatal(err)
	}
	safe := urgentNudgeWaitingInputSafe(agents)

	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessKimchi} {
		if !safe(harness) {
			t.Errorf("harness %q reports permission dialogs as blocked; urgent nudge must be allowed at waiting_input", harness)
		}
	}
	// Codex maps permission-request to waiting_input; Droid folds both permission
	// decisions and idle notifications into waiting_input; Goose/Devin ride the
	// shared name-only StandardDeriveActivityState with no blocked signal. All
	// must keep urgent delivery suppressed at a waiting_input prompt.
	for _, harness := range []domain.AgentHarness{
		domain.HarnessCodex, domain.HarnessDroid, domain.HarnessGoose, domain.HarnessDevin,
		"definitely-not-an-agent", "",
	} {
		if safe(harness) {
			t.Errorf("harness %q cannot distinguish a masked permission prompt from an idle composer; urgent nudge must stay fail-closed", harness)
		}
	}
	if urgentNudgeWaitingInputSafe(nil)(domain.HarnessClaudeCode) {
		t.Error("a nil resolver must fail closed, not open the waiting_input boundary")
	}
}

// TestWiring_StartSessionBuildsSessionService asserts the daemon's startSession
// constructs a real controller-facing session service end to end (resolver +
// gitworktree workspace + session manager over the shared store/LCM), which is
// what gets mounted at httpd APIDeps.Sessions.
func TestWiring_StartSessionBuildsSessionService(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	lcm := lifecycle.New(store, nil)
	cfg := config.Config{DataDir: t.TempDir()}

	rt := runtimeselect.New(cfg.RunFilePath)
	messenger := newSessionMessenger(store, rt, log)
	agents, err := buildAgentResolver(config.DefaultAgent, log)
	if err != nil {
		t.Fatalf("buildAgentResolver: %v", err)
	}
	svc, reviewSvc, lc, err := startSession(context.Background(), cfg, nil, rt, store, lcm, nil, messenger, telemetryadapter.NoopSink{}, nil, agents, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, log)
	if err != nil {
		t.Fatalf("startSession: %v", err)
	}
	if svc == nil {
		t.Fatal("startSession returned nil session service")
	}
	if reviewSvc == nil {
		t.Fatal("startSession returned nil review service")
	}
	if lc == nil {
		t.Fatal("startSession returned nil session lifecycle")
	}
}

func TestWiring_StartSessionSpawnsScratchWithoutGitRepo(t *testing.T) {
	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	binDir := t.TempDir()
	writeFakeExecutable(t, filepath.Join(binDir, "claude"))
	writeFakeExecutable(t, filepath.Join(binDir, "claude.cmd"))
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)

	dataDir := t.TempDir()
	scratchPath := filepath.Join(dataDir, "scratch", "default")
	if err := os.MkdirAll(scratchPath, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertProject(ctx, domain.ProjectRecord{
		ID:           "scratch",
		Path:         scratchPath,
		Kind:         domain.ProjectKindScratch,
		RegisteredAt: time.Now(),
		Config: domain.ProjectConfig{
			Worker:       domain.RoleOverride{Harness: domain.HarnessClaudeCode},
			Orchestrator: domain.RoleOverride{Harness: domain.HarnessClaudeCode},
		},
	}); err != nil {
		t.Fatalf("UpsertProject: %v", err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	lcm := lifecycle.New(store, nil)
	runtime := &selectableRuntime{}
	cfg := config.Config{DataDir: dataDir, Agent: string(domain.HarnessClaudeCode)}
	messenger := newSessionMessenger(store, runtime, log)
	agents, err := buildAgentResolver(string(domain.HarnessClaudeCode), log)
	if err != nil {
		t.Fatalf("buildAgentResolver: %v", err)
	}
	svc, _, _, err := startSession(context.Background(), cfg, nil, runtime, store, lcm, nil, messenger, telemetryadapter.NoopSink{}, nil, agents, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, log)
	if err != nil {
		t.Fatalf("startSession: %v", err)
	}

	session, _, _, err := svc.Spawn(ctx, ports.SpawnConfig{ProjectID: "scratch", Kind: domain.KindWorker, Prompt: "try scratch"})
	if err != nil {
		t.Fatalf("Spawn scratch: %v", err)
	}
	if session.Metadata.Branch != "" {
		t.Fatalf("scratch branch = %q, want empty", session.Metadata.Branch)
	}
	wantWorkspace := filepath.Join(dataDir, "worktrees", "scratch", "workers", string(session.ID))
	physicalWorkspace, err := filepath.EvalSymlinks(wantWorkspace)
	if err != nil {
		t.Fatalf("resolve scratch workspace %q: %v", wantWorkspace, err)
	}
	if runtime.lastCfg.WorkspacePath != physicalWorkspace {
		t.Fatalf("runtime workspace = %q, want %q", runtime.lastCfg.WorkspacePath, physicalWorkspace)
	}
	if _, err := os.Stat(wantWorkspace); err != nil {
		t.Fatalf("scratch workspace not created at %q: %v", wantWorkspace, err)
	}
}

// TestStartSession_SpawnDoesNotPanicWhenNoTrackerToken is a regression test for
// issue #2685: when no tracker credentials are configured, the session service
// must tolerate a true-nil ports.Tracker so Spawn's issue-context guard fires
// instead of dereferencing a typed-nil *github.Tracker. The pre-fix wiring
// assigned the typed-nil return of newGitHubTracker directly, and
// `ao spawn --issue` panicked on the first lookup. The multi-tracker is now
// built once in Run and passed in (see newMultiTracker); this test exercises
// the service-side nil-guard directly.
func TestStartSession_SpawnDoesNotPanicWhenNoTrackerToken(t *testing.T) {
	t.Setenv("AO_GITHUB_TOKEN", "")
	t.Setenv("GITHUB_TOKEN", "")

	ctx := context.Background()
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: "/repo/mer", RepoOriginURL: "https://github.com/acme/repo", RegisteredAt: time.Now()}); err != nil {
		t.Fatalf("UpsertProject: %v", err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	lcm := lifecycle.New(store, nil)
	cfg := config.Config{DataDir: t.TempDir()}
	rt := runtimeselect.New(cfg.RunFilePath)
	messenger := newSessionMessenger(store, rt, log)
	agents, agentsErr := buildAgentResolver(config.DefaultAgent, log)
	if agentsErr != nil {
		t.Fatalf("buildAgentResolver: %v", agentsErr)
	}
	svc, _, _, err := startSession(context.Background(), cfg, nil, rt, store, lcm, nil, messenger, telemetryadapter.NoopSink{}, nil, agents, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, log)
	if err != nil {
		t.Fatalf("startSession: %v", err)
	}

	// Spawn reaches withIssueContext (and the tracker guard) before the manager
	// tries to materialize a workspace. The manager may return an error from the
	// no-op runtime, but it must not panic — that is the regression.
	_, _, _, _ = svc.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, IssueID: "107"})
}

// TestStartTrackerIntake_RunsEvenWithoutEnabledProjects is a regression test:
// startTrackerIntake used to scan projects once at call time and skip starting
// the observer loop entirely when none had intake enabled yet. Poll() itself
// already re-reads project config on every tick, so a project enabling
// intake after daemon boot was silently never picked up until a restart. With
// the AO_TRACKER_INTAKE gate on, the loop must still always start; Poll is what
// decides whether there's work to do.
func TestStartTrackerIntake_RunsEvenWithoutEnabledProjects(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	lcm := lifecycle.New(store, nil)
	cfg := config.Config{DataDir: t.TempDir()}
	rt := runtimeselect.New(cfg.RunFilePath)
	messenger := newSessionMessenger(store, rt, log)
	agents, agentsErr := buildAgentResolver(config.DefaultAgent, log)
	if agentsErr != nil {
		t.Fatalf("buildAgentResolver: %v", agentsErr)
	}
	svc, _, _, err := startSession(context.Background(), cfg, nil, rt, store, lcm, nil, messenger, telemetryadapter.NoopSink{}, nil, agents, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, log)
	if err != nil {
		t.Fatalf("startSession: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := startTrackerIntake(ctx, config.Config{TrackerIntake: true}, store, svc, newMultiTracker(config.GitLabConfig{}, log), log)

	select {
	case <-done:
		t.Fatal("startTrackerIntake returned an already-closed channel; observer loop did not start")
	case <-time.After(20 * time.Millisecond):
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("observer did not stop after context cancellation")
	}
}

func TestStartTrackerIntake_GatedOff(t *testing.T) {
	enabled := domain.TrackerIntakeConfig{Enabled: true, Assignee: "octocat"}
	tests := []struct {
		name      string
		intake    []domain.TrackerIntakeConfig
		wantLevel string
		wantAttr  string
	}{
		{"no stranded project informs", []domain.TrackerIntakeConfig{{}}, "level=INFO", ""},
		{"one stranded project warns", []domain.TrackerIntakeConfig{{}, enabled}, "level=WARN", "projectsWithIntakeEnabled=1"},
		{"count reflects every stranded project", []domain.TrackerIntakeConfig{enabled, enabled, {}}, "level=WARN", "projectsWithIntakeEnabled=2"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			store, err := sqlitetest.Open(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = store.Close() })

			ctx := context.Background()
			for i, intake := range tc.intake {
				id := fmt.Sprintf("mer-%d", i)
				if err := store.UpsertProject(ctx, domain.ProjectRecord{
					ID:            id,
					Path:          "/repo/" + id,
					RepoOriginURL: "https://github.com/acme/repo",
					RegisteredAt:  time.Now(),
					Config:        domain.ProjectConfig{TrackerIntake: intake},
				}); err != nil {
					t.Fatalf("UpsertProject %s: %v", id, err)
				}
			}

			var logs strings.Builder
			logger := slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))

			if done := startTrackerIntake(ctx, config.Config{}, store, nil, nil, logger); done != nil {
				t.Fatal("startTrackerIntake returned a non-nil channel while gated off")
			}

			out := logs.String()
			if !strings.Contains(out, tc.wantLevel) {
				t.Errorf("want %s in gated-off log, got:\n%s", tc.wantLevel, out)
			}
			if tc.wantAttr == "" {
				if strings.Contains(out, "projectsWithIntakeEnabled") {
					t.Errorf("gated-off log reported a stranded count with none stranded:\n%s", out)
				}
			} else if !strings.Contains(out, tc.wantAttr) {
				t.Errorf("want %s in gated-off log, got:\n%s", tc.wantAttr, out)
			}
		})
	}
}

func TestGhTokenSourcePrefersAOGitHubToken(t *testing.T) {
	t.Setenv("AO_GITHUB_TOKEN", "ao-token")
	t.Setenv("GITHUB_TOKEN", "github-token")
	token, err := (&ghTokenSource{}).Token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if token != "ao-token" {
		t.Fatalf("token = %q, want AO_GITHUB_TOKEN", token)
	}
}

func TestGhTokenSourceFallsBackToGITHUBToken(t *testing.T) {
	t.Setenv("AO_GITHUB_TOKEN", "")
	t.Setenv("GITHUB_TOKEN", "github-token")
	token, err := (&ghTokenSource{}).Token(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if token != "github-token" {
		t.Fatalf("token = %q, want GITHUB_TOKEN", token)
	}
}

type captureRuntimeSender struct {
	handle  ports.RuntimeHandle
	message string
}

func (c *captureRuntimeSender) SendMessage(_ context.Context, handle ports.RuntimeHandle, message string) error {
	c.handle = handle
	c.message = message
	return nil
}

// TestWiring_SessionMessengerSendsToRuntimePane asserts the daemon wires ao
// send to the live runtime pane and resolves the handle from the shared store.
func TestWiring_SessionMessengerSendsToRuntimePane(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	runtime := &captureRuntimeSender{}
	messenger := newSessionMessenger(store, runtime, nil)

	ctx := context.Background()
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: "/repo/p", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "p", Kind: domain.KindWorker,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
		Metadata: domain.SessionMetadata{RuntimeHandleID: "ao-1/terminal_0"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := messenger.Send(ctx, rec.ID, "hello agent"); err != nil {
		t.Fatalf("messenger.Send: %v", err)
	}
	if runtime.handle.ID != "ao-1/terminal_0" {
		t.Fatalf("handle = %q, want ao-1/terminal_0", runtime.handle.ID)
	}
	if runtime.message != "hello agent" {
		t.Fatalf("message = %q, want hello agent", runtime.message)
	}
}

func TestWiring_SessionMessengerWrapsLookupErrors(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	messenger := newSessionMessenger(store, &captureRuntimeSender{}, nil)
	err = messenger.Send(context.Background(), "missing", "hello")
	if !errors.Is(err, sessionmanager.ErrNotFound) {
		t.Fatalf("missing session should wrap ErrNotFound, got %v", err)
	}
}

func TestWiring_SessionMessengerRequiresRuntimeHandle(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	ctx := context.Background()
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: "/repo/p", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "p", Kind: domain.KindWorker,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
	})
	if err != nil {
		t.Fatal(err)
	}
	messenger := newSessionMessenger(store, &captureRuntimeSender{}, nil)
	err = messenger.Send(ctx, rec.ID, "hello")
	if !errors.Is(err, sessionmanager.ErrIncompleteHandle) {
		t.Fatalf("missing runtime handle should wrap ErrIncompleteHandle, got %v", err)
	}
}

func TestWiring_SessionMessengerRejectsTerminatedSession(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	ctx := context.Background()
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: "/repo/p", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "p", Kind: domain.KindWorker,
		IsTerminated: true,
		Activity:     domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
		Metadata:     domain.SessionMetadata{RuntimeHandleID: "ao-1/terminal_0"},
	})
	if err != nil {
		t.Fatal(err)
	}
	runtime := &captureRuntimeSender{}
	messenger := newSessionMessenger(store, runtime, nil)
	err = messenger.Send(ctx, rec.ID, "hello")
	if !errors.Is(err, sessionmanager.ErrTerminated) {
		t.Fatalf("terminated session should wrap ErrTerminated, got %v", err)
	}
	if runtime.handle.ID != "" || runtime.message != "" {
		t.Fatalf("runtime should not be called for terminated sessions, got handle=%q message=%q", runtime.handle.ID, runtime.message)
	}
}

type captureMessenger struct {
	msgs   []capturedMessage
	target ports.AgentMessenger
}

type capturedMessage struct {
	id  domain.SessionID
	msg string
}

func (c *captureMessenger) Send(ctx context.Context, id domain.SessionID, msg string) error {
	c.msgs = append(c.msgs, capturedMessage{id: id, msg: msg})
	if c.target != nil {
		return c.target.Send(ctx, id, msg)
	}
	return nil
}

// TestWiring_StartLifecycleThreadsMessengerIntoLCM asserts startLifecycle
// constructs the LCM with a real messenger by driving an SCM observation
// through the wired stack and checking the messenger receives the CI-failure
// nudge — a nil messenger here would silently drop the send inside sendOnce.
func TestWiring_StartLifecycleThreadsMessengerIntoLCM(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	// Cancel must run BEFORE Stop so the reaper goroutine's ctx.Done() fires;
	// Stop is a no-op otherwise. Cleanup is LIFO, so register Stop first.
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: "/repo/p", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID:           "p",
		Kind:                domain.KindWorker,
		Activity:            domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
		AutoInjectCI:        true,
		AutoInjectConflicts: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	messenger := &captureMessenger{}
	stack := startLifecycle(ctx, t.TempDir(), store, runtimeselect.New(filepath.Join(t.TempDir(), "running.json")), messenger, nil, nil, nil, nil, log, nil)
	t.Cleanup(stack.Stop)
	t.Cleanup(cancel)

	obs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "c1"},
		CI: ports.SCMCIObservation{
			Summary:      string(domain.CIFailing),
			HeadSHA:      "c1",
			FailedChecks: []ports.SCMCheckObservation{{Name: "build", Status: string(domain.PRCheckFailed), LogTail: "boom"}},
		},
	}
	if err := store.WriteSCMObservation(ctx, domain.PullRequest{
		URL:       obs.PR.URL,
		SessionID: rec.ID,
		Number:    obs.PR.Number,
		HeadSHA:   obs.PR.HeadSHA,
		UpdatedAt: time.Now(),
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatalf("persist PR before lifecycle: %v", err)
	}
	if err := stack.LCM.ApplySCMObservation(ctx, rec.ID, obs); err != nil {
		t.Fatalf("ApplySCMObservation: %v", err)
	}
	if len(messenger.msgs) != 1 {
		t.Fatalf("want one nudge to flow through the wired messenger, got %d", len(messenger.msgs))
	}
	if messenger.msgs[0].id != rec.ID {
		t.Fatalf("nudge sent to %q, want %q", messenger.msgs[0].id, rec.ID)
	}
}

func TestWiring_FreebuffLifecycleNudgeUsesOneNativePaste(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: "/repo/p", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "p", Kind: domain.KindWorker, Harness: domain.HarnessFreebuff, Mode: domain.SessionModeTUI,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()}, AutoInjectCI: true, AutoInjectConflicts: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	agents := cachedBinaryAgents{domain.HarnessFreebuff: freebuff.New()}
	raw := &captureMessenger{}
	routed := newModeAwareMessenger()
	semantic := &captureMessenger{target: routed}
	stack := startLifecycle(ctx, t.TempDir(), store, runtimeselect.New(filepath.Join(t.TempDir(), "running.json")), semantic, nil, nil, nil, agents, log, nil)
	t.Cleanup(stack.Stop)
	t.Cleanup(cancel)
	mgr := sessionmanager.New(sessionmanager.Deps{
		Store: store, Messenger: raw, Agents: agents, Logger: log,
		NewLaunchID: func() string { return "lifecycle-nudge" },
	})
	routed.Bind(sessionLifecycleMessenger{mgr})

	const tail = "START_6553\nA harmless failing check with 中文 and 🚀.\nEND_6553"
	obs := ports.SCMObservation{
		Fetched: true,
		PR:      ports.SCMPRObservation{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "c1"},
		CI: ports.SCMCIObservation{
			Summary: string(domain.CIFailing), HeadSHA: "c1",
			FailedChecks: []ports.SCMCheckObservation{{Name: "build", Status: string(domain.PRCheckFailed), LogTail: tail}},
		},
	}
	if err := store.WriteSCMObservation(ctx, domain.PullRequest{
		URL: obs.PR.URL, SessionID: rec.ID, Number: 1, HeadSHA: "c1", UpdatedAt: time.Now(),
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := stack.LCM.ApplySCMObservation(ctx, rec.ID, obs); err != nil {
		t.Fatalf("ApplySCMObservation: %v", err)
	}
	if len(semantic.msgs) != 1 || len(raw.msgs) != 1 {
		t.Fatalf("semantic/raw deliveries = %d/%d, want one each", len(semantic.msgs), len(raw.msgs))
	}
	if semantic.msgs[0].id != rec.ID || raw.msgs[0].id != rec.ID {
		t.Fatal("lifecycle nudge reached another session")
	}
	if !strings.Contains(semantic.msgs[0].msg, tail) || strings.ContainsRune(semantic.msgs[0].msg, '\x1b') {
		t.Fatal("outer lifecycle guard changed the multiline semantic nudge")
	}
	got := raw.msgs[0].msg
	if !strings.HasPrefix(got, "\x1b[200~<ao-session-delivery ") || !strings.HasSuffix(got, "\x1b[201~") ||
		strings.Count(got, "\x1b") != 2 || !strings.Contains(got, semantic.msgs[0].msg) {
		t.Fatalf("lifecycle nudge did not retain its complete semantic body inside exactly one native paste: %q", got)
	}
}

// TestWiring_MergeConflictNudgeReArmsAfterConflictClears is the end-to-end
// counterpart to the lifecycle unit tests for #4528, over the real sqlite store
// the daemon runs on: it drives the SCM observer's entrypoint
// (ApplySCMObservation) through the full mergeable → conflicting → mergeable →
// conflicting cycle and asserts the second conflict notifies again. The
// dedup signature is persisted in pr.last_nudge_signature, so a fake store
// cannot prove the round trip actually survives the real column.
func TestWiring_MergeConflictNudgeReArmsAfterConflictClears(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "p", Path: "/repo/p", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	rec, err := store.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "p",
		Kind:      domain.KindWorker,
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
		// Spawned sessions start with automatic merge-conflict fixing on.
		AutoInjectConflicts: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	const prURL = "https://github.com/o/r/pull/1"
	if err := store.WriteSCMObservation(ctx, domain.PullRequest{
		URL:       prURL,
		SessionID: rec.ID,
		Number:    1,
		UpdatedAt: time.Now(),
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatalf("persist PR before lifecycle: %v", err)
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	messenger := &captureMessenger{}
	stack := startLifecycle(ctx, t.TempDir(), store, runtimeselect.New(filepath.Join(t.TempDir(), "running.json")), messenger, nil, nil, nil, nil, log, nil)
	t.Cleanup(stack.Stop)
	t.Cleanup(cancel)

	observe := func(state domain.Mergeability, providerMergeable, providerMergeState string) {
		t.Helper()
		if err := stack.LCM.ApplySCMObservation(ctx, rec.ID, ports.SCMObservation{
			Fetched: true,
			PR: ports.SCMPRObservation{
				URL:                      prURL,
				Number:                   1,
				ProviderMergeable:        providerMergeable,
				ProviderMergeStateStatus: providerMergeState,
			},
			Mergeability: ports.SCMMergeabilityObservation{State: string(state), Conflict: state == domain.MergeConflicting},
		}); err != nil {
			t.Fatalf("ApplySCMObservation(%s): %v", state, err)
		}
	}

	observe(domain.MergeMergeable, "", "")
	observe(domain.MergeConflicting, "CONFLICTING", "DIRTY")
	if len(messenger.msgs) != 1 {
		t.Fatalf("first conflict should nudge once, got %d: %v", len(messenger.msgs), messenger.msgs)
	}
	observe(domain.MergeConflicting, "CONFLICTING", "DIRTY")
	if len(messenger.msgs) != 1 {
		t.Fatalf("an unchanged conflict must stay deduplicated, got %d: %v", len(messenger.msgs), messenger.msgs)
	}
	observe(domain.MergeMergeable, "", "")
	observe(domain.MergeConflicting, "CONFLICTING", "DIRTY")
	if len(messenger.msgs) != 2 {
		t.Fatalf("a conflict returning after the PR went mergeable should nudge again, got %d: %v", len(messenger.msgs), messenger.msgs)
	}
	if messenger.msgs[1].id != rec.ID || !strings.Contains(messenger.msgs[1].msg, "merge conflicts") {
		t.Fatalf("second nudge is not the merge-conflict nudge for this session: %+v", messenger.msgs[1])
	}
	observe(domain.MergeBlocked, "UNKNOWN", "BLOCKED")
	observe(domain.MergeConflicting, "CONFLICTING", "DIRTY")
	if len(messenger.msgs) != 2 {
		t.Fatalf("blocked with UNKNOWN mergeability must not re-arm, got %d: %v", len(messenger.msgs), messenger.msgs)
	}
	observe(domain.MergeBlocked, "MERGEABLE", "BLOCKED")
	observe(domain.MergeConflicting, "CONFLICTING", "DIRTY")
	if len(messenger.msgs) != 3 {
		t.Fatalf("a conflict returning after blocked+MERGEABLE should nudge again, got %d: %v", len(messenger.msgs), messenger.msgs)
	}

	// A daemon restart rebuilds the lifecycle manager with empty in-memory dedup
	// maps, so only pr.last_nudge_signature carries the state forward. A bare
	// lifecycle.New over the same store is that rebuild without the background
	// observers a second startLifecycle would leave running. The still-unresolved
	// conflict must stay quiet across that boundary.
	restarted := &captureMessenger{}
	restartedLCM := lifecycle.New(store, restarted)
	if err := restartedLCM.ApplySCMObservation(ctx, rec.ID, ports.SCMObservation{
		Fetched:      true,
		PR:           ports.SCMPRObservation{URL: prURL, Number: 1},
		Mergeability: ports.SCMMergeabilityObservation{State: string(domain.MergeConflicting), Conflict: true},
	}); err != nil {
		t.Fatalf("ApplySCMObservation after restart: %v", err)
	}
	if len(restarted.msgs) != 0 {
		t.Fatalf("restart replayed an already-delivered conflict nudge: %v", restarted.msgs)
	}
}

// TestProjectRepoResolver_ResolvesRegisteredProject asserts the DB-backed repo
// resolver turns a registered project into its on-disk repo path (so spawns
// materialise a worktree), and fails loudly for an unregistered project.
func TestProjectRepoResolver_ResolvesRegisteredProject(t *testing.T) {
	store, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	ctx := context.Background()
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: "/repo/mer", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}

	r := projectRepoResolver{store: store}
	got, err := r.RepoPath("mer")
	if err != nil {
		t.Fatalf("RepoPath(mer): %v", err)
	}
	if got != "/repo/mer" {
		t.Fatalf("RepoPath(mer) = %q, want /repo/mer", got)
	}
	_, err = r.RepoPath("nope")
	if err == nil {
		t.Fatal("expected an error for an unregistered project")
	}
	// Guard the sentinel wrapping so the HTTP 400 mapping can't silently regress.
	if !errors.Is(err, sessionmanager.ErrProjectNotResolvable) {
		t.Fatalf("unregistered-project error should wrap ErrProjectNotResolvable, got %v", err)
	}
}

// fakeSessionLifecycle records calls to Reconcile and RestoreAll so tests can
// assert the daemon wiring invokes the correct methods without needing a real
// runtime or worktree.
type fakeSessionLifecycle struct {
	reconcileCalled           bool
	reconcileSafetyCalled     bool
	reconcileBackgroundCalled bool
	restoreAllCalled          bool
	reconcileErr              error
	restoreErr                error
	sends                     []string
	interrupted               domain.SessionID
	interruptErr              error
}

func (f *fakeSessionLifecycle) Send(_ context.Context, _ domain.SessionID, message string, _ *ports.SpawnAttachment) error {
	f.sends = append(f.sends, "plain:"+message)
	return nil
}

func (f *fakeSessionLifecycle) SendAutomationPrompt(ctx context.Context, id domain.SessionID, message, clientMessageID, _, _ string) error {
	return f.SendWithClientMessageID(ctx, id, message, clientMessageID)
}

func (f *fakeSessionLifecycle) SendWithClientMessageID(_ context.Context, _ domain.SessionID, message, clientMessageID string) error {
	f.sends = append(f.sends, clientMessageID+":"+message)
	return nil
}

// A lifecycle send that names a client message id on its context reaches the
// session manager with that id, so Chat records it with the message; other
// sends are unchanged.
func TestSessionLifecycleMessengerCarriesClientMessageID(t *testing.T) {
	fake := &fakeSessionLifecycle{}
	messenger := sessionLifecycleMessenger{fake}
	if err := messenger.Send(context.Background(), "w-1", "nudge"); err != nil {
		t.Fatal(err)
	}
	if err := messenger.Send(ports.WithClientMessageID(context.Background(), "review-done:run-1:0"), "w-1", "done"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(fake.sends, ","); got != "plain:nudge,review-done:run-1:0:done" {
		t.Fatalf("sends = %q", got)
	}
}

func (f *fakeSessionLifecycle) HoldsArchive(context.Context, domain.SessionID) bool { return false }

func (f *fakeSessionLifecycle) KillMerged(ctx context.Context, id domain.SessionID, _ domain.SessionControllerOwner) (bool, error) {
	return f.Kill(ctx, id)
}

func (f *fakeSessionLifecycle) Kill(_ context.Context, _ domain.SessionID) (bool, error) {
	return false, nil
}

func (f *fakeSessionLifecycle) StopTUITurn(_ context.Context, id domain.SessionID) error {
	f.interrupted = id
	return f.interruptErr
}

func (f *fakeSessionLifecycle) Reconcile(_ context.Context) error {
	f.reconcileCalled = true
	return f.reconcileErr
}

func (f *fakeSessionLifecycle) ReconcileStartupSafety(_ context.Context) error {
	f.reconcileSafetyCalled = true
	return f.reconcileErr
}

func (f *fakeSessionLifecycle) ReconcileBackground(_ context.Context) error {
	f.reconcileBackgroundCalled = true
	return f.reconcileErr
}

func (*fakeSessionLifecycle) HibernateIdleChats(context.Context) error        { return nil }
func (*fakeSessionLifecycle) HibernateIdleSubagents(context.Context) error    { return nil }
func (*fakeSessionLifecycle) ReconcileWorkspaceCleanup(context.Context) error { return nil }
func (*fakeSessionLifecycle) RefreshStaleChats(context.Context, time.Duration) error {
	return nil
}
func (*fakeSessionLifecycle) RefreshStaleTerminals(context.Context, time.Duration) error {
	return nil
}
func (*fakeSessionLifecycle) BusyHarnessSessions(context.Context, domain.AgentHarness) ([]domain.SessionWait, error) {
	return nil, nil
}
func (*fakeSessionLifecycle) StopHarnessSessions(context.Context, domain.AgentHarness) ([]domain.SessionID, error) {
	return nil, nil
}
func (*fakeSessionLifecycle) ResumeHarnessSessions(context.Context, []domain.SessionID) error {
	return nil
}
func (*fakeSessionLifecycle) SessionRuntimeEnv(context.Context, domain.SessionRecord) (map[string]string, error) {
	return nil, nil
}
func (*fakeSessionLifecycle) SetVersionTelemetry(ports.EventSink)                                {}
func (*fakeSessionLifecycle) SetVersionRefreshPolicy(func() sessionmanager.VersionRefreshPolicy) {}
func (*fakeSessionLifecycle) SetComputerUseEnabled(func(context.Context) bool)                   {}
func (*fakeSessionLifecycle) SetOrchestratorMode(func(context.Context) (domain.OrchestratorMode, error)) {
}
func (*fakeSessionLifecycle) MoveTerminalOrchestratorsToChat(context.Context) error { return nil }
func (*fakeSessionLifecycle) RefreshOrchestratorPromptsAfterStart(context.Context) error {
	return nil
}

func (*fakeSessionLifecycle) RefreshOrchestratorPrompts(context.Context, domain.ProjectID) error {
	return nil
}
func (*fakeSessionLifecycle) SetComputerUseRemote(func(context.Context) (string, string)) {}
func (*fakeSessionLifecycle) SetComputerUseBinding(func(string, string))                  {}
func (*fakeSessionLifecycle) SetComputerUseSessionTarget(func(context.Context, string) (string, string, bool)) {
}
func (*fakeSessionLifecycle) SetSessionConnectors(func(context.Context, sessionmanager.SessionConnectorsInput) []ports.ChatMCPServerConfig) {
}
func (*fakeSessionLifecycle) SetAOMCP(func(string, string) (ports.ChatMCPServerConfig, bool)) {
}
func (*fakeSessionLifecycle) SetDevicesOffered(func() bool)                          {}
func (*fakeSessionLifecycle) SetCommitAttributionEnabled(func(context.Context) bool) {}
func (*fakeSessionLifecycle) SetMoreArtifactsEnabled(func(context.Context) bool)     {}
func (*fakeSessionLifecycle) SetSkillSharingEnabled(func(context.Context) bool)      {}
func (*fakeSessionLifecycle) SetBackgroundCIEnabled(func(context.Context) bool)      {}
func (*fakeSessionLifecycle) SetSlackOffered(func() bool)                            {}
func (*fakeSessionLifecycle) SetClaudeInChrome(func(context.Context) domain.ClaudeInChromeMode, func(domain.ClaudeInChromeMode, map[string]string, string) bool) {
}
func (*fakeSessionLifecycle) RefreshClaudeInChrome(context.Context) {}

func (*fakeSessionLifecycle) SetBrowserScripts(func(context.Context) bool, func() bool) {}

func (*fakeSessionLifecycle) ClaudeInChromeProgress() domain.ClaudeInChromeProgress {
	return domain.ClaudeInChromeProgress{}
}
func (*fakeSessionLifecycle) RetryVersionMoves(context.Context) error                   { return nil }
func (*fakeSessionLifecycle) ResumeAfterQuit(context.Context) error                     { return nil }
func (*fakeSessionLifecycle) NoteInterruptedWork(context.Context) error                 { return nil }
func (*fakeSessionLifecycle) ObserveChatVersionSwitch(domain.SessionID, string, string) {}
func (*fakeSessionLifecycle) MarkHarnessUpdated(context.Context, domain.AgentHarness, string, time.Time) error {
	return nil
}
func (*fakeSessionLifecycle) CountStaleBinarySessions(context.Context) (map[domain.AgentHarness]int64, error) {
	return nil, nil
}

func (f *fakeSessionLifecycle) RestoreAll(_ context.Context) error {
	f.restoreAllCalled = true
	return f.restoreErr
}

func (*fakeSessionLifecycle) WaitAgentSwitchWorkers(context.Context) error   { return nil }
func (*fakeSessionLifecycle) WaitBackgroundWorkers(context.Context) error    { return nil }
func (*fakeSessionLifecycle) StopAgentsForQuit(context.Context) error        { return nil }
func (*fakeSessionLifecycle) StopOrchestratorsForQuit(context.Context) error { return nil }
func (*fakeSessionLifecycle) ActiveWorkerIDs(context.Context) ([]domain.SessionID, error) {
	return nil, nil
}
func (*fakeSessionLifecycle) ForceStopWorkersForShutdown(context.Context, string, func(domain.SessionID) (ports.ProcessRoot, bool)) ([]sessionmanager.TerminationReceipt, error) {
	return nil, nil
}

func (f *fakeSessionLifecycle) SetShellTerminalCloser(sessionmanager.ShellTerminalCloser) {}
func (f *fakeSessionLifecycle) SetTerminalInputGate(sessionmanager.TerminalInputGate)     {}
func (f *fakeSessionLifecycle) AcquireSessionInput(domain.SessionID) (func(), bool) {
	return func() {}, true
}

func (f *fakeSessionLifecycle) SessionMutationInProgress(domain.SessionID) bool                 { return false }
func (f *fakeSessionLifecycle) SetReviewerTerminator(sessionmanager.ReviewerTerminator)         {}
func (f *fakeSessionLifecycle) SetHarnessUseGate(sessionmanager.HarnessUseGate)                 {}
func (f *fakeSessionLifecycle) SetImportArchiveRefresher(sessionmanager.ImportArchiveRefresher) {}
func (f *fakeSessionLifecycle) CodexAccountSwitchInProgress() bool                              { return false }
func (f *fakeSessionLifecycle) StartCodexAccountSwitch(context.Context, ports.CodexAccountSwitchConfig) (domain.CodexAccountSwitch, error) {
	return domain.CodexAccountSwitch{}, nil
}
func (f *fakeSessionLifecycle) RecoverCodexAccountSwitch(context.Context, string) (domain.CodexAccountSwitch, error) {
	return domain.CodexAccountSwitch{}, nil
}
func (f *fakeSessionLifecycle) GetActiveCodexAccountSwitch(context.Context) (domain.CodexAccountSwitch, bool, error) {
	return domain.CodexAccountSwitch{}, false, nil
}
func (f *fakeSessionLifecycle) SetCodexAccountSwitchObserver(func()) {}
func (f *fakeSessionLifecycle) PersistChatModel(_ context.Context, _ domain.SessionID, _ string) error {
	return nil
}
func (f *fakeSessionLifecycle) PersistChatEffort(_ context.Context, _ domain.SessionID, _ string) error {
	return nil
}

// TestWiring_SessionLifecycleInterfaceInvokedByDaemon asserts the
// sessionLifecycle interface is satisfied by *sessionmanager.Manager (compile
// check) and that Reconcile and RestoreAll dispatch correctly through the
// interface, matching what daemon.go wires at boot.
func TestWiring_SessionLifecycleInterfaceInvokedByDaemon(t *testing.T) {
	// Verify *sessionmanager.Manager satisfies the interface at compile time.
	var _ sessionLifecycle = (*sessionmanager.Manager)(nil)

	fake := &fakeSessionLifecycle{}
	ctx := context.Background()

	// Dispatch through the interface variable to exercise the real dispatch
	// path, not just direct struct method calls.
	var sl sessionLifecycle = fake

	if err := sl.Reconcile(ctx); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	if !fake.reconcileCalled {
		t.Fatal("Reconcile was not called through the interface")
	}

	if err := sl.RestoreAll(ctx); err != nil {
		t.Fatalf("RestoreAll: %v", err)
	}
	if !fake.restoreAllCalled {
		t.Fatal("RestoreAll was not called through the interface")
	}
}

type selectableRuntime struct {
	lastCfg ports.RuntimeConfig
}

func (r *selectableRuntime) Create(_ context.Context, cfg ports.RuntimeConfig) (ports.RuntimeHandle, error) {
	r.lastCfg = cfg
	return ports.RuntimeHandle{ID: "runtime-1"}, nil
}

func (r *selectableRuntime) Destroy(context.Context, ports.RuntimeHandle) error { return nil }

func (r *selectableRuntime) ProcessRootPIDs(context.Context, ports.RuntimeHandle) ([]int, error) {
	return nil, nil
}

func (r *selectableRuntime) GetOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	return "", nil
}

func (r *selectableRuntime) IsAlive(context.Context, ports.RuntimeHandle) (bool, error) {
	return true, nil
}

func (r *selectableRuntime) IsChildAlive(context.Context, ports.RuntimeHandle) (bool, error) {
	return true, nil
}

func (r *selectableRuntime) IsExactSupervisedProcessAlive(context.Context, ports.RuntimeHandle, ports.SupervisedProcessRef) (bool, error) {
	return true, nil
}

func (r *selectableRuntime) HasSupervisedProcessRecord(context.Context, ports.RuntimeHandle) (bool, error) {
	return true, nil
}

func (r *selectableRuntime) ProbeFencedRuntime(context.Context, ports.FencedRuntimeRef) ports.FencedProbeResult {
	return ports.FencedProbeResult{Liveness: ports.FencedUnknown, Reason: ports.FencedReasonProbeFailed}
}

func (r *selectableRuntime) Attach(context.Context, ports.RuntimeHandle, uint16, uint16) (ports.Stream, error) {
	return nil, nil
}

func (r *selectableRuntime) Interrupt(context.Context, ports.RuntimeHandle) error { return nil }
func (r *selectableRuntime) SendInput(context.Context, ports.RuntimeHandle, string) error {
	return nil
}

func (r *selectableRuntime) SendMessage(context.Context, ports.RuntimeHandle, string) error {
	return nil
}

// TestWiring_NewMultiTracker_NeverTypedNilWhenNoGitHubToken verifies the
// typed-nil guard from issue #2685 at the multi-tracker wiring level. With no
// GitHub token the GitHub slot is lazily constructed, so newMultiTracker must
// return a truly non-nil, usable ports.Tracker — never a typed-nil (non-nil
// interface wrapping a nil pointer), which would bypass the session service's
// `tracker == nil` guard and panic on first call.
func TestWiring_NewMultiTracker_NeverTypedNilWhenNoGitHubToken(t *testing.T) {
	isolateForgeCLIs(t)

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	tracker := newMultiTracker(config.GitLabConfig{}, log)
	if tracker == nil {
		t.Fatal("newMultiTracker = nil, want non-nil: the GitHub slot is lazily constructed and always present")
	}
	// With no credentials the lazy GitHub adapter fails to resolve, so an
	// error from Preflight is fine — it just must not panic.
	_ = tracker.Preflight(context.Background())
}

// TestWiring_NewMultiTracker_ReturnsNonNilWhenGitHubHasToken verifies the
// degrade-gracefully pattern: when only the GitHub tracker can construct
// (GitLab token missing), the multi-tracker still returns a non-nil
// ports.Tracker that serves GitHub issue lookups.
func TestWiring_NewMultiTracker_ReturnsNonNilWhenGitHubHasToken(t *testing.T) {
	t.Setenv("AO_GITHUB_TOKEN", "gh-test-token")
	t.Setenv("AO_GITLAB_TOKEN", "")
	t.Setenv("GITLAB_TOKEN", "")

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	tracker := newMultiTracker(config.GitLabConfig{}, log)
	if tracker == nil {
		t.Fatal("newMultiTracker = nil, want non-nil when GitHub token is available")
	}
}

func writeFakeExecutable(t *testing.T, path string) {
	t.Helper()
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write fake executable %s: %v", path, err)
	}
}

func (f *fakeSessionLifecycle) RefreshReposFiles(context.Context) error { return nil }

func (f *fakeSessionLifecycle) WriteProjectFiles(context.Context, domain.ProjectID) error {
	return nil
}

func (f *fakeSessionLifecycle) SetOwnedRootRepairer(sessionmanager.OwnedRootRepairer) {}

func TestNewAOMCPServiceDistinguishesBtwPrefixedSessionFromSideHost(t *testing.T) {
	sideLookupCalls := 0
	svc := newAOMCPService(config.Config{Port: 3011, DataDir: t.TempDir()}, "test", aoMCPDeps{
		getSession: func(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
			if id == "btw-1" || id == "main-1" {
				return domain.SessionRecord{ID: id}, true, nil
			}
			return domain.SessionRecord{}, false, nil
		},
		sideByHostID: func(hostID string) (domain.SideConversation, bool) {
			sideLookupCalls++
			if hostID == "btw-run1-side-1" {
				return domain.SideConversation{ID: "side-1", SessionID: "main-1", ProviderHostID: hostID}, true
			}
			return domain.SideConversation{}, false
		},
	})
	defer svc.Wait()

	const listBody = `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
	btwURL, btwHeaders, ok := svc.ForSession("btw-1")
	if !ok || !strings.HasSuffix(btwURL, "/mcp/s/btw-1/ao") {
		t.Fatalf("ForSession(btw-1) = %q, %v", btwURL, ok)
	}
	req := httptest.NewRequest(http.MethodPost, btwURL, strings.NewReader(listBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", btwHeaders["Authorization"])
	req.Header.Set(mcpserver.HeaderBrowserCapability, "cap-btw-1")
	w := httptest.NewRecorder()
	svc.ServeSession(w, req, "btw-1")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"name":"browser"`) {
		t.Fatalf("ordinary btw-1 session = %d %s", w.Code, w.Body.String())
	}
	if sideLookupCalls != 0 {
		t.Fatalf("ordinary btw-1 session invoked sideByHostID %d times", sideLookupCalls)
	}

	sideURL, sideHeaders, ok := svc.ForSide("btw-run1-side-1")
	if !ok || !strings.HasSuffix(sideURL, "/mcp/side/btw-run1-side-1/ao") {
		t.Fatalf("ForSide(btw-run1-side-1) = %q, %v", sideURL, ok)
	}
	sideReq := httptest.NewRequest(http.MethodPost, sideURL, strings.NewReader(listBody))
	sideReq.Header.Set("Content-Type", "application/json")
	sideReq.Header.Set("Accept", "application/json, text/event-stream")
	sideReq.Header.Set("Authorization", sideHeaders["Authorization"])
	sideReq.Header.Set(mcpserver.HeaderBrowserCapability, "cap-dropped")
	sideW := httptest.NewRecorder()
	svc.ServeSide(sideW, sideReq, "btw-run1-side-1")
	if sideW.Code != http.StatusOK || strings.Contains(sideW.Body.String(), `"name":"browser"`) {
		t.Fatalf("side host = %d %s", sideW.Code, sideW.Body.String())
	}
	if sideLookupCalls != 1 {
		t.Fatalf("side host invoked sideByHostID %d times, want 1", sideLookupCalls)
	}

	fakeSideURL, fakeSideHeaders, ok := svc.ForSide("btw-1")
	if !ok {
		t.Fatal("ForSide(btw-1) returned ok=false")
	}
	fakeReq := httptest.NewRequest(http.MethodPost, fakeSideURL, strings.NewReader(listBody))
	fakeReq.Header.Set("Content-Type", "application/json")
	fakeReq.Header.Set("Accept", "application/json, text/event-stream")
	fakeReq.Header.Set("Authorization", fakeSideHeaders["Authorization"])
	fakeW := httptest.NewRecorder()
	svc.ServeSide(fakeW, fakeReq, "btw-1")
	if fakeW.Code != http.StatusUnauthorized {
		t.Fatalf("non-side btw-1 on side endpoint = %d, want 401", fakeW.Code)
	}
}

func TestAOMCPServiceOffersQuickRepliesOnlyToV2Orchestrators(t *testing.T) {
	v2 := true
	svc := newAOMCPService(config.Config{Port: 3011, DataDir: t.TempDir()}, "test", aoMCPDeps{
		getSession: func(_ context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
			kind := domain.KindWorker
			if id == "orch-1" {
				kind = domain.KindOrchestrator
			}
			return domain.SessionRecord{ID: id, Kind: kind}, true, nil
		},
		sideByHostID: func(hostID string) (domain.SideConversation, bool) {
			return domain.SideConversation{ID: "side-1", SessionID: "orch-1", ProviderHostID: hostID}, true
		},
		v2: func(context.Context) bool { return v2 },
	})
	defer svc.Wait()
	offers := func(url string, headers map[string]string, serve func(http.ResponseWriter, *http.Request)) bool {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, url, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("Authorization", headers["Authorization"])
		w := httptest.NewRecorder()
		serve(w, req)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"name":"html_render"`) {
			t.Fatalf("%s = %d %s", url, w.Code, w.Body.String())
		}
		return strings.Contains(w.Body.String(), `"name":"suggest_replies"`)
	}
	session := func(id string) bool {
		url, headers, _ := svc.ForSession(id)
		return offers(url, headers, func(w http.ResponseWriter, r *http.Request) { svc.ServeSession(w, r, id) })
	}
	if !session("orch-1") || session("worker-1") {
		t.Fatal("want quick replies for the orchestrator and not for its worker")
	}
	sideURL, sideHeaders, _ := svc.ForSide("btw-run1-side-1")
	if offers(sideURL, sideHeaders, func(w http.ResponseWriter, r *http.Request) { svc.ServeSide(w, r, "btw-run1-side-1") }) {
		t.Fatal("a side chat was offered quick replies")
	}
	v2 = false
	if session("orch-1") {
		t.Fatal("a V1 orchestrator was offered quick replies")
	}
}

func TestBitwardenCLIIsolation(t *testing.T) {
	const item = "12345678-1234-1234-1234-123456789abc"
	const links = `[{"project":"demo","agent":"claude-code","key":"ANTHROPIC_API_KEY","item":"` + item + `","field":"fields.token"}]`
	dir := t.TempDir()
	path := filepath.Join(dir, "bw")
	script := `#!/bin/sh
[ "$BW_SESSION" = unlocked ] && [ "$*" = "get item ` + item + ` --nointeraction" ] || exit 1
echo '{"id":"` + item + `","fields":[{"name":"token","value":"only-for-demo"}]}'
`
	if runtime.GOOS == "windows" {
		path += ".cmd"
		script = `@echo off
if not "%BW_SESSION%"=="unlocked" exit /b 1
if not "%*"=="get item ` + item + ` --nointeraction" exit /b 1
echo {"id":"` + item + `","fields":[{"name":"token","value":"only-for-demo"}]}
`
	}
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	t.Setenv("AO_BITWARDEN_LINKS", links)
	t.Setenv("BW_SESSION", "unlocked")
	resolve, err := bitwardenFromEnv()
	if err != nil || os.Getenv("BW_SESSION") != "" || os.Getenv("AO_BITWARDEN_LINKS") != "" {
		t.Fatalf("Bitwarden environment isolation failed: %v", err)
	}
	keys, err := resolve(t.Context(), "demo", "claude-code")
	if err != nil || len(keys) != 1 || keys["ANTHROPIC_API_KEY"] != "only-for-demo" {
		t.Fatalf("field resolution failed: %v", err)
	}
	t.Setenv("AO_BITWARDEN_LINKS", links)
	t.Setenv("BW_SESSION", "locked")
	locked, err := bitwardenFromEnv()
	if err != nil {
		t.Fatal(err)
	}
	if keys, err := locked(t.Context(), "demo", "claude-code"); err == nil || keys != nil {
		t.Fatal("locked vault supplied a credential")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	if keys, err := resolve(t.Context(), "demo", "claude-code"); err == nil || keys != nil {
		t.Fatal("unavailable vault returned a cached key")
	}
}
