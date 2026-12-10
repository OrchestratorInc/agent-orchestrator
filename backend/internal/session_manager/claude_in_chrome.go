package sessionmanager

import (
	"context"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// ChatLaunchRestarter stops an idle Chat provider and starts it again in the
// background so a changed launch setting applies.
type ChatLaunchRestarter interface {
	RestartForLaunchChange(ctx context.Context, id domain.SessionID) (bool, error)
}

// claudeInChromeState tracks whether Claude Code chats start with Claude in
// Chrome, and the open chats still to restart since that last changed.
type claudeInChromeState struct {
	mu      sync.Mutex
	mode    func(context.Context) domain.ClaudeInChromeMode
	enabled func(domain.ClaudeInChromeMode) bool
	known   bool
	on      bool
	pending map[domain.SessionID]struct{}
}

// SetClaudeInChrome supplies the app's Claude in Chrome choice and whether a
// Claude launch under a choice gets it, which also reads Claude's own setting.
func (m *Manager) SetClaudeInChrome(mode func(context.Context) domain.ClaudeInChromeMode, enabled func(domain.ClaudeInChromeMode) bool) {
	m.claudeInChrome.mu.Lock()
	defer m.claudeInChrome.mu.Unlock()
	m.claudeInChrome.mode, m.claudeInChrome.enabled = mode, enabled
}

func (m *Manager) claudeInChromeMode(ctx context.Context) domain.ClaudeInChromeMode {
	m.claudeInChrome.mu.Lock()
	mode := m.claudeInChrome.mode
	m.claudeInChrome.mu.Unlock()
	if mode == nil {
		return domain.ClaudeInChromeFollow
	}
	return mode(ctx)
}

// RefreshClaudeInChrome restarts open Claude Code chats in the background
// when whether they get Claude in Chrome changed since it was last checked,
// so a change applies without the user restarting them. The first check only
// records the state. Busy chats restart once their turn ends.
func (m *Manager) RefreshClaudeInChrome(ctx context.Context) {
	m.claudeInChrome.mu.Lock()
	enabled := m.claudeInChrome.enabled
	m.claudeInChrome.mu.Unlock()
	if enabled == nil {
		return
	}
	on := enabled(m.claudeInChromeMode(ctx))
	m.claudeInChrome.mu.Lock()
	changed := m.claudeInChrome.known && m.claudeInChrome.on != on
	m.claudeInChrome.known, m.claudeInChrome.on = true, on
	m.claudeInChrome.mu.Unlock()
	if changed {
		m.logger.Info("Claude in Chrome changed; restarting open Claude Code chats", "enabled", on)
		sessions, err := m.store.ListAllSessions(ctx)
		if err != nil {
			m.logger.Warn("could not list chats to apply Claude in Chrome", "error", err)
			return
		}
		m.claudeInChrome.mu.Lock()
		if m.claudeInChrome.pending == nil {
			m.claudeInChrome.pending = map[domain.SessionID]struct{}{}
		}
		for _, rec := range sessions {
			if claudeChatToRestart(rec) {
				m.claudeInChrome.pending[rec.ID] = struct{}{}
			}
		}
		m.claudeInChrome.mu.Unlock()
	}
	m.restartPendingClaudeChats(ctx)
}

// claudeChatToRestart is a live Claude Code chat whose provider is running.
// A hibernated chat starts with the new setting when it wakes.
func claudeChatToRestart(rec domain.SessionRecord) bool {
	return rec.Harness == domain.HarnessClaudeCode && domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat &&
		!rec.IsTerminated && rec.HibernatedAt == nil
}

func (m *Manager) restartPendingClaudeChats(ctx context.Context) {
	m.claudeInChrome.mu.Lock()
	ids := make([]domain.SessionID, 0, len(m.claudeInChrome.pending))
	for id := range m.claudeInChrome.pending {
		ids = append(ids, id)
	}
	m.claudeInChrome.mu.Unlock()
	for _, id := range ids {
		m.restartClaudeChat(ctx, id)
	}
}

// restartClaudeChat stops an idle chat under the hibernation claim and sets
// off its start with the current setting. A chat that cannot stop yet stays
// pending for its turn end or the next check.
func (m *Manager) restartClaudeChat(ctx context.Context, id domain.SessionID) {
	restarter, ok := m.chat.(ChatLaunchRestarter)
	if !ok {
		return
	}
	rec, err := m.getRecord(ctx, id)
	if err != nil || !claudeChatToRestart(rec) {
		m.doneClaudeChatRestart(id)
		return
	}
	operationCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := m.beginAgentOperation(operationCtx, id, agentOperationHibernate); err != nil {
		m.logger.Debug("chat restart for Claude in Chrome waits: another operation is running", "session", id, "error", err)
		return
	}
	defer m.endAgentOperation(id, agentOperationHibernate)
	if active, err := m.hasActiveInterfaceTransition(operationCtx, id); err != nil || active {
		m.logger.Debug("chat restart for Claude in Chrome waits: interface change in progress", "session", id, "error", err)
		return
	}
	stopped, err := restarter.RestartForLaunchChange(operationCtx, id)
	if err != nil {
		m.logger.Warn("could not restart chat to apply Claude in Chrome", "session", id, "error", err)
		return
	}
	if !stopped {
		m.logger.Debug("chat restart for Claude in Chrome waits: chat is not idle yet", "session", id)
		return
	}
	m.logger.Info("restarting chat in the background to apply Claude in Chrome", "session", id)
	m.doneClaudeChatRestart(id)
}

func (m *Manager) doneClaudeChatRestart(id domain.SessionID) {
	m.claudeInChrome.mu.Lock()
	delete(m.claudeInChrome.pending, id)
	m.claudeInChrome.mu.Unlock()
}

// claudeChatTurnEnded restarts a chat waiting to apply Claude in Chrome once
// it is idle after a turn.
func (m *Manager) claudeChatTurnEnded(id domain.SessionID) {
	m.claudeInChrome.mu.Lock()
	_, pending := m.claudeInChrome.pending[id]
	m.claudeInChrome.mu.Unlock()
	if !pending {
		return
	}
	time.AfterFunc(time.Second, func() {
		ctx, cancel := context.WithTimeout(m.versionContext(), time.Minute)
		defer cancel()
		m.restartClaudeChat(ctx, id)
	})
}
