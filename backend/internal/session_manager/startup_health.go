package sessionmanager

import (
	"context"
	"os"
	"slices"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// checkSessionHealth observes existing controllers. Startup must never create a
// provider, restore a worktree, or replay a task to discover whether it is alive.
func (m *Manager) checkSessionHealth(ctx context.Context, rec domain.SessionRecord) error {
	// An imported history has no workspace until it is opened; it is not an interrupted spawn.
	if rec.ProvisionState.WithDefault() != domain.SessionProvisionReady || rec.NeedsImportResume() {
		return nil
	}
	if rec.BorrowsWorkspace() {
		return m.checkSubagentHealth(ctx, rec)
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return err
	}
	if legacyInterruptedClientSetup(rec) {
		settled, current, err := m.rollbackLegacyClientSetup(ctx, rec)
		if err != nil || settled {
			return err
		}
		rec = current
	}
	// Preserve cleanup of interrupted spawns that never committed a workspace.
	// Their client request IDs must remain retryable after a daemon crash.
	if rec.Metadata.WorkspacePath == "" ||
		(rec.Metadata.Branch == "" && projectKindForSession(project, rec.ProjectID) != domain.ProjectKindScratch) {
		m.rollbackSpawnSeedRow(ctx, rec.ID)
		return nil
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		if m.chat == nil {
			return errors.WithStack(ports.ErrChatUnsupported)
		}
		if m.chat.HasLiveChatController(rec.ID) {
			return nil
		}
		if rec.Metadata.ProviderConversationID == "" {
			return errors.Errorf("check session %s: %w", rec.ID, ErrIncompleteHandle)
		}
		ws, err := m.workspaceFor(ctx, rec)
		if err != nil {
			return err
		}
		_, err = m.resumeChatController(ctx, "check session", rec, project,
			ws, false, true, "")
		if rec.Kind == domain.KindOrchestrator &&
			(errors.Is(err, ports.ErrChatLaunchChanged) || errors.Is(err, persistenthost.ErrIncompatible)) {
			return m.relaunchChangedOrchestrator(ctx, rec)
		}
		if rec.Kind == domain.KindSubagent && errors.Is(err, persistenthost.ErrIncompatible) {
			return m.stopIncompatibleSubagent(ctx, rec)
		}
		if errors.Is(err, ports.ErrCloudSandboxRemoved) {
			if err := persistenthost.Shutdown(ctx, m.dataDir, string(rec.ID)); err != nil {
				return errors.Errorf("stop session %s of the removed Cloud sandbox: %w", rec.ID, err)
			}
			return m.recordAgentExited(ctx, rec)
		}
		if errors.Is(err, ports.ErrChatHostNotRunning) {
			return m.recordAgentExited(ctx, rec)
		}
		return err
	}
	return m.checkTerminalHealth(ctx, rec)
}

// relaunchChangedOrchestrator replaces an orchestrator whose provider was
// launched for a configuration AO no longer gives it (Orchestrator V2's fixed
// permissions and artifacts-only edits). Such a host can never be adopted, so
// rather than leave the orchestrator stopped until the user resumes it, the old
// host is stopped and the orchestrator starts again once this check ends.
func (m *Manager) relaunchChangedOrchestrator(ctx context.Context, rec domain.SessionRecord) error {
	if !m.canRestartOrchestrator(ctx, rec) {
		return ErrOperationInProgress
	}
	if err := persistenthost.Shutdown(ctx, m.dataDir, string(rec.ID)); err != nil {
		return errors.Errorf("stop orchestrator %s launched with an old configuration: %w", rec.ID, err)
	}
	if err := m.recordAgentExited(ctx, rec); err != nil {
		return err
	}
	if m.backgroundContext == nil {
		// Nothing owns a background resume: the user resumes it.
		return nil
	}
	m.logger.Info("reconcile: relaunching orchestrator whose launch changed", "sessionID", rec.ID)
	go m.resumeAfterReconcile(m.backgroundContext, rec.ID)
	return nil
}

// resumeAfterReconcile resumes a session once the startup check that holds it
// lets go, giving up after a bounded wait.
func (m *Manager) resumeAfterReconcile(ctx context.Context, id domain.SessionID) {
	deadline := time.Now().Add(2 * time.Minute)
	for {
		_, err := m.ResumeAgentWithMode(ctx, id)
		if !errors.Is(err, ErrResumeInProgress) || time.Now().After(deadline) {
			if err != nil {
				m.logger.Warn("reconcile: orchestrator relaunch failed", "sessionID", id, "error", err)
			}
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

// checkTerminalHealth observes a Terminal UI session's runtime at startup,
// for project and bot sessions alike: a live one is kept as it is, a gone one
// is recorded stopped and resumable.
func (m *Manager) checkTerminalHealth(ctx context.Context, rec domain.SessionRecord) error {
	handle := runtimeHandle(rec.Metadata)
	if handle.ID == "" {
		return m.recordTerminalStoppedAtStartup(ctx, rec)
	}
	alive, err := m.runtime.IsAlive(ctx, handle)
	if err != nil {
		return errors.Errorf("check session %s: %w", rec.ID, err)
	}
	if alive {
		// The start hook may fail without stopping the TUI. Keep a live runtime
		// intact; its unverified identity will not qualify for native restore.
		return nil
	}
	return m.recordTerminalStoppedAtStartup(ctx, rec)
}

// recordTerminalStoppedAtStartup keeps a terminal whose runtime ended while AO
// was down (a reboot, a crash, a quit that stopped its agents) stopped and
// resumable, like a Chat whose host is gone. Releasing the launch first stops
// the reaper from reading that death as a crash and archiving the session.
func (m *Manager) recordTerminalStoppedAtStartup(ctx context.Context, rec domain.SessionRecord) error {
	if err := m.releaseTerminalRuntime(ctx, rec); err != nil {
		return errors.Errorf("check session %s: %w", rec.ID, err)
	}
	return m.recordAgentExited(ctx, rec)
}

// defaultStartupChatRetryDelays spaces the reattach attempts for a Chat whose
// startup check failed transiently. Its provider host is still running, so a
// later attempt reconnects to it: no provider is launched and no history moves.
var defaultStartupChatRetryDelays = []time.Duration{
	2 * time.Second, 5 * time.Second, 10 * time.Second, 20 * time.Second,
	30 * time.Second, time.Minute, time.Minute,
}

// retryableStartupChatCheck reports failures a later reattach can succeed past:
// the check's deadline (a busy writer at startup) and an inconclusive host owner
// (a replaced daemon has not detached yet). Anything else needs the user.
func retryableStartupChatCheck(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ports.ErrChatRecoveryInconclusive)
}

// retryStartupChatChecks reattaches Chats whose startup check failed
// transiently. Without it, a live host reads "stopped" until the user clicks
// Resume, even though the next attempt would reconnect immediately. The
// sessions stay "checking" until an attempt settles them, so clients show a
// reconnect in progress instead of offering Resume.
func (m *Manager) retryStartupChatChecks(ctx context.Context, ids []domain.SessionID) {
	for i, delay := range m.startupChatRetryDelays {
		if len(ids) == 0 {
			return
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		final := i == len(m.startupChatRetryDelays)-1
		remaining := ids[:0]
		for _, id := range ids {
			if m.retryStartupChatCheck(ctx, id, final) {
				remaining = append(remaining, id)
			}
		}
		ids = remaining
	}
}

// retryStartupChatCheck makes one reattach attempt and reports whether the
// session still needs another one. Every other outcome settles its readiness.
func (m *Manager) retryStartupChatCheck(ctx context.Context, id domain.SessionID, final bool) bool {
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		if !final && ctx.Err() == nil {
			return true
		}
		m.finishStatusRecovery(ctx, domain.SessionRecord{ID: id}, err)
		return false
	}
	if !found || rec.IsTerminated || rec.HibernatedAt != nil ||
		domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat || m.chat == nil ||
		m.chat.HasLiveChatController(id) {
		// Gone, asleep, or already reattached (for example by Resume).
		m.finishStatusRecovery(ctx, rec, nil)
		return false
	}
	if err := m.beginAgentOperation(ctx, id, agentOperationReconcile); err != nil {
		// A user operation owns the session now; look again after it ends.
		if errors.Is(err, errAgentOperationInProgress) && !final {
			return true
		}
		m.finishStatusRecovery(ctx, rec, err)
		return false
	}
	err = func() error {
		defer m.endAgentOperation(id, agentOperationReconcile)
		recoveryCtx, cancel := context.WithTimeout(ctx, m.statusVerificationLimit)
		defer cancel()
		return m.checkSessionHealth(recoveryCtx, rec)
	}()
	if err == nil {
		m.finishStatusRecovery(ctx, rec, nil)
		m.logger.Info("reconcile: chat reattached on retry", "sessionID", id)
		return false
	}
	retry := retryableStartupChatCheck(err) && !final && ctx.Err() == nil
	if !retry {
		m.finishStatusRecovery(ctx, rec, err)
	}
	m.logger.Warn("reconcile: chat reattach retry failed", "sessionID", id, "retrying", retry, "error", err)
	return retry
}

// legacyInterruptedClientSetup matches a synchronous client start that a build
// from before background branch naming checkpointed setup for and then lost to
// a restart. Nothing creates this state any more; such a start was never
// acknowledged, so it is rolled back to keep its client request retryable.
// ponytail: upgrade path for older builds; delete once they are no longer in use.
func legacyInterruptedClientSetup(rec domain.SessionRecord) bool {
	return rec.ClientRequestID != "" && !rec.ClientRequestCommitted && !rec.IsTerminated &&
		rec.Metadata.RuntimeHandleID == "" && rec.Metadata.ProviderConversationID == "" &&
		slices.ContainsFunc(rec.ProvisionSteps, func(step domain.SessionProvisionStep) bool {
			return step.ID == domain.SessionProvisionStepSetup && step.Status == domain.SessionProvisionStepRunning
		})
}

// rollbackLegacyClientSetup reports settled when the session is gone or was
// rolled back; otherwise it returns the current record for the normal check.
func (m *Manager) rollbackLegacyClientSetup(ctx context.Context, rec domain.SessionRecord) (bool, domain.SessionRecord, error) {
	release := sync.OnceFunc(m.acquireWorkspaceGate(rec.ProjectID))
	defer release()
	ctx = context.WithValue(ctx, spawnWorkspaceGateKey{}, release)
	current, found, err := m.store.GetSession(ctx, rec.ID)
	if err != nil || !found {
		return true, current, err
	}
	// An initial spawn can finish while this pass waits for the project gate.
	if !current.CreatedAt.Equal(rec.CreatedAt) || !legacyInterruptedClientSetup(current) {
		return false, current, nil
	}
	rows, isProject, err := m.workspaceProjectRows(ctx, current)
	if err != nil {
		return true, current, err
	}
	root, err := m.workspaceFor(ctx, current)
	if err != nil {
		return true, current, err
	}
	var info *ports.WorkspaceProjectInfo
	if isProject {
		info = &ports.WorkspaceProjectInfo{Root: root, Worktrees: rows}
	}
	// The old build saved this unacknowledged path; clear it so the seed row
	// can be deleted once the worktree is gone.
	m.clearProvisionedWorkspace(ctx, current.ID, current.Metadata.WorkspacePath)
	m.rollbackSeedSpawnWorkspace(ctx, current, root, info, false, false)
	return true, current, nil
}

func projectOrchestrators(recs []domain.SessionRecord) map[domain.ProjectID][]domain.SessionID {
	projects := make(map[domain.ProjectID][]domain.SessionID)
	for _, rec := range recs {
		if rec.Kind == domain.KindOrchestrator && rec.ProjectID != "" && !rec.IsTerminated {
			projects[rec.ProjectID] = append(projects[rec.ProjectID], rec.ID)
		}
	}
	return projects
}

func (m *Manager) reconcileDuplicateOrchestrators(ctx context.Context, recs []domain.SessionRecord) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for project, ids := range projectOrchestrators(recs) {
		if ctx.Err() != nil {
			return
		}
		if len(ids) > 1 {
			if err := m.parkDuplicateOrchestrators(ctx, project, ids); err != nil {
				m.logger.Warn("startup: project orchestrators need review", "project", project, "error", err)
			}
		}
	}
}

func (m *Manager) parkDuplicateOrchestrators(ctx context.Context, project domain.ProjectID, ids []domain.SessionID) error {
	store, ok := m.store.(interface {
		ProjectConversation(context.Context, domain.ProjectID) (domain.ConversationRecord, error)
	})
	if !ok {
		return domain.ErrNoConversation
	}
	held, err := m.beginAgentOperations(ctx, ids, agentOperationReconcile)
	if err != nil {
		return err
	}
	defer func() {
		for _, id := range held {
			m.endAgentOperation(id, agentOperationReconcile)
		}
	}()
	if len(held) != len(ids) {
		return ErrOperationInProgress
	}
	recs, err := m.store.ListSessions(ctx, project)
	if err != nil {
		return err
	}
	var candidates []domain.SessionRecord
	for _, rec := range recs {
		if rec.Kind != domain.KindOrchestrator || rec.IsTerminated {
			continue
		}
		if rec.ProjectID != project || !slices.Contains(held, rec.ID) || rec.IsTaskPreparation ||
			rec.MoveStarted != "" || rec.MovedTo != nil || rec.ProvisionState.WithDefault() != domain.SessionProvisionReady ||
			rec.Metadata.WorkspacePath == "" || rec.Metadata.Branch == "" {
			return ErrOperationInProgress
		}
		if active, err := m.hasActiveInterfaceTransition(ctx, rec.ID); err != nil {
			return err
		} else if active {
			return ErrInterfaceTransitionInProgress
		}
		candidates = append(candidates, rec)
	}
	if len(candidates) != len(held) {
		return ErrOperationInProgress
	}
	conversation, err := store.ProjectConversation(ctx, project)
	if err != nil {
		return err
	}
	if conversation.ID == "" || conversation.Scope != domain.ConversationScopeProject ||
		conversation.ProjectID != project || !slices.Contains(held, conversation.SessionID) {
		return domain.ErrNoConversation
	}
	for _, rec := range candidates {
		if rec.ID == conversation.SessionID {
			continue
		}
		// Ending the parent would orphan its subagents and invalidate
		// their borrowed workspace during the background health check.
		if slices.ContainsFunc(recs, func(child domain.SessionRecord) bool {
			return child.Kind == domain.KindSubagent && child.ParentSessionID == rec.ID && !child.IsTerminated
		}) {
			return errors.Errorf("orchestrator %s still has a live subagent", rec.ID)
		}
		if err := m.parkIdleOrchestrator(ctx, rec); err != nil {
			return errors.Errorf("park duplicate %s: %w", rec.ID, err)
		}
	}
	return nil
}

func (m *Manager) parkIdleOrchestrator(ctx context.Context, rec domain.SessionRecord) error {
	if rec.Activity.State != domain.ActivityIdle && rec.Activity.State != domain.ActivityExited {
		return ErrSessionTurnActive
	}
	if _, err := os.Stat(m.resumeAfterQuitPath(rec.ID)); !errors.Is(err, os.ErrNotExist) {
		return ErrSessionTurnActive
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeTUI {
		if m.agents == nil {
			return ErrUnknownHarness
		}
		agent, ok := m.agents.Agent(rec.Harness)
		if !ok {
			return ErrUnknownHarness
		}
		if _, detached := agent.(ports.AgentNativeSessionTerminator); detached {
			return errors.New("terminal may have a detached native session")
		}
		ref := ports.FencedRuntimeRef{Handle: runtimeHandle(rec.Metadata), SessionID: rec.ID, Generation: rec.Metadata.RuntimeLaunchID}
		probe := m.runtime.ProbeFencedRuntime(ctx, ref)
		if probe.Liveness != ports.FencedAlive && probe.Liveness != ports.FencedDead {
			return errors.Errorf("runtime ownership uncertain: %s", probe.Reason)
		}
		if probe.Liveness == ports.FencedAlive && !m.startupTerminalIdle(ctx, rec, agent) {
			return ErrSessionTurnActive
		}
	}
	// API input and terminal activity polling are still gated. Reject any
	// change since the project read, including during another host's stop.
	current, found, err := m.store.GetSession(ctx, rec.ID)
	if err != nil {
		return err
	}
	if !found || current.Revision != rec.Revision || current.Activity.State != rec.Activity.State || current.ControllerOwner() != rec.ControllerOwner() {
		return ErrOperationInProgress
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := m.stopAgentController(ctx, rec); err != nil {
		return err
	}
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), terminalIntentBudget)
	defer cancel()
	return m.lcm.MarkTerminated(writeCtx, rec.ID)
}

// A surviving terminal can contain an unsent draft, a prompt accepted
// without a hook or a running command even when the last poll said idle.
func (m *Manager) startupTerminalIdle(ctx context.Context, rec domain.SessionRecord, agent ports.Agent) bool {
	if inspector, ok := agent.(ports.TerminalSurfaceInspector); ok {
		if !m.terminalSurfaceIdle(ctx, rec, inspector) {
			return false
		}
	} else {
		detector, continuous := agent.(ports.ContinuousTerminalActivityDetector)
		composer, checksDraft := agent.(ports.EmptyComposerDetector)
		if !continuous || !detector.ContinuouslyDetectTerminalActivity() || !checksDraft {
			return false
		}
		output, err := m.terminalActivityOutput(ctx, detector, runtimeHandle(rec.Metadata), interfaceTransitionOutputLines)
		if err != nil || !composer.ComposerIsEmpty(output) {
			return false
		}
		if state, known := detector.DetectTerminalActivity(output); !known || state != domain.ActivityIdle {
			return false
		}
	}
	return !runsSupervised(agent) || m.terminalCommandsIdle(ctx, rec)
}

func (m *Manager) canRestartOrchestrator(ctx context.Context, rec domain.SessionRecord) bool {
	recs, err := m.store.ListSessions(ctx, rec.ProjectID)
	if err != nil {
		m.logger.Warn("startup: cannot check project orchestrators", "project", rec.ProjectID, "error", err)
		return false
	}
	ids := projectOrchestrators(recs)[rec.ProjectID]
	return len(ids) == 1 && ids[0] == rec.ID
}
