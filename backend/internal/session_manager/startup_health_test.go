package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type healthCheckLauncher struct {
	recordingLauncher
	checks []ChatStart
	err    error
}

func (l *healthCheckLauncher) StartChat(_ context.Context, cfg ChatStart) (ChatStarted, error) {
	l.checks = append(l.checks, cfg)
	return ChatStarted{}, l.err
}

func TestStartupHealthNeverLaunchesStoppedSessions(t *testing.T) {
	ctx := context.Background()
	m, st, rt, ws := newLifecycleManager()
	launcher := &healthCheckLauncher{err: ports.ErrChatHostNotRunning}
	m.chat = launcher
	st.sessions["mer-chat"] = domain.SessionRecord{
		ID: "mer-chat", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/chat", Branch: "ao/chat/root", ProviderConversationID: "thread-1"},
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
	st.sessions["mer-tui"] = domain.SessionRecord{
		ID: "mer-tui", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/tui", Branch: "ao/tui/root", RuntimeHandleID: "dead"},
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
	st.sessions["mer-saved"] = domain.SessionRecord{
		ID: "mer-saved", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, IsTerminated: true,
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/saved", Branch: "ao/saved/root", AgentSessionID: "native"},
		Activity: domain.Activity{State: domain.ActivityExited},
	}
	st.worktrees["mer-saved"] = []domain.SessionWorktreeRecord{{SessionID: "mer-saved", RepoName: domain.RootWorkspaceRepoName, State: "removed"}}
	if err := m.Reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if rt.created != 0 || len(ws.restoreConfigs) != 0 {
		t.Fatalf("startup launched runtime or restored workspace: runtimes=%d restores=%d", rt.created, len(ws.restoreConfigs))
	}
	if len(launcher.checks) != 1 || !launcher.checks[0].ReconnectOnly {
		t.Fatalf("startup did not enforce reconnect-only: %+v", launcher.checks)
	}
	for _, id := range []domain.SessionID{"mer-chat", "mer-tui"} {
		if st.sessions[id].Activity.State != domain.ActivityExited || st.sessions[id].IsTerminated {
			t.Fatalf("%s must stay stopped and resumable: %+v", id, st.sessions[id])
		}
	}
	if !st.sessions["mer-saved"].IsTerminated || len(st.worktrees["mer-saved"]) != 1 {
		t.Fatal("startup changed a shutdown-saved session or its restore marker")
	}
}

type viewedHealthCheckLauncher struct {
	healthCheckLauncher
	viewed domain.SessionID
}

func (l *viewedHealthCheckLauncher) OpenChats() []domain.SessionID {
	return []domain.SessionID{l.viewed}
}

func TestStartupHealthChecksOpenChatFirst(t *testing.T) {
	for _, viewed := range []domain.SessionID{"mer-a", "mer-b", "mer-c"} {
		m, st, _, _ := newLifecycleManager()
		launcher := &viewedHealthCheckLauncher{healthCheckLauncher: healthCheckLauncher{err: ports.ErrChatHostNotRunning}, viewed: viewed}
		m.chat = launcher
		m.reconcileWorkers = 1
		for _, id := range []domain.SessionID{"mer-a", "mer-b", "mer-c"} {
			rec := startupChatRecord()
			rec.ID = id
			st.sessions[id] = rec
		}
		if err := m.ReconcileBackground(context.Background()); err != nil {
			t.Fatal(err)
		}
		if len(launcher.checks) != 3 {
			t.Fatalf("checks = %d, want 3", len(launcher.checks))
		}
		if got := launcher.checks[0].SessionID; got != viewed {
			t.Fatalf("first check = %s, want the viewed chat %s", got, viewed)
		}
	}
}

type lateViewLauncher struct {
	healthCheckLauncher
	mu      sync.Mutex
	viewed  domain.SessionID
	started chan struct{}
	release chan struct{}
}

func (l *lateViewLauncher) OpenChats() []domain.SessionID {
	l.mu.Lock()
	defer l.mu.Unlock()
	return []domain.SessionID{l.viewed}
}

func (l *lateViewLauncher) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	if len(l.checks) == 0 {
		close(l.started)
		<-l.release
	}
	return l.healthCheckLauncher.StartChat(ctx, cfg)
}

func TestStartupHealthChecksAChatOpenedMidPassNext(t *testing.T) {
	m, st, _, _ := newLifecycleManager()
	launcher := &lateViewLauncher{healthCheckLauncher: healthCheckLauncher{err: ports.ErrChatHostNotRunning},
		started: make(chan struct{}), release: make(chan struct{})}
	m.chat = launcher
	m.reconcileWorkers = 1
	for _, id := range []domain.SessionID{"mer-a", "mer-b", "mer-c", "mer-d"} {
		rec := startupChatRecord()
		rec.ID = id
		st.sessions[id] = rec
	}
	done := make(chan error, 1)
	go func() { done <- m.ReconcileBackground(context.Background()) }()
	<-launcher.started
	launcher.mu.Lock()
	launcher.viewed = "mer-d"
	launcher.mu.Unlock()
	close(launcher.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var got []domain.SessionID
	for _, check := range launcher.checks {
		got = append(got, check.SessionID)
	}
	if want := []domain.SessionID{"mer-a", "mer-d", "mer-b", "mer-c"}; !slices.Equal(got, want) {
		t.Fatalf("checks = %v, want %v", got, want)
	}
}

func TestStartupHealthInconclusiveChatProbePreservesSession(t *testing.T) {
	m, st, rt, ws := newLifecycleManager()
	launcher := &healthCheckLauncher{err: ports.ErrChatRecoveryInconclusive}
	m.chat = launcher
	rec := domain.SessionRecord{ID: "mer-chat", ProjectID: "mer", Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, Metadata: domain.SessionMetadata{WorkspacePath: "/ws/chat", Branch: "ao/chat/root", ProviderConversationID: "thread-1"}, Activity: domain.Activity{State: domain.ActivityActive}}
	st.sessions[rec.ID] = rec
	if err := m.checkSessionHealth(context.Background(), rec); !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
		t.Fatalf("error=%v", err)
	}
	if st.sessions[rec.ID].Activity.State != domain.ActivityActive || rt.created != 0 || len(ws.restoreConfigs) != 0 {
		t.Fatal("uncertain probe changed activity or launched resources")
	}
}

// flakyStartupLauncher fails reattach attempts until failures runs out, then
// reports a live controller the way a successful reconnect does.
type flakyStartupLauncher struct {
	recordingLauncher
	mu       sync.Mutex
	failures int
	err      error
	attempts []ChatStart
	attached bool
}

func (l *flakyStartupLauncher) StartChat(_ context.Context, cfg ChatStart) (ChatStarted, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.attempts = append(l.attempts, cfg)
	if l.failures != 0 {
		l.failures--
		return ChatStarted{}, l.err
	}
	l.attached = true
	return ChatStarted{}, nil
}

func (l *flakyStartupLauncher) HasLiveChatController(domain.SessionID) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.attached
}

func (l *flakyStartupLauncher) attemptCount() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.attempts)
}

func (l *flakyStartupLauncher) setAttached() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.attached = true
}

func startupChatRecord() domain.SessionRecord {
	return domain.SessionRecord{
		ID: "mer-chat", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/chat", Branch: "ao/chat/root", ProviderConversationID: "thread-1"},
		Activity: domain.Activity{State: domain.ActivityIdle},
	}
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestStartupChatCheckRetriesTransientFailure(t *testing.T) {
	for name, cause := range map[string]error{
		// The production failure: the check spent its deadline waiting for the writer.
		"deadline":     fmt.Errorf("reconcile conversation authentication: %w", context.DeadlineExceeded),
		"inconclusive": fmt.Errorf("persistent host: %w", ports.ErrChatRecoveryInconclusive),
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			m, st, rt, ws := newLifecycleManager()
			launcher := &flakyStartupLauncher{failures: 2, err: cause}
			m.chat = launcher
			m.startupChatRetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}
			rec := startupChatRecord()
			st.sessions[rec.ID] = rec
			if err := m.ReconcileBackground(ctx); err != nil {
				t.Fatal(err)
			}
			waitFor(t, "the retry to reattach", func() bool { return launcher.HasLiveChatController(rec.ID) })
			waitFor(t, "ready readiness", func() bool { return m.SessionStatusReadiness(st.sessions[rec.ID]) == "ready" })
			if got := launcher.attemptCount(); got != 3 {
				t.Fatalf("attempts = %d, want the startup check plus two retries", got)
			}
			for i, attempt := range launcher.attempts {
				if !attempt.ReconnectOnly {
					t.Fatalf("attempt %d may launch a provider: %+v", i, attempt)
				}
			}
			if rt.created != 0 || len(ws.restoreConfigs) != 0 || st.sessions[rec.ID].Activity != rec.Activity {
				t.Fatal("retry launched resources or changed activity")
			}
		})
	}
}

func TestStartupChatCheckDoesNotRetryPermanentFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m, st, _, _ := newLifecycleManager()
	launcher := &flakyStartupLauncher{failures: -1, err: errors.New("provider rejected the permission mode")}
	m.chat = launcher
	m.startupChatRetryDelays = []time.Duration{time.Millisecond}
	rec := startupChatRecord()
	st.sessions[rec.ID] = rec
	if err := m.ReconcileBackground(ctx); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if got := launcher.attemptCount(); got != 1 {
		t.Fatalf("attempts = %d, want no retry", got)
	}
	if got := m.SessionStatusReadiness(st.sessions[rec.ID]); got != "unavailable" {
		t.Fatalf("readiness = %s, want unavailable so Resume is offered", got)
	}
}

func TestStartupChatCheckRetryStopsOnceReattached(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m, st, _, _ := newLifecycleManager()
	launcher := &flakyStartupLauncher{failures: -1, err: ports.ErrChatRecoveryInconclusive}
	m.chat = launcher
	m.startupChatRetryDelays = []time.Duration{20 * time.Millisecond, time.Millisecond}
	rec := startupChatRecord()
	st.sessions[rec.ID] = rec
	if err := m.ReconcileBackground(ctx); err != nil {
		t.Fatal(err)
	}
	launcher.setAttached() // Resume reconnected before the first retry.
	time.Sleep(80 * time.Millisecond)
	if got := launcher.attemptCount(); got != 1 {
		t.Fatalf("attempts = %d, want the retry to leave a reattached chat alone", got)
	}
	if got := m.SessionStatusReadiness(st.sessions[rec.ID]); got != "ready" {
		t.Fatalf("readiness = %s, want the reattached chat settled as ready", got)
	}
}

func TestStartupChatCheckStaysCheckingWhileRetryPending(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m, st, _, _ := newLifecycleManager()
	launcher := &flakyStartupLauncher{failures: 1, err: ports.ErrChatRecoveryInconclusive}
	m.chat = launcher
	m.startupChatRetryDelays = []time.Duration{100 * time.Millisecond}
	rec := startupChatRecord()
	st.sessions[rec.ID] = rec
	if err := m.ReconcileBackground(ctx); err != nil {
		t.Fatal(err)
	}
	// The startup attempt failed, but a reattach is scheduled: clients must show
	// a reconnect in progress, not offer Resume.
	if got := m.SessionStatusReadiness(st.sessions[rec.ID]); got != "checking" {
		t.Fatalf("readiness while a retry is pending = %s, want checking", got)
	}
	waitFor(t, "the retry to reattach", func() bool { return launcher.HasLiveChatController(rec.ID) })
	waitFor(t, "ready readiness", func() bool { return m.SessionStatusReadiness(st.sessions[rec.ID]) == "ready" })
}

func TestStartupChatCheckRetryGivesUpAfterSchedule(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m, st, _, _ := newLifecycleManager()
	launcher := &flakyStartupLauncher{failures: -1, err: ports.ErrChatRecoveryInconclusive}
	m.chat = launcher
	m.startupChatRetryDelays = []time.Duration{time.Millisecond, time.Millisecond}
	rec := startupChatRecord()
	st.sessions[rec.ID] = rec
	if err := m.ReconcileBackground(ctx); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "every scheduled retry", func() bool { return launcher.attemptCount() == 3 })
	time.Sleep(20 * time.Millisecond)
	if got := launcher.attemptCount(); got != 3 {
		t.Fatalf("attempts = %d, want one per scheduled delay", got)
	}
	if got := m.SessionStatusReadiness(st.sessions[rec.ID]); got != "unavailable" {
		t.Fatalf("readiness = %s, want unavailable so Resume is offered", got)
	}
}

// Builds before background branch naming left this state; it is still rolled back.
func TestStartupHealthCleansOnlyUncommittedSetup(t *testing.T) {
	for _, scenario := range []string{"clean", "dirty", "committed", "runtime", "provider", "setup-done"} {
		t.Run(scenario, func(t *testing.T) {
			m, st, ws, _ := newGitTaskPreparationManager(t)
			rec, err := st.CreateSession(t.Context(), domain.SessionRecord{ProjectID: "mer", Kind: domain.KindWorker, Mode: domain.SessionModeTUI, Harness: domain.HarnessClaudeCode, ClientRequestID: "create-worker", ProvisionSteps: []domain.SessionProvisionStep{{ID: domain.SessionProvisionStepSetup, Status: domain.SessionProvisionStepRunning}}})
			if err != nil {
				t.Fatal(err)
			}
			root, err := ws.Create(t.Context(), ports.WorkspaceConfig{ProjectID: "mer", SessionID: rec.ID, Branch: "ao/login/root", BaseBranch: "main"})
			if err != nil {
				t.Fatal(err)
			}
			rec.Metadata.WorkspacePath, rec.Metadata.Branch, rec.Metadata.WorkspaceRepoPath = root.Path, root.Branch, root.RepoPath
			switch scenario {
			case "dirty":
				if err := os.WriteFile(filepath.Join(root.Path, "keep"), []byte("keep"), 0o600); err != nil {
					t.Fatal(err)
				}
			case "committed":
				rec.ClientRequestCommitted = true
			case "runtime":
				rec.Metadata.RuntimeHandleID = "live-runtime"
			case "provider":
				rec.Metadata.ProviderConversationID = "live-provider"
			case "setup-done":
				rec.ProvisionSteps[0].Status = domain.SessionProvisionStepDone
			}
			st.sessions[rec.ID] = rec
			_ = m.checkSessionHealth(t.Context(), rec)
			_, found := st.sessions[rec.ID]
			_, pathErr := os.Stat(root.Path)
			if scenario == "clean" {
				if found || !errors.Is(pathErr, os.ErrNotExist) {
					t.Fatalf("unfinished clean request remains: found=%v path=%v", found, pathErr)
				}
			} else if !found || pathErr != nil {
				t.Fatalf("protected request or workspace lost: found=%v path=%v", found, pathErr)
			}
		})
	}
}

type startupConversationStore struct {
	*fakeStore
	owner domain.SessionID
	err   error
}

func (s *startupConversationStore) ProjectConversation(context.Context, domain.ProjectID) (domain.ConversationRecord, error) {
	return domain.ConversationRecord{ID: "history", Scope: domain.ConversationScopeProject, ProjectID: "mer", SessionID: s.owner}, s.err
}

func TestStartupDuplicateOrchestrators(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		owner                domain.SessionID
		readErr, stopErr     error
		park, unknownRuntime bool
	}{
		{name: "older Chat owns project", owner: "chat", park: true},
		{name: "missing owner", owner: "archived"},
		{name: "ownership unavailable", owner: "chat", readErr: errors.New("read failed")},
		{name: "runtime ownership unknown", owner: "chat", unknownRuntime: true},
		{name: "stop failed", owner: "chat", stopErr: errors.New("stop failed")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			m, st, rt, ws := newLifecycleManager()
			m.dataDir = t.TempDir()
			m.store = &startupConversationStore{st, tc.owner, tc.readErr}
			m.agents = singleAgent{agent: startupSurfaceAgent{}}
			m.runtime = startupSurfaceRuntime{workloadRuntime{fakeRuntime: rt}, idleTerminalOutput}
			launcher := &recordingLauncher{live: true}
			m.chat = launcher
			rt.aliveByHandle = map[string]bool{"pane": true}
			rt.destroyErr = tc.stopErr
			if tc.unknownRuntime {
				rt.fencedResult.Liveness = ports.FencedUnknown
			}
			path := t.TempDir()
			chat := domain.SessionRecord{ID: "chat", ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
				Activity: domain.Activity{State: domain.ActivityIdle}, CreatedAt: time.Now().Add(-time.Hour),
				Metadata: domain.SessionMetadata{Branch: "main", WorkspacePath: path, ProviderConversationID: "original"}}
			tui := chat
			tui.ID, tui.Mode, tui.CreatedAt = "tui", domain.SessionModeTUI, time.Now().Add(-time.Minute)
			tui.Metadata = domain.SessionMetadata{Branch: "main", WorkspacePath: path, RuntimeHandleID: "pane", RuntimeLaunchID: "generation", AgentSessionID: "replacement"}
			st.sessions[chat.ID], st.sessions[tui.ID] = chat, tui
			st.worktrees[tui.ID] = []domain.SessionWorktreeRecord{{SessionID: tui.ID, RepoName: "repo", WorktreePath: path, State: "active"}}
			for pass := 1; pass <= 2; pass++ {
				if err := m.NoteInterruptedWork(ctx); err != nil {
					t.Fatal(err)
				}
				if err := m.Reconcile(ctx); err != nil {
					t.Fatal(err)
				}
				if err := m.ResumeAfterQuit(ctx); err != nil {
					t.Fatal(err)
				}
				got, other := st.sessions[chat.ID], st.sessions[tui.ID]
				t.Logf("pass %d: Chat archived=%t, TUI archived=%t, rows=%d, workspace restores=%d", pass, got.IsTerminated, other.IsTerminated, len(st.sessions), len(ws.restoreConfigs))
				if got.IsTerminated || other.IsTerminated != tc.park || rt.aliveByHandle["pane"] == tc.park || len(launcher.stopped) != 0 || len(st.sessions) != 2 {
					t.Fatal("unexpected project ownership or controller stop")
				}
				if got.Metadata.ProviderConversationID != "original" || other.Metadata.AgentSessionID != "replacement" || other.Metadata.WorkspacePath != path || len(st.worktrees[tui.ID]) != 1 || len(ws.calls) != 0 || len(ws.restoreConfigs) != 0 || rt.created != 0 || len(launcher.started) != 0 {
					t.Fatal("startup changed identity, workspace or launched a controller")
				}
			}
			if tc.park {
				if freed, err := m.Kill(ctx, tui.ID); err != nil || freed || len(ws.calls) != 0 || len(st.worktrees[tui.ID]) != 1 {
					t.Fatalf("repeated kill touched parked workspace: freed=%t err=%v", freed, err)
				}
			}
			if tc.park && rt.destroyed != 1 {
				t.Fatalf("controller stops = %d, want one", rt.destroyed)
			}
		})
	}
}

func TestRestartLeavesUnresolvedOrchestratorsStopped(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityIdle, domain.ActivityActive} {
		m, st, _ := crashedResumeManager(t, func(rec *domain.SessionRecord) {
			rec.Kind = domain.KindOrchestrator
			rec.Activity = domain.Activity{State: state, LastActivityAt: time.Now()}
		})
		other := st.sessions["mer-1"]
		other.ID = "mer-2"
		other.Activity.State = domain.ActivityExited
		st.sessions[other.ID] = other
		if err := m.NoteInterruptedWork(t.Context()); err != nil {
			t.Fatal(err)
		}
		agentsFoundGone(st)
		if err := m.ResumeAfterQuit(t.Context()); err != nil {
			t.Fatal(err)
		}
		if st.sessions["mer-1"].Activity.State != domain.ActivityExited {
			t.Fatalf("restarted %s orchestrator despite unresolved ownership", state)
		}
	}
}

func TestStartupPreservesUnfinishedOrDetachedOrchestrators(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		state                 domain.ActivityState
		detached, interrupted bool
	}{
		{name: "active turn", state: domain.ActivityActive},
		{name: "approval pending", state: domain.ActivityBlocked},
		{name: "interrupted at quit", state: domain.ActivityExited, interrupted: true},
		{name: "detached native controller", state: domain.ActivityIdle, detached: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, rt, _ := newLifecycleManager()
			m.dataDir = t.TempDir()
			rec := mkLive("mer-1")
			rec.Kind = domain.KindOrchestrator
			rec.Metadata.RuntimeLaunchID = "launch"
			rec.Activity.State = tc.state
			st.sessions[rec.ID] = rec
			native := &nativeTerminatingAgent{err: errors.New("cannot stop native session")}
			if tc.detached {
				m.agents = singleAgent{agent: native}
			}
			if tc.interrupted {
				if err := m.noteResumeAfterQuit(rec.ID); err != nil {
					t.Fatal(err)
				}
			}
			if err := m.parkIdleOrchestrator(t.Context(), rec); err == nil || rt.destroyed != 0 || st.sessions[rec.ID].IsTerminated || native.calls != 0 {
				t.Fatalf("unsafe retirement: err=%v runtime stops=%d native stops=%d", err, rt.destroyed, native.calls)
			}
		})
	}
}

func TestStartupRecordsTerminationWhenStopUsesRemainingBudget(t *testing.T) {
	m, st, rt, _ := newLifecycleManager()
	m.dataDir = t.TempDir()
	rec := mkLive("mer-1")
	rec.Kind = domain.KindOrchestrator
	rec.Metadata.RuntimeLaunchID = "launch"
	rec.Activity.State = domain.ActivityIdle
	st.sessions[rec.ID] = rec
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	rt.onDestroy = func(int, ports.RuntimeHandle) { cancel() }
	if err := m.parkIdleOrchestrator(ctx, rec); err != nil || !st.sessions[rec.ID].IsTerminated || rt.destroyed != 1 {
		t.Fatalf("stop completion: err=%v terminated=%t stops=%d", err, st.sessions[rec.ID].IsTerminated, rt.destroyed)
	}
}

func TestStartupReapLeavesRestoredOrchestratorRunning(t *testing.T) {
	m, st, rt, _ := newLifecycleManager()
	rec := mkLive("mer-1")
	rec.Kind = domain.KindOrchestrator
	rt.aliveByHandle = map[string]bool{rec.Metadata.RuntimeHandleID: true}
	st.sessions[rec.ID] = rec
	rec.IsTerminated = true
	if err := m.reconcileReap(t.Context(), rec); err != nil || rt.destroyed != 0 {
		t.Fatalf("reap after restore: err=%v stops=%d", err, rt.destroyed)
	}
}

func TestKillRetriesCleanupForUnsharedArchivedOrchestrator(t *testing.T) {
	m, st, _, ws := newLifecycleManager()
	m.dataDir = t.TempDir()
	rec := mkLive("mer-1")
	rec.Kind = domain.KindOrchestrator
	rec.IsTerminated = true
	rec.Metadata.WorkspacePath = t.TempDir()
	st.sessions[rec.ID] = rec
	if _, err := m.Kill(t.Context(), rec.ID); err != nil || ws.destroyed != 1 {
		t.Fatalf("retry unshared cleanup: err=%v destroys=%d", err, ws.destroyed)
	}
}

func TestStartupPreservesOrchestratorWithLiveSubagent(t *testing.T) {
	m, st, rt, _ := newLifecycleManager()
	m.dataDir = t.TempDir()
	m.store = &startupConversationStore{fakeStore: st, owner: "mer-1"}
	for _, id := range []domain.SessionID{"mer-1", "mer-2"} {
		rec := mkLive(id)
		rec.Kind = domain.KindOrchestrator
		rec.Activity.State = domain.ActivityIdle
		rec.Metadata.WorkspacePath = m.dataDir
		rec.Metadata.Branch = "main"
		rec.Metadata.RuntimeLaunchID = "launch"
		st.sessions[id] = rec
	}
	child := domain.SessionRecord{ID: "child", Kind: domain.KindSubagent, ProjectID: "mer", ParentSessionID: "mer-2"}
	st.sessions[child.ID] = child
	if err := m.ReconcileStartupSafety(t.Context()); err != nil {
		t.Fatal(err)
	}
	if ws, err := m.sessionWorkspace(t.Context(), child); err != nil || ws.Path != m.dataDir || rt.destroyed != 0 {
		t.Fatalf("borrowed workspace: path=%q err=%v stops=%d", ws.Path, err, rt.destroyed)
	}
}

func TestStartupPreservesOrchestratorThatBecameActive(t *testing.T) {
	m, st, rt, _ := newLifecycleManager()
	m.dataDir = t.TempDir()
	rec := mkLive("mer-1")
	rec.Kind = domain.KindOrchestrator
	rec.Metadata.RuntimeLaunchID = "launch"
	rec.Activity.State = domain.ActivityIdle
	current := rec
	current.Revision++
	current.Activity.State = domain.ActivityActive
	st.sessions[rec.ID] = current
	if err := m.parkIdleOrchestrator(t.Context(), rec); err == nil || rt.destroyed != 0 || st.sessions[rec.ID].IsTerminated {
		t.Fatalf("changed session: err=%v stops=%d", err, rt.destroyed)
	}
}

type startupTerminalAgent struct{ fakeAgent }

func (startupTerminalAgent) ComposerIsEmpty(output string) bool { return output == "ready" }

func (startupTerminalAgent) ContinuouslyDetectTerminalActivity() bool { return true }

func (startupTerminalAgent) DetectTerminalActivity(output string) (domain.ActivityState, bool) {
	switch output {
	case "working":
		return domain.ActivityActive, true
	case "ready", "draft":
		return domain.ActivityIdle, true
	default:
		return "", false
	}
}

func TestStartupChecksLiveActivityForContinuouslyObservedTerminals(t *testing.T) {
	for _, output := range []string{"working", "unknown", "draft", "ready"} {
		t.Run(output, func(t *testing.T) {
			m, st, rt, _ := newLifecycleManager()
			m.dataDir = t.TempDir()
			m.agents = singleAgent{agent: startupTerminalAgent{}}
			rec := mkLive("mer-1")
			rec.Kind = domain.KindOrchestrator
			rec.Metadata.RuntimeLaunchID = "launch"
			rec.Activity.State = domain.ActivityIdle
			st.sessions[rec.ID] = rec
			rt.fencedResult.Liveness = ports.FencedAlive
			rt.outputs = []string{output}
			err := m.parkIdleOrchestrator(t.Context(), rec)
			park := output == "ready"
			if (err == nil) != park || (rt.destroyed == 1) != park || st.sessions[rec.ID].IsTerminated != park {
				t.Fatalf("output=%q err=%v stops=%d", output, err, rt.destroyed)
			}
		})
	}
}

type startupSurfaceAgent struct{ transitionSurfaceAgent }

func (startupSurfaceAgent) ExitDetectionMode() ports.AgentExitDetectionMode {
	return ports.AgentExitDetectionSupervisor
}

type startupSurfaceRuntime struct {
	workloadRuntime
	screen string
}

func (r startupSurfaceRuntime) GetStyledOutput(context.Context, ports.RuntimeHandle, int) (string, error) {
	return r.screen, nil
}

func TestStartupPreservesTerminalDraftsAndCommands(t *testing.T) {
	for _, tc := range []struct {
		name, screen string
		commands     int
		err          error
		park         bool
	}{
		{name: "draft", screen: draftTerminalOutput},
		{name: "busy", screen: activeTerminalOutput},
		{name: "ambiguous", screen: ambiguousTerminalOutput},
		{name: "shell running", screen: idleTerminalOutput, commands: 1},
		{name: "no composer detector", screen: "unsupported"},
		{name: "unknown workload", screen: idleTerminalOutput, err: errors.New("unavailable")},
		{name: "empty and idle", screen: idleTerminalOutput, park: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, st, rt, _ := newLifecycleManager()
			m.dataDir = t.TempDir()
			m.agents = singleAgent{agent: startupSurfaceAgent{}}
			if tc.screen == "unsupported" {
				m.agents = singleAgent{agent: supervisedLaunchAgent{}}
			}
			rec := mkLive("mer-1")
			rec.Kind = domain.KindOrchestrator
			rec.Metadata.RuntimeLaunchID = "launch"
			rec.Activity.State = domain.ActivityIdle
			st.sessions[rec.ID] = rec
			rt.fencedResult.Liveness = ports.FencedAlive
			m.runtime = startupSurfaceRuntime{workloadRuntime{rt, tc.commands, tc.err}, tc.screen}
			err := m.parkIdleOrchestrator(t.Context(), rec)
			if (err == nil) != tc.park || (rt.destroyed == 1) != tc.park || st.sessions[rec.ID].IsTerminated != tc.park {
				t.Fatalf("err=%v stops=%d", err, rt.destroyed)
			}
		})
	}
}
