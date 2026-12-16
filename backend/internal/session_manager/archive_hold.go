package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ChatSettler reports whether a chat has nothing running, queued or waiting.
type ChatSettler interface {
	ChatSettled(ctx context.Context, id domain.SessionID) (bool, error)
}

// HoldsArchive reports whether something in a quiet session is still going: a
// subagent, a queued chat message, an open question, background work, or a
// program in one of its terminals. A chat that cannot be read holds too; a
// terminal that cannot be read does not.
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
	} else if inspector, ok := m.runtime.(ports.WorkloadCommandInspector); ok && rec.Activity.State == domain.ActivityIdle {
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
