package sessionmanager

import (
	"context"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ChatUpdateHibernator stops an idle Chat provider so an installer can replace
// its executable.
type ChatUpdateHibernator interface {
	HibernateChatForUpdate(ctx context.Context, id domain.SessionID) (bool, error)
}

// updateStops holds the terminal input gates of terminals stopped for an
// update, so nothing typed is lost before they resume.
type updateStops struct {
	mu     sync.Mutex
	drains map[domain.SessionID]func()
}

func (u *updateStops) hold(id domain.SessionID, release func()) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.drains == nil {
		u.drains = make(map[domain.SessionID]func())
	}
	if previous := u.drains[id]; previous != nil {
		previous()
	}
	u.drains[id] = release
}

func (u *updateStops) release(id domain.SessionID) {
	u.mu.Lock()
	release := u.drains[id]
	delete(u.drains, id)
	u.mu.Unlock()
	if release != nil {
		release()
	}
}

// liveHarnessSessions lists the sessions whose process runs harness.
func (m *Manager) liveHarnessSessions(ctx context.Context, harness domain.AgentHarness) ([]domain.SessionRecord, error) {
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return nil, err
	}
	var live []domain.SessionRecord
	for _, rec := range recs {
		if rec.Harness == harness && !rec.IsTerminated && !rec.IsTaskPreparation &&
			rec.HibernatedAt == nil && rec.Activity.State != domain.ActivityExited {
			live = append(live, rec)
		}
	}
	return live, nil
}

// BusyHarnessSessions lists live sessions of harness that an update may not
// stop yet: starting, taking a turn, waiting for the user, or (for terminals)
// running a command such as a dev server.
func (m *Manager) BusyHarnessSessions(ctx context.Context, harness domain.AgentHarness) ([]domain.SessionWait, error) {
	live, err := m.liveHarnessSessions(ctx, harness)
	if err != nil {
		return nil, err
	}
	var busy []domain.SessionWait
	for _, rec := range live {
		if reason, ok := m.updateBlocker(ctx, rec); ok {
			busy = append(busy, domain.SessionWait{SessionID: rec.ID, Reason: reason})
		}
	}
	return busy, nil
}

func (m *Manager) updateBlocker(ctx context.Context, rec domain.SessionRecord) (domain.SessionWaitReason, bool) {
	switch {
	case rec.ProvisionState.IsProvisioning():
		return domain.SessionWaitStarting, true
	case rec.Activity.State == domain.ActivityActive:
		return domain.SessionWaitWorking, true
	case rec.Activity.State == domain.ActivityBlocked || rec.Activity.State == domain.ActivityWaitingInput:
		return domain.SessionWaitApproval, true
	case rec.Activity.State != domain.ActivityIdle:
		return domain.SessionWaitWorking, true
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeTUI {
		inspector, ok := m.runtime.(ports.WorkloadCommandInspector)
		if !ok {
			return domain.SessionWaitCommand, true
		}
		commands, err := inspector.RunningWorkloadCommands(ctx, runtimeHandle(rec.Metadata), ports.SupervisedProcessRef{
			SessionID: rec.ID, LaunchID: rec.Metadata.RuntimeLaunchID,
		})
		if err != nil || commands > 0 {
			return domain.SessionWaitCommand, true
		}
		// A stopped terminal comes back only by resuming its conversation.
		if !m.terminalResumesNatively(ctx, rec) {
			return domain.SessionWaitResume, true
		}
	}
	return "", false
}

// SessionRuntimeEnv is the environment the session's agent process runs in,
// as the runtime layers it over the daemon's: the project environment,
// provider keys and the session's account. It issues no browser capability,
// for callers that only look the session up through the agent CLI.
func (m *Manager) SessionRuntimeEnv(ctx context.Context, rec domain.SessionRecord) (map[string]string, error) {
	if m.isBotSession(rec) {
		return m.botSessionRuntimeEnv(ctx, rec)
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return nil, err
	}
	return m.runtimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, project.Config.Env, rec.Harness)
}

// terminalResumesNatively reports whether a terminal stopped for an update
// could start again on its own conversation, as resumeAfterUpdate requires:
// the adapter has a restore command and the conversation was persisted.
func (m *Manager) terminalResumesNatively(ctx context.Context, rec domain.SessionRecord) bool {
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return false
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return false
	}
	ref := ports.SessionRef{
		ID:            string(rec.ID),
		WorkspacePath: rec.Metadata.WorkspacePath,
		Metadata:      map[string]string{ports.MetadataKeyAgentSessionID: rec.Metadata.AgentSessionID},
	}
	agentConfig := restoredAgentConfig(rec, project.Config)
	// Adapters that look the conversation up through the CLI need the
	// session's environment: a project-level credential or profile reaches the
	// session, not the daemon. No browser capability is issued for a probe.
	probeEnv, err := m.runtimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, project.Config.Env, rec.Harness)
	if err != nil {
		return false
	}
	_, ok, err = agent.GetRestoreCommand(ctx, ports.RestoreConfig{
		Session: ref, Kind: rec.Kind, DataDir: m.dataDir, Config: agentConfig, Permissions: agentConfig.Permissions,
		Env: probeEnv,
	})
	if err != nil || !ok {
		return false
	}
	env, _, err := m.launchRuntimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, project.Config.Env, rec.Harness)
	if err != nil {
		return false
	}
	m.augmentAgentRuntimeEnv(agent, env)
	_, ok, err = agent.GetRestoreCommand(ctx, ports.RestoreConfig{
		Env: env, Session: ref, Kind: rec.Kind, DataDir: m.dataDir, Config: agentConfig, Permissions: agentConfig.Permissions,
	})
	if err != nil || !ok {
		return false
	}
	return !nativeConversationMissing(ctx, agent, ref, rec.Metadata.AgentSessionID, env)
}

// StopHarnessSessions stops every live session of harness without ending it:
// Chat providers are put to sleep (a message sent meanwhile queues and wakes
// the session afterwards), and terminal agents exit the way ExitAgent exits
// them, with their input held. It stops nothing more once a session turns out
// to be busy, and returns every session it stopped, including one whose stop
// could not be fully recorded, so the caller resumes it.
func (m *Manager) StopHarnessSessions(ctx context.Context, harness domain.AgentHarness) ([]domain.SessionID, error) {
	live, err := m.liveHarnessSessions(ctx, harness)
	if err != nil {
		return nil, err
	}
	var ids []domain.SessionID
	for _, rec := range live {
		stopped, err := m.stopForUpdate(ctx, rec)
		if stopped {
			ids = append(ids, rec.ID)
		}
		if err != nil {
			return ids, errors.Errorf("stop %s for update: %w", rec.ID, err)
		}
	}
	return ids, nil
}

// stopForUpdate reports whether it stopped rec's controller, even when it
// then failed to record that.
func (m *Manager) stopForUpdate(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	if err := m.beginAgentOperation(ctx, rec.ID, agentOperationResume); err != nil {
		return false, err
	}
	defer m.endAgentOperation(rec.ID, agentOperationResume)
	if active, err := m.hasActiveInterfaceTransition(ctx, rec.ID); err != nil || active {
		return false, errors.Join(err, ErrInterfaceTransitionInProgress)
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		hibernator, ok := m.chat.(ChatUpdateHibernator)
		if !ok {
			return false, ErrInterfaceHandoffUnsupported
		}
		stopped, err := hibernator.HibernateChatForUpdate(ctx, rec.ID)
		if err != nil {
			return stopped, err
		}
		if !stopped {
			return false, errors.New("chat has work in progress")
		}
		return true, nil
	}
	lastInputAt, releaseInput := m.beginTerminalInputDrain(rec)
	current, err := m.getRecord(ctx, rec.ID)
	if err == nil && (current.Metadata.RuntimeLaunchID != rec.Metadata.RuntimeLaunchID || !m.terminalIdleForRestart(ctx, current, lastInputAt)) {
		err = errors.New("terminal received input")
	}
	if err == nil {
		if _, busy := m.updateBlocker(ctx, current); busy {
			err = errors.New("terminal became busy")
		}
	}
	// The terminal ends on purpose, as ExitAgent ends it: its launch is
	// recorded as released before the runtime goes, so the reaper never reads
	// the dead runtime as a crash and terminates the session while the update
	// installs.
	moveRecorded, stopAttempted := false, false
	if err == nil {
		err = m.beginVersionMove(ctx, current)
		moveRecorded = err == nil
	}
	if err == nil {
		err = m.releaseTerminalRuntime(ctx, current)
	}
	if err == nil {
		stopAttempted = true
		err = m.stopSourceControllerConclusive(current)
	}
	if err != nil {
		if moveRecorded {
			err = errors.Join(err, m.cancelUnstartedVersionMove(ctx, current, stopAttempted))
		}
		if releaseInput != nil {
			releaseInput()
		}
		return false, err
	}
	if releaseInput != nil {
		m.updateStops.hold(rec.ID, releaseInput)
	}
	// Exited, the session neither counts as live while the update installs nor
	// is reaped; resumeAfterUpdate starts it again.
	if err := m.recordAgentExited(ctx, current); err != nil {
		return true, errors.Errorf("record exit: %w", err)
	}
	return true, m.versionMoveStage(ctx, rec.ID, domain.VersionMoveRetry)
}

// ResumeHarnessSessions starts sessions stopped for an update again on the
// installed release, resuming each conversation natively.
func (m *Manager) ResumeHarnessSessions(ctx context.Context, ids []domain.SessionID) error {
	var errs []error
	for _, id := range ids {
		if err := m.resumeAfterUpdate(ctx, id); err != nil {
			// The sweep that retries failed version moves starts it later, so
			// a transient failure does not leave the session stopped.
			m.versionRetries.note(id)
			m.logger.Warn("could not resume a session after a harness update; retrying", "sessionID", id, "error", err)
			errs = append(errs, errors.Errorf("resume %s after update: %w", id, err))
		} else if err := m.completeVersionMove(ctx, id); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) resumeAfterUpdate(ctx context.Context, id domain.SessionID) error {
	defer m.updateStops.release(id)
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return err
	}
	if rec.IsTerminated {
		return nil
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		// A wake that failed during the install cleared the hibernation mark
		// but started nothing, so only a live provider is already resumed.
		if rec.HibernatedAt == nil && m.chat != nil && m.chat.HasLiveChatController(id) {
			return nil
		}
		if err := m.WakeHibernatedChat(ctx, id); err != nil {
			return err
		}
		// Messages sent while it was stopped stayed queued; deliver them now,
		// as a wake does. A wake that already delivered them leaves none.
		return m.chat.DrainChatQueue(ctx, id)
	}
	if err := m.beginAgentOperation(ctx, id, agentOperationResume); err != nil {
		return err
	}
	defer m.endAgentOperation(id, agentOperationResume)
	releaseHarness, err := m.beginHarnessUse(rec.Harness)
	if err != nil {
		return err
	}
	defer releaseHarness()
	// The input gate stays closed until the new process is up.
	_, err = m.resumeAgentRecordWithPolicy(ctx, "resume after update", rec, true)
	result := "succeeded"
	if err != nil {
		result = "failed"
	}
	m.emitVersionSwitch(rec, "update_when_idle", result)
	return err
}
