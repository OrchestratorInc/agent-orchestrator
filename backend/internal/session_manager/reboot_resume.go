package sessionmanager

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// noteChatStoppedByReboot records a Chat session whose persistent host ended
// in an earlier OS boot. The session is already stopped. The reason is logged
// here, and the startup pass can resume the session when the setting allows.
func (m *Manager) noteChatStoppedByReboot(id domain.SessionID) {
	if m.chatHostStoppedByReboot == nil || !m.chatHostStoppedByReboot(id) {
		return
	}
	m.logger.Info("reconcile: chat stopped by OS restart", "sessionID", id,
		"autoResume", m.resumeChatAfterReboot)
	m.rebootStoppedMu.Lock()
	m.rebootStoppedChats = append(m.rebootStoppedChats, id)
	m.rebootStoppedMu.Unlock()
}

// takeRebootStoppedChats returns and clears the Chat sessions that an OS
// restart stopped.
func (m *Manager) takeRebootStoppedChats() []domain.SessionID {
	m.rebootStoppedMu.Lock()
	defer m.rebootStoppedMu.Unlock()
	ids := m.rebootStoppedChats
	m.rebootStoppedChats = nil
	return ids
}

// resumeChatsAfterReboot resumes each Chat session from its last saved
// provider conversation through the same path as Resume Agent. A failure
// leaves that session stopped, so the principal can resume it.
func (m *Manager) resumeChatsAfterReboot(ctx context.Context, ids []domain.SessionID) {
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		if _, err := m.ResumeAgentWithMode(ctx, id); err != nil {
			m.logger.Warn("reconcile: could not resume chat after OS restart; it stays stopped", "sessionID", id, "error", err)
			continue
		}
		m.logger.Info("reconcile: chat resumed after OS restart", "sessionID", id)
	}
}
