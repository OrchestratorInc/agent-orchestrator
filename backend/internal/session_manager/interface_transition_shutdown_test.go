package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type shutdownGuardTransitionChat struct {
	*transitionChat
	startErrors []error
	stopErr     error
}

type failedShutdownMarkerStore struct {
	*transitionStore
	err error
}

type cancelDuringRecoveryStore struct {
	*transitionStore
	cancel func() error
}

func (s *cancelDuringRecoveryStore) AdvanceSessionInterfaceTransition(ctx context.Context, id string, expected, next domain.SessionInterfaceTransitionPhase, nativeID, code, detail string, at time.Time) (bool, error) {
	if next == domain.SessionInterfaceTransitionRecovery {
		if err := s.cancel(); err != nil {
			return false, err
		}
	}
	return s.transitionStore.AdvanceSessionInterfaceTransition(ctx, id, expected, next, nativeID, code, detail, at)
}

func TestDeferredInterfaceRecoveryReleasesCancelledTransition(t *testing.T) {
	ctx := context.Background()
	m, st, _, _, _ := newTransitionManager(t, domain.SessionModeTUI)
	_, _, err := st.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: "cancel-race", SessionID: "session-1", SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
		Phase: domain.SessionInterfaceTransitionPreflighting, NativeConversationID: "native-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	m.store = &cancelDuringRecoveryStore{transitionStore: st, cancel: func() error {
		return m.CancelInterfaceTransition(ctx, "session-1")
	}}
	if _, err := m.recoverInterfaceTransitions(ctx, "cancel-race"); err != nil {
		t.Fatalf("cancelled recovery failed: %v", err)
	}
	if m.SessionMutationInProgress("session-1") {
		t.Fatal("durably cancelled recovery retained its input fence")
	}
}

func (s *failedShutdownMarkerStore) AdvanceSessionInterfaceTransition(ctx context.Context, id string, expected, next domain.SessionInterfaceTransitionPhase, nativeID, code, detail string, at time.Time) (bool, error) {
	if code == "TARGET_STOP_UNCONFIRMED" {
		return false, s.err
	}
	return s.transitionStore.AdvanceSessionInterfaceTransition(ctx, id, expected, next, nativeID, code, detail, at)
}

func TestStartupReportsUnpersistedShutdownMarker(t *testing.T) {
	m, st, _, chat, _ := newTransitionManager(t, domain.SessionModeChat)
	m.chat = &shutdownGuardTransitionChat{transitionChat: chat, stopErr: errors.New("host remains alive")}
	want := errors.New("marker write failed")
	m.store = &failedShutdownMarkerStore{transitionStore: st, err: want}
	_, _, err := st.CreateSessionInterfaceTransition(context.Background(), domain.SessionInterfaceTransition{
		ID: "unmarked", SessionID: "session-1", SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
		Phase: domain.SessionInterfaceTransitionTargetStarting, NativeConversationID: "native-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := m.ReconcileStartupSafety(context.Background()); !errors.Is(err, want) {
		t.Fatalf("startup swallowed unpersisted recovery marker: %v", err)
	}
	if release, ok := m.AcquireSessionInput("session-1"); ok {
		release()
		t.Fatal("persistence failure released target fence")
	}
}

func TestStartupDefersInterfaceRecoveryBehindExistingSessionOperation(t *testing.T) {
	ctx := context.Background()
	m, st, _, _, _ := newTransitionManager(t, domain.SessionModeChat)
	_, created, err := st.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: "interrupted", SessionID: "session-1", SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
		Phase: domain.SessionInterfaceTransitionTargetStarting, NativeConversationID: "native-1",
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	if err != nil || !created {
		t.Fatalf("seed transition: %v %v", created, err)
	}
	if err := m.beginAgentOperation(ctx, "session-1", agentOperationKill); err != nil {
		t.Fatal(err)
	}
	if _, err := m.recoverInterruptedInterfaceTransitions(ctx); err != nil {
		t.Fatalf("session-operation collision aborted startup: %v", err)
	}
	if release, ok := m.AcquireSessionInput("session-1"); ok {
		release()
		t.Fatal("deferred transition admitted input")
	}
	// This handoff started after startup. A deferred recovery must not sweep it.
	other := st.sessions["session-1"]
	other.ID = "live-session"
	st.sessions[other.ID] = other
	_, _, err = st.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: "live-handoff", SessionID: other.ID, SourceMode: domain.SessionModeChat, TargetMode: domain.SessionModeTUI,
		Phase: domain.SessionInterfaceTransitionRequested, NativeConversationID: "native-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	m.endAgentOperation("session-1", agentOperationKill)
	// Even immediately after releasing the existing operation, the durable handoff
	// must either be recovered or still protected from input/reaper/restore.
	if !m.SessionMutationInProgress("session-1") {
		if _, active, err := st.GetActiveSessionInterfaceTransition(ctx, "session-1"); err != nil || active {
			t.Fatalf("operation release exposed unrecovered handoff: %v %v", active, err)
		}
	}
	m.agentSwitchWorkers.Wait()
	if _, active, err := st.GetActiveSessionInterfaceTransition(ctx, "session-1"); err != nil || active {
		t.Fatalf("deferred handoff never recovered: %v %v", active, err)
	}
	if current, found, err := st.GetSessionInterfaceTransition(ctx, "live-handoff"); err != nil || !found || current.Phase != domain.SessionInterfaceTransitionRequested {
		t.Fatalf("deferred recovery changed a live unrelated handoff: %+v %v", current, err)
	}
}

func TestDeferredInterfaceRecoveryRespectsWorkerShutdown(t *testing.T) {
	m, _, _, _, _ := newTransitionManager(t, domain.SessionModeChat)
	m.deferredInterfaceRecovery = map[domain.SessionID]string{"session-1": "interrupted"}
	m.agentOperations["session-1"] = agentOperationKill
	if err := m.WaitAgentSwitchWorkers(context.Background()); err != nil {
		t.Fatal(err)
	}
	m.endAgentOperation("session-1", agentOperationKill)
	if !m.SessionMutationInProgress("session-1") {
		t.Fatal("shutdown release removed the deferred input fence")
	}
	m.agentSwitchWorkers.Wait()
}

func TestStartupQuarantinesUnconfirmedTargetWithoutBlockingOtherSessions(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m, st, _, chat, _ := newTransitionManager(t, domain.SessionModeChat)
	guard := &shutdownGuardTransitionChat{transitionChat: chat, stopErr: errors.New("host remains alive")}
	m.chat = guard
	_, created, err := st.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: "interrupted", SessionID: "session-1", SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
		Phase: domain.SessionInterfaceTransitionTargetStarting, NativeConversationID: "native-1",
		ErrorCode: "TARGET_STOP_UNCONFIRMED", CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	if err != nil || !created {
		t.Fatalf("seed transition: created=%v err=%v", created, err)
	}
	healthy := st.sessions["session-1"]
	healthy.ID = "healthy"
	st.sessions[healthy.ID] = healthy
	_, created, err = st.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: "healthy-interrupted", SessionID: healthy.ID, SourceMode: domain.SessionModeChat, TargetMode: domain.SessionModeTUI,
		Phase: domain.SessionInterfaceTransitionPreflighting, NativeConversationID: "native-1",
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	if err != nil || !created {
		t.Fatalf("seed healthy transition: created=%v err=%v", created, err)
	}
	if err := m.ReconcileStartupSafety(ctx); err != nil {
		t.Fatalf("one uncertain session prevented daemon startup: %v", err)
	}
	if _, active, err := st.GetActiveSessionInterfaceTransition(ctx, healthy.ID); err != nil || active {
		t.Fatalf("unrelated transition was not recovered: active=%v err=%v", active, err)
	}
	if release, ok := m.AcquireSessionInput("session-1"); ok {
		release()
		t.Fatal("quarantined target accepted input")
	}
	if !m.SessionMutationInProgress("session-1") {
		t.Fatal("quarantined target is open to the reaper")
	}
	acquired, err := m.beginAgentOperations(ctx, []domain.SessionID{"session-1", "healthy"}, agentOperationReconcile)
	if err != nil || len(acquired) != 1 || acquired[0] != healthy.ID {
		t.Fatalf("background restore admission = %v, %v; want only healthy", acquired, err)
	}
	m.endAgentOperation(healthy.ID, agentOperationReconcile)
	if release, ok := m.AcquireSessionInput(healthy.ID); !ok {
		t.Fatal("unrelated session cannot accept input")
	} else {
		release()
	}
	guard.stopErr = nil
	if _, err := m.recoverInterruptedInterfaceTransitions(ctx); err != nil {
		t.Fatalf("conclusive recovery: %v", err)
	}
	if m.SessionMutationInProgress("session-1") || st.sessions["session-1"].Mode != domain.SessionModeTUI {
		t.Fatal("conclusive shutdown did not release quarantine and restore source ownership")
	}
}

func (c *shutdownGuardTransitionChat) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	if len(c.startErrors) > 0 {
		c.startErr = c.startErrors[0]
		c.startErrors = c.startErrors[1:]
	} else {
		c.startErr = nil
	}
	return c.transitionChat.StartChat(ctx, cfg)
}

func (c *shutdownGuardTransitionChat) StopChat(ctx context.Context, id domain.SessionID) error {
	_ = c.transitionChat.StopChat(ctx, id)
	return c.stopErr
}

func TestInterfaceTransitionConfirmsTargetShutdownBeforeHistoryRetry(t *testing.T) {
	m, st, _, chat, log := newTransitionManager(t, domain.SessionModeTUI)
	useFastInterfaceTransitionTimings(m)
	m.chat = &shutdownGuardTransitionChat{
		transitionChat: chat, startErrors: []error{ports.ErrChatHistoryUnsettled, nil},
	}
	tr, err := m.StartInterfaceTransition(context.Background(), "session-1", domain.SessionModeChat,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, st, tr.ID)
	if settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("transition = %+v, want successful fresh observation", settled)
	}
	if got := fmt.Sprint(*log); got != "[stop:tui:runtime-1 start:chat stop:chat start:chat]" {
		t.Fatalf("target retry order = %s", got)
	}
}

func TestInterfaceTransitionRetainsFenceWhenTargetShutdownIsUnconfirmed(t *testing.T) {
	for _, startErr := range []error{ports.ErrChatHistoryUnsettled, errors.New("provider admission failed")} {
		t.Run(startErr.Error(), func(t *testing.T) {
			m, st, runtime, chat, log := newTransitionManager(t, domain.SessionModeTUI)
			useFastInterfaceTransitionTimings(m)
			guard := &shutdownGuardTransitionChat{
				transitionChat: chat, startErrors: []error{startErr}, stopErr: errors.New("host remains alive"),
			}
			m.chat = guard
			tr, err := m.StartInterfaceTransition(context.Background(), "session-1", domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(3 * time.Second)
			for {
				current, found, err := st.GetSessionInterfaceTransition(context.Background(), tr.ID)
				if err != nil || !found {
					t.Fatalf("read transition: found=%v err=%v", found, err)
				}
				if current.ErrorCode == "TARGET_STOP_UNCONFIRMED" {
					if !current.Active() || current.Phase != domain.SessionInterfaceTransitionTargetStarting {
						t.Fatalf("shutdown uncertainty released transition fence: %+v", current)
					}
					break
				}
				if current.Phase.Terminal() || time.Now().After(deadline) {
					t.Fatalf("failed target was retried or rolled back without shutdown proof: %+v", current)
				}
				time.Sleep(time.Millisecond)
			}
			if runtime.created != 0 || st.sessions["session-1"].Mode != domain.SessionModeChat {
				t.Fatalf("source relaunched despite surviving target: creates=%d mode=%s", runtime.created, st.sessions["session-1"].Mode)
			}
			if got := fmt.Sprint(*log); got != "[stop:tui:runtime-1 start:chat stop:chat stop:chat]" {
				t.Fatalf("unconfirmed target retried or source restarted: %s", got)
			}

			if _, err := m.recoverInterruptedInterfaceTransitions(context.Background()); err != nil {
				t.Fatalf("startup could not quarantine unconfirmed target: %v", err)
			}
			if st.sessions["session-1"].Mode != domain.SessionModeChat {
				t.Fatal("startup changed ownership before target shutdown")
			}
			guard.stopErr = nil
			if _, err := m.recoverInterruptedInterfaceTransitions(context.Background()); err != nil {
				t.Fatalf("startup after confirmed target shutdown: %v", err)
			}
			if st.sessions["session-1"].Mode != domain.SessionModeTUI {
				t.Fatal("startup failed to restore TUI after shutdown became conclusive")
			}
		})
	}
}

func TestInterfaceTransitionRollsBackInconclusiveHistoryCleanupWithoutRetry(t *testing.T) {
	m, st, runtime, chat, log := newTransitionManager(t, domain.SessionModeTUI)
	useFastInterfaceTransitionTimings(m)
	m.chat = &shutdownGuardTransitionChat{
		transitionChat: chat,
		startErrors:    []error{errors.Join(ports.ErrChatHistoryUnsettled, ports.ErrChatRecoveryInconclusive)},
	}
	tr, err := m.StartInterfaceTransition(context.Background(), "session-1", domain.SessionModeChat,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, st, tr.ID)
	if settled.Phase != domain.SessionInterfaceTransitionFailed || runtime.created != 1 {
		t.Fatalf("inconclusive startup = %+v, source restarts=%d", settled, runtime.created)
	}
	if got := fmt.Sprint(*log); got != "[stop:tui:runtime-1 start:chat stop:chat stop:tui:runtime-1 start:tui]" {
		t.Fatalf("inconclusive startup retried instead of safely restoring source: %s", got)
	}
}

// Fail the final restore read after MarkSpawned has committed the real target
// runtime handle. This models a transient store failure after a successful TUI
// launch, rather than inventing an otherwise unreachable retained transition.
type postTargetLaunchReadFailureStore struct {
	*transitionStore
	failRead bool
}

func (s *postTargetLaunchReadFailureStore) GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	rec, found, err := s.transitionStore.GetSession(ctx, id)
	if err == nil && found && s.failRead && rec.Mode == domain.SessionModeTUI && rec.Metadata.RuntimeHandleID == "h1" {
		s.failRead = false
		return domain.SessionRecord{}, false, errors.New("read failed after target launch committed")
	}
	return rec, found, err
}

func TestInterfaceTransitionChatToTUIRetainsShutdownFenceAcrossRestart(t *testing.T) {
	ctx := context.Background()
	m, st, runtime, _, log := newTransitionManager(t, domain.SessionModeChat)
	m.store = &postTargetLaunchReadFailureStore{transitionStore: st, failRead: true}
	runtime.destroyErr = errors.New("terminal target remains alive")
	tr, err := m.StartInterfaceTransition(ctx, "session-1", domain.SessionModeTUI,
		domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		current, found, err := st.GetSessionInterfaceTransition(ctx, tr.ID)
		if err != nil || !found {
			t.Fatalf("read transition: found=%v err=%v", found, err)
		}
		if current.ErrorCode == "TARGET_STOP_UNCONFIRMED" {
			if !current.Active() || current.Phase != domain.SessionInterfaceTransitionTargetStarting {
				t.Fatalf("failed shutdown released transition fence: %+v", current)
			}
			break
		}
		if current.Phase.Terminal() || time.Now().After(deadline) {
			t.Fatalf("failed TUI target was not retained: %+v", current)
		}
		time.Sleep(time.Millisecond)
	}
	if runtime.created != 1 || !runtime.aliveByHandle["h1"] || st.sessions["session-1"].Mode != domain.SessionModeTUI {
		t.Fatalf("expected one committed live TUI target: creates=%d alive=%v mode=%s",
			runtime.created, runtime.aliveByHandle["h1"], st.sessions["session-1"].Mode)
	}
	if got := fmt.Sprint(*log); got != "[prepare:chat:interrupt stop:chat start:tui stop:tui:h1 stop:tui:h1]" {
		t.Fatalf("source restarted despite unconfirmed target shutdown: %s", got)
	}

	if _, err := m.recoverInterruptedInterfaceTransitions(ctx); err != nil {
		t.Fatalf("startup could not quarantine unconfirmed TUI target: %v", err)
	}
	current, found, err := st.GetActiveSessionInterfaceTransition(ctx, "session-1")
	if err != nil || !found || current.ErrorCode != "TARGET_STOP_UNCONFIRMED" {
		t.Fatalf("restart lost unconfirmed-shutdown fence: transition=%+v found=%v err=%v", current, found, err)
	}
	if st.sessions["session-1"].Mode != domain.SessionModeTUI || !runtime.aliveByHandle["h1"] {
		t.Fatal("restart changed ownership before target shutdown became conclusive")
	}

	runtime.destroyErr = nil
	if _, err := m.recoverInterruptedInterfaceTransitions(ctx); err != nil {
		t.Fatalf("restart after conclusive target shutdown: %v", err)
	}
	if st.sessions["session-1"].Mode != domain.SessionModeChat || runtime.aliveByHandle["h1"] {
		t.Fatal("restart failed to restore original Chat ownership after stopping the target")
	}
	if _, active, err := st.GetActiveSessionInterfaceTransition(ctx, "session-1"); err != nil || active {
		t.Fatalf("confirmed shutdown did not release recovery fence: active=%v err=%v", active, err)
	}
}

func (c *shutdownGuardTransitionChat) QueueChatPrompt(_ context.Context, _ domain.SessionID, _ string, _ ports.PromptSender) (string, error) {
	return "", nil
}

func (c *shutdownGuardTransitionChat) DrainChatQueue(_ context.Context, _ domain.SessionID) error {
	return nil
}

type writerHoldHookStore struct {
	*sqlite.Store
	mu        sync.Mutex
	onCreate  func()
	onAdvance func(domain.SessionInterfaceTransitionPhase)
	closeOnce sync.Once
}

func (s *writerHoldHookStore) closeStore() error {
	var err error
	s.closeOnce.Do(func() {
		err = s.Close()
	})
	return err
}

func (s *writerHoldHookStore) CreateSessionInterfaceTransition(
	ctx context.Context,
	rec domain.SessionInterfaceTransition,
) (domain.SessionInterfaceTransition, bool, error) {
	created, ok, err := s.Store.CreateSessionInterfaceTransition(ctx, rec)
	if err == nil && ok {
		s.mu.Lock()
		hook := s.onCreate
		s.onCreate = nil
		s.mu.Unlock()
		if hook != nil {
			hook()
		}
	}
	return created, ok, err
}

func (s *writerHoldHookStore) AdvanceSessionInterfaceTransition(
	ctx context.Context,
	id string,
	expected, next domain.SessionInterfaceTransitionPhase,
	nativeID, errorCode, errorDetail string,
	now time.Time,
) (bool, error) {
	s.mu.Lock()
	hook := s.onAdvance
	s.mu.Unlock()
	if hook != nil {
		hook(next)
	}
	return s.Store.AdvanceSessionInterfaceTransition(ctx, id, expected, next, nativeID, errorCode, errorDetail, now)
}

type hookTransitionChat struct {
	*transitionChat
	onPreflight func() error
	onArm       func() error
	onPrepare   func(context.Context) error
	onStart     func() error
}

func (c *hookTransitionChat) PreflightChat(ctx context.Context, harness domain.AgentHarness, permissions domain.PermissionMode) error {
	if c.onPreflight != nil {
		hook := c.onPreflight
		c.onPreflight = nil
		if err := hook(); err != nil {
			return err
		}
	}
	return c.transitionChat.PreflightChat(ctx, harness, permissions)
}

func (c *hookTransitionChat) ArmChatHandoff(ctx context.Context, id domain.SessionID, policy domain.SessionInterfaceTransitionPolicy) error {
	if c.onArm != nil {
		hook := c.onArm
		c.onArm = nil
		if err := hook(); err != nil {
			return err
		}
	}
	return c.transitionChat.ArmChatHandoff(ctx, id, policy)
}

func (c *hookTransitionChat) PrepareChatHandoff(ctx context.Context, id domain.SessionID, policy domain.SessionInterfaceTransitionPolicy) error {
	if c.onPrepare != nil {
		hook := c.onPrepare
		c.onPrepare = nil
		if err := hook(ctx); err != nil {
			return err
		}
	}
	return c.transitionChat.PrepareChatHandoff(ctx, id, policy)
}

func (c *hookTransitionChat) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	if c.onStart != nil {
		hook := c.onStart
		c.onStart = nil
		if err := hook(); err != nil {
			return ChatStarted{}, err
		}
	}
	return c.transitionChat.StartChat(ctx, cfg)
}

func holdSQLiteWriter(
	t *testing.T,
	st *sqlite.Store,
	holderID domain.SessionID,
	now time.Time,
	hold func(),
) <-chan error {
	t.Helper()
	held := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := st.ProjectProviderEvent(
			context.Background(),
			"conv-holder",
			holderID,
			"holder-gen",
			"",
			"test.hold",
			"{}",
			now,
			func(context.Context) error {
				close(held)
				hold()
				return nil
			},
		)
		done <- err
	}()
	<-held
	return done
}

type sqliteTransitionFixture struct {
	manager   *Manager
	store     *writerHoldHookStore
	runtime   *transitionRuntime
	chat      *hookTransitionChat
	accounts  *transitionAccounts
	holderID  domain.SessionID
	sessionID domain.SessionID
}

func newSQLiteTransitionFixture(
	bgCtx context.Context,
	t *testing.T,
	dataDir string,
	mode domain.SessionMode,
) sqliteTransitionFixture {
	t.Helper()
	st, err := sqlitetest.Open(dataDir)
	if err != nil {
		t.Fatalf("open sqlite store: %v", err)
	}
	hookStore := &writerHoldHookStore{Store: st}
	t.Cleanup(func() {
		if err := hookStore.closeStore(); err != nil {
			t.Errorf("close store: %v", err)
		}
	})
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	if err := st.UpsertProject(ctx, domain.ProjectRecord{
		ID: "proj", Path: "/repo", RegisteredAt: now,
	}); err != nil {
		t.Fatalf("seed project: %v", err)
	}
	holder, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "proj", Kind: domain.KindWorker,
		Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{
			WorkspacePath:        "/ws/holder",
			ControllerGeneration: "holder-gen",
		},
		Activity:      domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		FirstSignalAt: now, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("seed holder session: %v", err)
	}
	if _, err := st.CreateConversation(ctx, "conv-holder", domain.ConversationScopeSession, "proj", holder.ID, now); err != nil {
		t.Fatalf("seed holder conversation: %v", err)
	}
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "proj", Kind: domain.KindWorker,
		Harness: domain.HarnessClaudeCode, Mode: mode,
		Metadata: domain.SessionMetadata{
			WorkspacePath:          "/ws/session-1",
			Branch:                 "ao/session-1",
			RuntimeHandleID:        "runtime-1",
			RuntimeLaunchID:        "tui-generation-1",
			AgentSessionID:         "native-1",
			AgentSessionIDLaunchID: "tui-generation-1",
			ProviderConversationID: "native-1",
			ControllerGeneration:   "gen-1",
		},
		Activity:      domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		FirstSignalAt: now, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("seed target session: %v", err)
	}
	log := &[]string{}
	runtime := &transitionRuntime{fakeRuntime: &fakeRuntime{}, log: log}
	runtime.aliveByHandle = map[string]bool{"runtime-1": true}
	chat := &hookTransitionChat{
		transitionChat: &transitionChat{
			log:          log,
			supportsChat: true,
			armed:        make(chan domain.SessionInterfaceTransitionPolicy, 1),
			aborted:      make(chan struct{}, 1),
		},
	}
	accounts := newTransitionAccounts(log)
	accounts.bound[created.ID] = "device-claude"
	seq := 0
	m := New(Deps{
		Runtime:   runtime,
		Agents:    singleAgent{agent: transitionAgent{}},
		Workspace: &fakeWorkspace{},
		Store:     hookStore,
		Messenger: &fakeMessenger{},
		Chat:      chat,
		Lifecycle: &sqliteTransitionLifecycle{store: st},
		LookPath:  func(string) (string, error) { return "/bin/true", nil },
		NewLaunchID: func() string {
			seq++
			return fmt.Sprintf("transition-%d", seq)
		},
		BackgroundContext: bgCtx,
	})
	m.SetAgentAccounts(accounts)
	useFastInterfaceTransitionTimings(m)
	return sqliteTransitionFixture{
		manager:   m,
		store:     hookStore,
		runtime:   runtime,
		chat:      chat,
		accounts:  accounts,
		holderID:  holder.ID,
		sessionID: created.ID,
	}
}

func waitTransitionRunDone(t *testing.T, m *Manager, id domain.SessionID) {
	t.Helper()
	m.transitionMu.Lock()
	run := m.transitions[id]
	m.transitionMu.Unlock()
	if run != nil {
		<-run.done
	}
}

func assertNextSwitchCompletes(t *testing.T, m *Manager, st interfaceTransitionStore, id domain.SessionID, target domain.SessionMode, policy domain.SessionInterfaceTransitionPolicy) {
	t.Helper()
	next, err := m.StartInterfaceTransition(context.Background(), id, target, policy, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		t.Fatalf("next switch refused: %v", err)
	}
	waitTransitionRunDone(t, m, id)
	settled, found, err := st.GetSessionInterfaceTransition(context.Background(), next.ID)
	if err != nil || !found || settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("next switch = %+v found=%v err=%v, want completed", settled, found, err)
	}
}

func TestInterfaceTransitionWriterHoldRecordsFinalStateAfter70s(t *testing.T) {
	warm, err := sqlitetest.Open(t.TempDir())
	if err != nil {
		t.Fatalf("warm sqlite template: %v", err)
	}
	if err := warm.Close(); err != nil {
		t.Fatalf("close warm store: %v", err)
	}

	t.Run("fail_after_70s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeTUI)
			var holdDone <-chan error
			fx.store.onCreate = func() {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					time.Sleep(70 * time.Second)
				})
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}

			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found {
				t.Fatalf("read transition: found=%v err=%v", found, err)
			}
			if got.Phase != domain.SessionInterfaceTransitionFailed || got.ErrorCode != "TRANSITION_STATE_FAILED" {
				t.Fatalf("after 70s hold: phase=%s code=%s, want failed TRANSITION_STATE_FAILED", got.Phase, got.ErrorCode)
			}

			assertNextSwitchCompletes(t, fx.manager, fx.store, fx.sessionID, domain.SessionModeChat, domain.SessionInterfaceTransitionDrain)
		})
	})

	t.Run("completes_after_20s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeTUI)
			var holdDone <-chan error
			fx.store.onCreate = func() {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					time.Sleep(20 * time.Second)
				})
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}

			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || got.Phase != domain.SessionInterfaceTransitionCompleted {
				t.Fatalf("after 20s hold: %+v found=%v err=%v, want completed", got, found, err)
			}
		})
	})

	t.Run("source_fence_fail_after_70s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeChat)
			var holdDone <-chan error
			fx.chat.onArm = func() error {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					time.Sleep(70 * time.Second)
				})
				return errors.New("arm gate failed")
			}

			_, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeTUI,
				domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
			if err == nil {
				t.Fatal("expected arm failure")
			}
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}

			latest, found, err := fx.store.GetLatestSessionInterfaceTransition(context.Background(), fx.sessionID)
			if err != nil || !found {
				t.Fatalf("read latest transition: found=%v err=%v", found, err)
			}
			if latest.Phase != domain.SessionInterfaceTransitionFailed || latest.ErrorCode != "SOURCE_FENCE_FAILED" {
				t.Fatalf("after 70s source-fence hold: phase=%s code=%s, want failed SOURCE_FENCE_FAILED", latest.Phase, latest.ErrorCode)
			}

			assertNextSwitchCompletes(t, fx.manager, fx.store, fx.sessionID, domain.SessionModeTUI, domain.SessionInterfaceTransitionInterrupt)
		})
	})

	t.Run("rollback_after_70s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeTUI)
			var holdDone <-chan error
			fx.chat.onStart = func() error {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					time.Sleep(70 * time.Second)
				})
				return errors.New("target chat start failed")
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}

			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || !got.Phase.Terminal() {
				t.Fatalf("after 70s rollback hold: %+v found=%v err=%v, want terminal phase", got, found, err)
			}
			if _, active, err := fx.store.GetActiveSessionInterfaceTransition(context.Background(), fx.sessionID); err != nil || active {
				t.Fatalf("active transition remained after rollback: active=%v err=%v", active, err)
			}
			rec, found, err := fx.store.GetSession(context.Background(), fx.sessionID)
			if err != nil || !found {
				t.Fatalf("read session after rollback: found=%v err=%v", found, err)
			}
			assertNextSwitchCompletes(t, fx.manager, fx.store, fx.sessionID, oppositeSessionMode(rec.Mode), domain.SessionInterfaceTransitionInterrupt)
		})
	})

	t.Run("completed_after_70s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeTUI)
			var holdDone <-chan error
			var holdOnce sync.Once
			fx.store.onAdvance = func(next domain.SessionInterfaceTransitionPhase) {
				if next == domain.SessionInterfaceTransitionCompleted {
					holdOnce.Do(func() {
						holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
							time.Sleep(70 * time.Second)
						})
					})
				}
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}
			fx.store.mu.Lock()
			fx.store.onAdvance = nil
			fx.store.mu.Unlock()

			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || got.Phase != domain.SessionInterfaceTransitionCompleted {
				t.Fatalf("after 70s completion hold: %+v found=%v err=%v, want completed", got, found, err)
			}
		})
	})

	t.Run("cancel_after_70s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeTUI)
			var holdDone <-chan error
			fx.store.onCreate = func() {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					time.Sleep(70 * time.Second)
				})
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			synctest.Wait()

			cancelErr := make(chan error, 1)
			go func() {
				cancelErr <- fx.manager.CancelInterfaceTransition(context.Background(), fx.sessionID)
			}()
			if err := <-cancelErr; err != nil {
				t.Fatalf("cancel behind 70s hold: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}

			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || got.Phase != domain.SessionInterfaceTransitionCancelled {
				t.Fatalf("after 70s cancel hold: %+v found=%v err=%v, want cancelled", got, found, err)
			}

			assertNextSwitchCompletes(t, fx.manager, fx.store, fx.sessionID, domain.SessionModeChat, domain.SessionInterfaceTransitionDrain)
		})
	})

	t.Run("worker_cancel_after_70s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeTUI)
			var holdDone <-chan error
			fx.chat.onPreflight = func() error {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					time.Sleep(70 * time.Second)
				})
				return context.Canceled
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}

			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || got.Phase != domain.SessionInterfaceTransitionCancelled {
				t.Fatalf("after 70s worker cancel hold: %+v found=%v err=%v, want cancelled", got, found, err)
			}

			assertNextSwitchCompletes(t, fx.manager, fx.store, fx.sessionID, domain.SessionModeChat, domain.SessionInterfaceTransitionDrain)
		})
	})

	t.Run("account_switch_fail_and_rollback_after_70s_hold", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			fx := newSQLiteTransitionFixture(context.Background(), t, dataDir, domain.SessionModeTUI)
			var holdDone <-chan error
			fx.store.onCreate = func() {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					time.Sleep(70 * time.Second)
				})
			}

			tr, err := fx.manager.StartAccountTransition(context.Background(), fx.sessionID, "acct-b", domain.SessionInterfaceTransitionDrain)
			if err != nil {
				t.Fatalf("start account transition: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}

			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || got.Phase != domain.SessionInterfaceTransitionFailed || got.ErrorCode != "TRANSITION_STATE_FAILED" {
				t.Fatalf("account fail after 70s hold: %+v found=%v err=%v", got, found, err)
			}

			var rollbackHold <-chan error
			fx.runtime.createErrSequence = []error{errors.New("target account login expired"), nil}
			var holdOnce sync.Once
			fx.store.onAdvance = func(next domain.SessionInterfaceTransitionPhase) {
				if next == domain.SessionInterfaceTransitionFailed {
					holdOnce.Do(func() {
						rollbackHold = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
							time.Sleep(70 * time.Second)
						})
					})
				}
			}

			tr2, err := fx.manager.StartAccountTransition(context.Background(), fx.sessionID, "acct-b", domain.SessionInterfaceTransitionDrain)
			if err != nil {
				t.Fatalf("second account transition refused: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			if err := <-rollbackHold; err != nil {
				t.Fatalf("rollback writer hold: %v", err)
			}
			fx.store.mu.Lock()
			fx.store.onAdvance = nil
			fx.store.mu.Unlock()

			got2, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr2.ID)
			if err != nil || !found || got2.Phase != domain.SessionInterfaceTransitionFailed || got2.ErrorCode != "TARGET_RESUME_FAILED" {
				t.Fatalf("account rollback after 70s hold: %+v found=%v err=%v", got2, found, err)
			}
			if bound := fx.accounts.boundTo(fx.sessionID); bound != "device-claude" {
				t.Fatalf("account binding = %q, want unchanged device-claude", bound)
			}

			tr3, err := fx.manager.StartAccountTransition(context.Background(), fx.sessionID, "acct-b", domain.SessionInterfaceTransitionDrain)
			if err != nil {
				t.Fatalf("third account transition refused: %v", err)
			}
			waitTransitionRunDone(t, fx.manager, fx.sessionID)
			got3, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr3.ID)
			if err != nil || !found || got3.Phase != domain.SessionInterfaceTransitionCompleted {
				t.Fatalf("third account transition = %+v found=%v err=%v, want completed", got3, found, err)
			}
		})
	})

	t.Run("shutdown_during_preflight_keeps_chat_fence", func(t *testing.T) {
		dataDir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			daemonCtx, stopDaemon := context.WithCancel(context.Background())
			defer stopDaemon()
			fx := newSQLiteTransitionFixture(daemonCtx, t, dataDir, domain.SessionModeChat)

			release := make(chan struct{})
			var holdDone <-chan error
			fx.store.onCreate = func() {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					<-release
				})
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeTUI,
				domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			time.Sleep(5 * time.Second)
			synctest.Wait()

			fx.manager.transitionMu.Lock()
			run := fx.manager.transitions[fx.sessionID]
			fx.manager.transitionMu.Unlock()
			if run == nil {
				t.Fatal("expected transition worker to still be waiting in preflight")
			}

			stopDaemon()
			synctest.Wait()

			select {
			case <-run.done:
			default:
				t.Fatal("transition worker kept blocking after daemon shutdown")
			}
			select {
			case <-fx.chat.aborted:
				t.Fatal("daemon shutdown reopened the armed Chat dispatch fence")
			default:
			}

			close(release)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}
			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || !got.Active() {
				t.Fatalf("after shutdown: %+v found=%v err=%v, want active row", got, found, err)
			}
		})
	})

	t.Run("shutdown_while_waiting_recovers_on_restart", func(t *testing.T) {
		dataDir := t.TempDir()
		var sessionID domain.SessionID
		var transitionID string
		synctest.Test(t, func(t *testing.T) {
			daemonCtx, stopDaemon := context.WithCancel(context.Background())
			defer stopDaemon()
			fx := newSQLiteTransitionFixture(daemonCtx, t, dataDir, domain.SessionModeTUI)
			sessionID = fx.sessionID

			release := make(chan struct{})
			var holdDone <-chan error
			fx.store.onCreate = func() {
				holdDone = holdSQLiteWriter(t, fx.store.Store, fx.holderID, time.Now().UTC(), func() {
					<-release
				})
			}

			tr, err := fx.manager.StartInterfaceTransition(context.Background(), fx.sessionID, domain.SessionModeChat,
				domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
			if err != nil {
				t.Fatalf("start transition: %v", err)
			}
			transitionID = tr.ID

			// Advance past the 30 s move timeout so the worker is waiting in finishInterfaceTransition.
			time.Sleep(35 * time.Second)
			synctest.Wait()

			cancelErr := make(chan error, 1)
			go func() {
				cancelErr <- fx.manager.CancelInterfaceTransition(context.Background(), fx.sessionID)
			}()
			synctest.Wait()

			fx.manager.transitionMu.Lock()
			run := fx.manager.transitions[fx.sessionID]
			fx.manager.transitionMu.Unlock()
			if run == nil {
				t.Fatal("expected transition worker to still be waiting for writer")
			}

			stopDaemon()
			synctest.Wait()

			select {
			case <-run.done:
			default:
				t.Fatal("transition worker kept blocking after daemon shutdown")
			}
			select {
			case err := <-cancelErr:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("cancel error on shutdown = %v, want context.Canceled", err)
				}
			default:
				t.Fatal("cancel call kept blocking after daemon shutdown")
			}
			if err := fx.manager.WaitBackgroundWorkers(context.Background()); err != nil {
				t.Fatalf("WaitBackgroundWorkers: %v", err)
			}
			if err := fx.manager.WaitAgentSwitchWorkers(context.Background()); err != nil {
				t.Fatalf("WaitAgentSwitchWorkers: %v", err)
			}

			close(release)
			if err := <-holdDone; err != nil {
				t.Fatalf("writer hold: %v", err)
			}
			got, found, err := fx.store.GetSessionInterfaceTransition(context.Background(), tr.ID)
			if err != nil || !found || !got.Active() {
				t.Fatalf("before restart: %+v found=%v err=%v, want active row for startup recovery", got, found, err)
			}
			if err := fx.store.closeStore(); err != nil {
				t.Fatalf("close store before restart: %v", err)
			}
		})

		reopened, err := sqlite.OpenPreMigrated(dataDir)
		if err != nil {
			t.Fatalf("reopen store: %v", err)
		}
		t.Cleanup(func() {
			if err := reopened.Close(); err != nil {
				t.Errorf("close reopened store: %v", err)
			}
		})
		log := &[]string{}
		rt := &transitionRuntime{fakeRuntime: &fakeRuntime{}, log: log}
		rt.aliveByHandle = map[string]bool{"runtime-1": true}
		chat := &transitionChat{
			log:          log,
			supportsChat: true,
			armed:        make(chan domain.SessionInterfaceTransitionPolicy, 1),
			aborted:      make(chan struct{}, 1),
		}
		reconcileCtx, cancelReconcile := context.WithCancel(context.Background())
		t.Cleanup(cancelReconcile)
		restarted := New(Deps{
			Runtime:           rt,
			Agents:            singleAgent{agent: transitionAgent{}},
			Workspace:         &fakeWorkspace{},
			Store:             reopened,
			Messenger:         &fakeMessenger{},
			Chat:              chat,
			Lifecycle:         &sqliteTransitionLifecycle{store: reopened},
			LookPath:          func(string) (string, error) { return "/bin/true", nil },
			NewLaunchID:       func() string { return "after-restart" },
			BackgroundContext: reconcileCtx,
		})
		useFastInterfaceTransitionTimings(restarted)

		if err := restarted.ReconcileStartupSafety(reconcileCtx); err != nil {
			t.Fatalf("startup recovery: %v", err)
		}
		recovered, found, err := reopened.GetSessionInterfaceTransition(context.Background(), transitionID)
		if err != nil || !found || recovered.Phase != domain.SessionInterfaceTransitionRecovery || recovered.ErrorCode != "DAEMON_RESTARTED" {
			t.Fatalf("recovered = %+v found=%v err=%v, want recovery_required DAEMON_RESTARTED", recovered, found, err)
		}
		assertNextSwitchCompletes(t, restarted, reopened, sessionID, domain.SessionModeChat, domain.SessionInterfaceTransitionDrain)
	})
}

func TestInterfaceTransitionDaemonShutdownDuringPreparePreservesChatDispatchFence(t *testing.T) {
	daemonCtx, stopDaemon := context.WithCancel(context.Background())
	defer stopDaemon()
	m, st, _, chat, _ := newTransitionManager(t, domain.SessionModeChat)
	m.backgroundContext = daemonCtx
	entered := make(chan struct{})
	var prepareCause error
	m.chat = &hookTransitionChat{
		transitionChat: chat,
		onPrepare: func(ctx context.Context) error {
			close(entered)
			<-ctx.Done()
			prepareCause = context.Cause(ctx)
			return ctx.Err()
		},
	}

	tr, err := m.StartInterfaceTransition(context.Background(), "session-1", domain.SessionModeTUI,
		domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		t.Fatalf("start transition: %v", err)
	}
	<-entered

	stopDaemon()
	waitTransitionRunDone(t, m, "session-1")

	if !errors.Is(prepareCause, ports.ErrChatHandoffPreserveFence) {
		t.Fatalf("prepare cancellation cause = %v, want ErrChatHandoffPreserveFence", prepareCause)
	}
	select {
	case <-chat.aborted:
		t.Fatal("daemon shutdown during prepare aborted the Chat dispatch fence")
	default:
	}
	got, found, err := st.GetSessionInterfaceTransition(context.Background(), tr.ID)
	if err != nil || !found || got.Phase != domain.SessionInterfaceTransitionDraining {
		t.Fatalf("transition after shutdown = %+v found=%v err=%v, want active draining", got, found, err)
	}
}
