package sessionmanager

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// StartAccountTransition moves the session's agent to accountID through the
// same durable handoff as an interface switch, so a move either completes or
// leaves the session on its old account:
//
//  1. While the current agent keeps running, everything that can fail without
//     touching the conversation is checked: the account's login, launch auth
//     in its environment, and that its folder can see the conversation.
//  2. The current turn drains (or, with the interrupt policy, is cancelled) and
//     the agent stops; a provider allows one live writer per conversation.
//  3. The same conversation resumes under the new account.
//  4. Only then does the session's binding change. A failure before that stops
//     whatever started and restarts the agent on the old account.
//
// The caller gets the transition at once; the handoff runs in the background.
func (m *Manager) StartAccountTransition(
	ctx context.Context,
	id domain.SessionID,
	accountID string,
	policy domain.SessionInterfaceTransitionPolicy,
) (domain.SessionInterfaceTransition, error) {
	return m.startAccountTransition(ctx, id, accountID, policy, false)
}

// accountMoveResumer is the Chat side of a move that resumes a stopped request.
type accountMoveResumer interface {
	UsageLimitedTurnID(context.Context, domain.SessionID) (string, error)
	ResumePending(ctx context.Context, id domain.SessionID, turnID string) (bool, error)
	ResumeUsageLimitedTurn(ctx context.Context, id domain.SessionID, turnID, accountID string, harness domain.AgentHarness) error
	DrainChatQueueOnAccount(ctx context.Context, id domain.SessionID, accountID string) error
}

// ErrResumeTurnChanged is a move whose stopped request ran again before the source was armed.
var ErrResumeTurnChanged = errors.New("the stopped request ran again while the move was starting, so the session was not moved. Check the chat before trying again")

// StartAccountTransitionToResume is StartAccountTransition for a caller that
// then resumes the request a usage limit stopped: on the new account, queued
// messages wait for that request. It refuses when no request stopped at one.
func (m *Manager) StartAccountTransitionToResume(ctx context.Context, id domain.SessionID, accountID string) (domain.SessionInterfaceTransition, error) {
	return m.startAccountTransition(ctx, id, accountID, domain.SessionInterfaceTransitionDrain, true)
}

func (m *Manager) startAccountTransition(
	ctx context.Context,
	id domain.SessionID,
	accountID string,
	policy domain.SessionInterfaceTransitionPolicy,
	resume bool,
) (domain.SessionInterfaceTransition, error) {
	if !policy.Valid() {
		return domain.SessionInterfaceTransition{}, errors.Errorf("transition policy %q is invalid", policy)
	}
	if m.agentAccounts == nil {
		return domain.SessionInterfaceTransition{}, ports.ErrAgentAccountUnknown
	}
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return domain.SessionInterfaceTransition{}, ErrInterfaceHandoffUnsupported
	}
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if !found {
		return domain.SessionInterfaceTransition{}, ErrNotFound
	}
	if rec.IsTerminated {
		return domain.SessionInterfaceTransition{}, ErrTerminated
	}
	if err := m.refuseMoved(ctx, id); err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if interfaceWorkspaceUnavailable(rec) {
		return domain.SessionInterfaceTransition{}, errors.Errorf("%w: session %s", ErrInterfaceWorkspaceUnavailable, id)
	}
	current, err := m.agentAccounts.SessionAccountID(ctx, id, rec.Harness)
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if current == "" {
		return domain.SessionInterfaceTransition{}, ports.ErrAgentAccountProviderMismatch
	}
	if current == accountID {
		return domain.SessionInterfaceTransition{}, ports.ErrAgentAccountUnchanged
	}
	// Refuse an unusable account before claiming the session, so a wrong pick
	// never interrupts the running agent.
	if err := m.agentAccounts.ValidateAccount(ctx, rec.Harness, accountID); err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if err := m.refuseImportPinnedMove(ctx, rec, accountID); err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if isIsolatedClaudeToDevice(rec, accountID) {
		return domain.SessionInterfaceTransition{}, errors.Errorf("%w: %w", ports.ErrAgentAccountUnshared, ports.ErrAgentAccountSavedRequired)
	}
	probeAccountID := ""
	if isIsolatedClaudeSession(rec) {
		probeAccountID = accountID
	}
	nativeID, err := m.handoffNativeConversationIDForAccount(ctx, rec, probeAccountID)
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	var resumeTurnID string
	var resumeHarness domain.AgentHarness
	if resume {
		resumeHarness = rec.Harness
		chat, ok := m.chat.(accountMoveResumer)
		if !ok {
			return domain.SessionInterfaceTransition{}, ErrInterfaceHandoffUnsupported
		}
		if resumeTurnID, err = chat.UsageLimitedTurnID(ctx, id); err != nil {
			return domain.SessionInterfaceTransition{}, err
		}
	}
	mode := domain.NormalizeSessionMode(rec.Mode)
	now := m.clock()
	transition, created, err := store.CreateSessionInterfaceTransition(ctx, domain.SessionInterfaceTransition{
		ID: m.newLaunchID(), SessionID: id, SourceMode: mode, TargetMode: mode,
		Policy: policy, HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict,
		Phase: domain.SessionInterfaceTransitionRequested, NativeConversationID: nativeID,
		SourceAccountID: current, TargetAccountID: accountID, CreatedAt: now, UpdatedAt: now,
		ResumeTurnID: resumeTurnID, ResumeHarness: resumeHarness,
	})
	if err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	if !created {
		return transition, ErrInterfaceTransitionInProgress
	}
	if err := m.launchInterfaceTransition(ctx, transition); err != nil {
		return domain.SessionInterfaceTransition{}, err
	}
	return transition, nil
}

// preflightAccountTarget checks, while the source still runs, that the target
// account can resume this conversation.
func (m *Manager) preflightAccountTarget(
	ctx context.Context,
	rec domain.SessionRecord,
	transition domain.SessionInterfaceTransition,
) error {
	if err := m.agentAccounts.ValidateAccount(ctx, rec.Harness, transition.TargetAccountID); err != nil {
		return err
	}
	if err := m.refuseImportPinnedMove(ctx, rec, transition.TargetAccountID); err != nil {
		return err
	}
	if isIsolatedClaudeToDevice(rec, transition.TargetAccountID) {
		return errors.Errorf("%w: %w", ports.ErrAgentAccountUnshared, ports.ErrAgentAccountSavedRequired)
	}
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return ErrUnknownHarness
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return err
	}
	env, err := m.runtimeEnvOnAccount(rec, project.Config.Env, transition.TargetAccountID)
	if err != nil {
		return err
	}
	config := restoredAgentConfig(rec, project.Config)
	pinRuntimePermissionEnv(env, config.Permissions)
	m.augmentAgentRuntimeEnv(agent, env)
	if err := m.preflightLaunchAuth(ctx, agent, rec, env); err != nil {
		return err
	}
	// Account folders link their history to the computer's own, so the target
	// sees the conversation. Prove it rather than find out after the stop.
	if transition.NativeConversationID != "" {
		if probe, ok := agent.(ports.AgentInterfaceHandoffHistoryProbe); ok {
			exists, probeErr := probe.NativeConversationExists(ctx, ports.SessionRef{
				ID: string(rec.ID), WorkspacePath: rec.Metadata.WorkspacePath,
				Metadata: map[string]string{ports.MetadataKeyAgentSessionID: transition.NativeConversationID},
			}, transition.NativeConversationID, env)
			if probeErr != nil {
				return errors.Errorf("%w: %w", ErrNativeConversationUnverified, probeErr)
			}
			if !exists {
				return errors.Errorf("%w: the account's folder cannot see this conversation", ErrNativeConversationMissing)
			}
		}
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		if m.chat == nil {
			return errors.WithStack(ports.ErrChatUnsupported)
		}
		return m.chat.PreflightChat(ctx, rec.Harness, config.Permissions)
	}
	return m.preflightTerminalLaunch(ctx, agent, rec, project, transition.NativeConversationID, env)
}

func isIsolatedClaudeSession(rec domain.SessionRecord) bool {
	return rec.Harness == domain.HarnessClaudeCode && strings.TrimSpace(rec.Metadata.ClaudeHistoryDir) != ""
}

func isIsolatedClaudeToDevice(rec domain.SessionRecord, accountID string) bool {
	return isIsolatedClaudeSession(rec) && accountID == domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
}

// refuseImportPinnedMove refuses moving an imported agy session to a saved
// account whose folder is not the import's own: agy resumes an import with the
// import's folder as its --gemini_dir, whatever the account, so the session
// would record an account its agent never signs in as. A move to the
// computer's own login is allowed; that login is the one agy uses there. Once
// the session runs another conversation than the imported one, its launches
// use the account's folder again, as applyImportedConfigEnv decides.
func (m *Manager) refuseImportPinnedMove(ctx context.Context, rec domain.SessionRecord, accountID string) error {
	if rec.Harness != domain.HarnessAgy || rec.Metadata.ImportSource == nil ||
		rec.Metadata.ProviderConversationID != importedNativeRef(rec.Metadata.ImportSource).NativeSessionID {
		return nil
	}
	env, err := m.agentAccounts.SessionLaunchEnvWith(ctx, rec.ID, rec.Harness, accountID)
	if err != nil {
		return err
	}
	home := strings.TrimSpace(env[agy.GeminiHomeEnv])
	if home == "" || sameDirectory(home, importedNativeRef(rec.Metadata.ImportSource).ConfigDir) {
		return nil
	}
	return errors.WithStack(ports.ErrAgentAccountImportPinned)
}

// beginImportedComputerLogin starts an imported agy session's launch on the
// computer's own login when the import's folder replaces its account's: that
// folder holds no account's file sign-in, so agy signs in there with the
// computer's login. Only an agent launch calls it, before it builds the
// launch's environment, which reads the account override this sets; nothing is
// recorded yet. The launch defers release and calls commit once its agent is
// live, so a launch that fails first leaves the session on its account. Checks
// made while the session's agent still runs change nothing, and inside an
// account move, which owns the override and commits its own target, both are
// no-ops.
func (m *Manager) beginImportedComputerLogin(ctx context.Context, rec domain.SessionRecord) (commit func(context.Context), release func()) {
	commit, release = func(context.Context) {}, func() {}
	if m.agentAccounts == nil || rec.ID == "" || rec.Harness != domain.HarnessAgy || rec.Metadata.ImportSource == nil || m.accountOverride(rec.ID) != "" {
		return commit, release
	}
	device := domain.DeviceAgentAccountID(domain.AgentAccountProviderAgy)
	current, err := m.agentAccounts.SessionAccountID(ctx, rec.ID, rec.Harness)
	if err != nil {
		m.logger.Warn("imported agy session kept on its account: its account could not be read", "session", rec.ID, "error", err)
		return commit, release
	}
	// Only an account whose folder the import's replaces: refuseImportPinnedMove
	// is exactly that test.
	if current == "" || current == device || !errors.Is(m.refuseImportPinnedMove(ctx, rec, current), ports.ErrAgentAccountImportPinned) {
		return commit, release
	}
	m.setAccountOverride(rec.ID, device)
	released := false
	release = func() {
		if released {
			return
		}
		released = true
		m.accountOverrideMu.Lock()
		defer m.accountOverrideMu.Unlock()
		if m.accountOverrides[rec.ID] == device {
			delete(m.accountOverrides, rec.ID)
		}
	}
	commit = func(ctx context.Context) {
		if err := m.agentAccounts.CommitSession(ctx, rec.ID, rec.Harness, device); err != nil {
			m.logger.Warn("imported agy session runs on the computer's login but still names its account: the login could not be recorded", "session", rec.ID, "error", err)
		}
		release()
	}
	return commit, release
}

// dropImportedAccountSignIn drops the account's file-storage switch from an
// imported agy launch that runs in the import's own folder on the computer's
// login: the account override a launch or move sets, or else the session's
// record. While neither names that login, the switch stays: agy asks for the
// account's sign-in rather than run on the computer's login unannounced. It
// only reads.
func (m *Manager) dropImportedAccountSignIn(ctx context.Context, rec domain.SessionRecord, env map[string]string) {
	if m.agentAccounts != nil && rec.ID != "" {
		current := m.accountOverride(rec.ID)
		if current == "" {
			var err error
			if current, err = m.agentAccounts.SessionAccountID(ctx, rec.ID, rec.Harness); err != nil {
				return
			}
		}
		if current != "" && current != domain.DeviceAgentAccountID(domain.AgentAccountProviderAgy) {
			return
		}
	}
	deleteProtectedEnv(env, agy.FileTokenEnv, envKeysCaseInsensitive)
}

// markAccountSwitch tells the conversation that a move which stopped the turn
// in progress is why that turn ended, so the chat shows the switch instead of
// a failure. Best-effort: the move has already committed.
func (m *Manager) markAccountSwitch(ctx context.Context, rec domain.SessionRecord, transition domain.SessionInterfaceTransition) {
	if transition.Policy != domain.SessionInterfaceTransitionInterrupt || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return
	}
	marker, ok := m.chat.(interface {
		MarkAccountSwitch(context.Context, domain.SessionID, string) error
	})
	if !ok {
		return
	}
	if err := marker.MarkAccountSwitch(ctx, rec.ID, transition.TargetAccountID); err != nil {
		m.logger.Warn("account transition: stopped turn not marked as switched", "sessionID", rec.ID, "transition", transition.ID, "error", err)
	}
}

// accountMoveResumeGrace is how long the caller has to resume the stopped request
// after the move, before the daemon does. The caller polls every second.
var accountMoveResumeGrace = 15 * time.Second

// queueWaitsForResume holds the queue when its state cannot be read: delivering
// it could run on the account that is at its limit.
func (m *Manager) queueWaitsForResume(ctx context.Context, id domain.SessionID, since time.Time) bool {
	chat, ok := m.chat.(interface {
		QueueWaitsForResume(context.Context, domain.SessionID, time.Time) (bool, error)
	})
	if !ok {
		return false
	}
	waits, err := chat.QueueWaitsForResume(ctx, id, since)
	if err != nil {
		m.logger.Warn("account transition: queue kept, its wait for a resume is unknown", "sessionID", id, "error", err)
	}
	return waits || err != nil
}

// finishAccountMoveResume resumes the request the move was asked to resume, then
// delivers the queue. A caller that gave up, or a daemon that restarted, still
// owes it, so it is the same turn on the same account and agent. While it cannot,
// the queue waits behind the request. A later completed move takes both over; a
// failed one hands them back. False leaves it to a later attempt.
func (m *Manager) finishAccountMoveResume(store interfaceTransitionStore, transition domain.SessionInterfaceTransition) bool {
	if !m.claimAccountMoveResume(transition.ID) {
		return false
	}
	defer m.releaseAccountMoveResume(transition.ID)
	finished := false
	finish := func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), interfaceTransitionStepLimit)
		defer cancel()
		err := store.FinishSessionInterfaceTransitionResume(ctx, transition.ID)
		if err != nil {
			m.logger.Warn("account transition: resume not recorded as finished", "sessionID", transition.SessionID, "transition", transition.ID, "error", err)
		}
		finished = err == nil
		return finished
	}
	chat, ok := m.chat.(accountMoveResumer)
	if !ok || transition.Phase == domain.SessionInterfaceTransitionFailed || transition.Phase == domain.SessionInterfaceTransitionCancelled {
		return finish()
	}
	grace := accountMoveResumeGrace
	wait := grace
	if !transition.CompletedAt.IsZero() {
		wait = min(grace, max(0, grace-m.clock().Sub(transition.CompletedAt)))
	}
	resumeAt := time.Now().Add(wait)
	giveUp := resumeAt.Add(3 * grace)
	var drainAt time.Time
	step := func() (done bool) {
		ctx, cancel := context.WithTimeout(context.Background(), interfaceTransitionStepLimit)
		defer cancel()
		if !finished {
			if move, _, err := store.GetSessionInterfaceTransition(ctx, transition.ID); err == nil && move.ResumeTurnID == "" {
				finished = true
				return true
			}
			rec, found, err := m.store.GetSession(ctx, transition.SessionID)
			if err == nil && (!found || rec.IsTerminated) {
				return finish()
			}
			latest, _, latestErr := store.GetLatestSessionInterfaceTransition(ctx, transition.SessionID)
			if latestErr == nil && latest.ID != transition.ID {
				if latest.Phase == domain.SessionInterfaceTransitionCompleted {
					return finish()
				}
				if !latest.Phase.Terminal() {
					giveUp = time.Now().Add(3 * grace)
					return false
				}
			}
			if err == nil && rec.HibernatedAt == nil && !m.chat.HasLiveChatController(transition.SessionID) {
				return true
			}
			pending := true
			if err = errors.Join(err, latestErr); err == nil {
				pending, err = chat.ResumePending(ctx, transition.SessionID, transition.ResumeTurnID)
			}
			if err != nil || pending {
				if time.Now().Before(resumeAt) {
					return false
				}
				if err := chat.ResumeUsageLimitedTurn(ctx, transition.SessionID, transition.ResumeTurnID, transition.TargetAccountID, transition.ResumeHarness); err != nil {
					m.logger.Warn("account transition: usage-limited request not resumed", "sessionID", transition.SessionID, "transition", transition.ID, "error", err)
					resumeAt = time.Now().Add(grace)
					return errors.Is(err, ports.ErrAgentAccountChanged) && finish()
				}
			}
			if !finish() {
				return false
			}
		}
		if time.Now().Before(drainAt) {
			return false
		}
		if err := chat.DrainChatQueueOnAccount(ctx, transition.SessionID, transition.TargetAccountID); err != nil {
			m.logger.Warn("account transition: queued messages not delivered", "sessionID", transition.SessionID, "transition", transition.ID, "error", err)
			drainAt = time.Now().Add(grace)
			return errors.Is(err, ports.ErrAgentAccountChanged)
		}
		return true
	}
	for !step() {
		if !time.Now().Before(giveUp) {
			return finished || finish()
		}
		time.Sleep(interfaceTransitionPoll)
	}
	return finished
}

// dropAccountMoveResume cancels the resume an account move still owes the
// session: ending it, or stopping its agent on purpose, takes that request back.
func (m *Manager) dropAccountMoveResume(ctx context.Context, id domain.SessionID) error {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return nil
	}
	awaiting, err := store.ListSessionInterfaceTransitionsAwaitingResume(ctx)
	if err != nil {
		return err
	}
	for _, move := range awaiting {
		if move.SessionID != id {
			continue
		}
		if err := store.FinishSessionInterfaceTransitionResume(ctx, move.ID); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) claimAccountMoveResume(transitionID string) bool {
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	if m.resumingMoves[transitionID] {
		return false
	}
	if m.resumingMoves == nil {
		m.resumingMoves = map[string]bool{}
	}
	m.resumingMoves[transitionID] = true
	return true
}

func (m *Manager) releaseAccountMoveResume(transitionID string) {
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	delete(m.resumingMoves, transitionID)
}

func (m *Manager) deliverQueuedAfterAccountMove(transition domain.SessionInterfaceTransition) {
	if !transition.AccountMove() || transition.SourceMode != domain.SessionModeChat || m.chat == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), interfaceTransitionStepLimit)
	defer cancel()
	if err := m.chat.DrainChatQueue(ctx, transition.SessionID); err != nil {
		m.logger.Warn("account transition: messages sent during the move not delivered",
			"sessionID", transition.SessionID, "transition", transition.ID, "error", err)
	}
}

// runtimeEnvOnAccount is runtimeEnv as the session's agent would get it on
// accountID, for checks made before the move. It leaves the account override
// alone: the source agent still runs, and a restart of it must keep its own
// account. An account env that cannot be resolved fails the check: the env
// would name another login, and every probe below would pass against it.
func (m *Manager) runtimeEnvOnAccount(rec domain.SessionRecord, projectEnv map[string]string, accountID string) (map[string]string, error) {
	return m.runtimeEnvChecked(rec.ID, rec.ProjectID, rec.IssueID, projectEnv, accountID, rec.Harness)
}

// ExitAgentsOnAccount stops every running agent that uses accountID, before the
// account is removed. Each session stays, its agent exited; opening it resumes
// it on the default account, and a move takes it to another one.
func (m *Manager) ExitAgentsOnAccount(ctx context.Context, accountID string) error {
	if m.agentAccounts == nil {
		return nil
	}
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	var (
		errs  []error
		errMu sync.Mutex
		wg    sync.WaitGroup
	)
	fail := func(err error) {
		errMu.Lock()
		defer errMu.Unlock()
		errs = append(errs, err)
	}
	for _, rec := range recs {
		if rec.IsTerminated {
			continue
		}
		bound, err := m.agentAccounts.SessionAccountID(ctx, rec.ID, rec.Harness)
		if err != nil {
			fail(err)
			continue
		}
		if bound != accountID {
			continue
		}
		// A launch already underway (a resume, a spawn, a move) may have read the
		// account's folder before the removal began; the session still reads as
		// exited until its agent reports. Refuse rather than delete the folder
		// under it: a retry after it settles stops it like any running agent.
		if m.launchInFlight(rec.ID) {
			fail(errors.Errorf("session %s is starting its agent on the account", rec.ID))
			continue
		}
		if rec.Activity.State == domain.ActivityExited {
			continue
		}
		wg.Go(func() {
			if _, err := m.ExitAgent(ctx, rec.ID); err != nil && !errors.Is(err, ErrAgentExited) {
				fail(err)
			}
		})
	}
	wg.Wait()
	return errors.Join(errs...)
}

// launchInFlight reports an agent operation, a transition or an asynchronous
// chat spawn that may still be starting an agent for the session.
func (m *Manager) launchInFlight(id domain.SessionID) bool {
	if m.SessionMutationInProgress(id) {
		return true
	}
	m.asyncChatSpawnsMu.Lock()
	defer m.asyncChatSpawnsMu.Unlock()
	_, starting := m.asyncChatSpawns[id]
	return starting
}

// The account override makes the session's launches use accountID instead of
// its binding while an account transition starts the agent there, before the
// binding commits. Transitions own the session, so only their launch reads it.
func (m *Manager) setAccountOverride(id domain.SessionID, accountID string) {
	m.accountOverrideMu.Lock()
	defer m.accountOverrideMu.Unlock()
	if m.accountOverrides == nil {
		m.accountOverrides = map[domain.SessionID]string{}
	}
	m.accountOverrides[id] = accountID
}

func (m *Manager) clearAccountOverride(id domain.SessionID) {
	m.accountOverrideMu.Lock()
	defer m.accountOverrideMu.Unlock()
	delete(m.accountOverrides, id)
}

func (m *Manager) accountOverride(id domain.SessionID) string {
	m.accountOverrideMu.Lock()
	defer m.accountOverrideMu.Unlock()
	return m.accountOverrides[id]
}
