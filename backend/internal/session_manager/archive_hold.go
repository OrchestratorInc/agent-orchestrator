package sessionmanager

import (
	"context"
	"slices"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// ChatSettler reports whether a chat has nothing running, queued or waiting.
type ChatSettler interface {
	ChatSettled(ctx context.Context, id domain.SessionID) (bool, error)
}

func (m *Manager) chatStartPending(rec domain.SessionRecord) bool {
	m.asyncChatSpawnsMu.Lock()
	defer m.asyncChatSpawnsMu.Unlock()
	return rec.ProvisionState.IsProvisioning() || m.asyncChatSpawns[rec.ID] != nil
}

// HoldsArchive counts a failed probe as busy.
func (m *Manager) HoldsArchive(ctx context.Context, id domain.SessionID) bool {
	rec, err := m.getRecord(ctx, id)
	if err != nil || m.chatStartPending(rec) {
		return true
	}
	if m.holdsArchiveNonChat(ctx, rec) {
		return true
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		if chat, ok := m.chat.(ChatSettler); ok {
			if settled, err := chat.ChatSettled(ctx, id); err != nil || !settled {
				return true
			}
		}
	}
	return false
}

func (m *Manager) holdsArchiveNonChat(ctx context.Context, rec domain.SessionRecord) bool {
	if m.awaitsSubagents(ctx, rec.ID) {
		return true
	}
	subagents, err := m.subagentsOf(ctx, rec)
	if err != nil || slices.ContainsFunc(subagents, func(child domain.SessionRecord) bool {
		// A failed start keeps its opening prompt queued for good.
		return !child.IsTerminated && child.ProvisionState != domain.SessionProvisionFailed && m.HoldsArchive(ctx, child.ID)
	}) {
		return true
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		if inspector, ok := m.runtime.(ports.WorkloadCommandInspector); ok && rec.Activity.State != domain.ActivityExited && m.launchesSupervised(rec.Harness) {
			commands, err := inspector.RunningWorkloadCommands(ctx, runtimeHandle(rec.Metadata), ports.SupervisedProcessRef{
				SessionID: rec.ID, LaunchID: rec.Metadata.RuntimeLaunchID,
			})
			if err != nil || commands > 0 {
				return true
			}
		}
	}
	return m.shellRunsProgram(ctx, rec.ID)
}

func (m *Manager) awaitsSubagents(ctx context.Context, id domain.SessionID) bool {
	store, ok := m.store.(interface {
		AwaitsSubagents(context.Context, domain.SessionID) (bool, error)
	})
	if !ok {
		return false
	}
	awaits, err := store.AwaitsSubagents(ctx, id)
	return err != nil || awaits
}

func (m *Manager) shellRunsProgram(ctx context.Context, id domain.SessionID) bool {
	m.shellTerminalsMu.Lock()
	shells := m.shellTerminals
	m.shellTerminalsMu.Unlock()
	return shells != nil && shells.RunsProgram(ctx, id)
}

// launchesSupervised is false for an agent whose commands the runtime can never count.
func (m *Manager) launchesSupervised(harness domain.AgentHarness) bool {
	agent, ok := m.agents.Agent(harness)
	return ok && runsSupervised(agent)
}
