package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type ChatSettler interface {
	ChatSettled(ctx context.Context, id domain.SessionID) (bool, error)
}

// HoldsArchive treats an unreadable chat as busy, but an unreadable terminal as quiet.
func (m *Manager) HoldsArchive(ctx context.Context, id domain.SessionID) bool {
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return true
	}
	if store, ok := m.store.(interface {
		AwaitsSubagents(context.Context, domain.SessionID) (bool, error)
	}); ok {
		if awaits, err := store.AwaitsSubagents(ctx, id); err != nil || awaits {
			return true
		}
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		if chat, ok := m.chat.(ChatSettler); ok {
			if settled, err := chat.ChatSettled(ctx, id); err != nil || !settled {
				return true
			}
		}
	} else if inspector, ok := m.runtime.(ports.WorkloadCommandInspector); ok && rec.Activity.State != domain.ActivityExited {
		commands, err := inspector.RunningWorkloadCommands(ctx, runtimeHandle(rec.Metadata), ports.SupervisedProcessRef{
			SessionID: id, LaunchID: rec.Metadata.RuntimeLaunchID,
		})
		if err == nil && commands > 0 {
			return true
		}
	}
	m.shellTerminalsMu.Lock()
	shells := m.shellTerminals
	m.shellTerminalsMu.Unlock()
	return shells != nil && shells.RunsProgram(ctx, id)
}
