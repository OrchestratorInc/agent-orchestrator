package sessionmanager

import (
	"context"
	"maps"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// ChatLaunchRestarter stops an idle Chat provider and starts it again in the
// background so a changed launch setting applies.
type ChatLaunchRestarter interface {
	RestartForLaunchChange(ctx context.Context, id domain.SessionID) (bool, error)
}

// claudeInChromeLaunchKeys are the launch environment names that decide
// whether Claude gets Claude in Chrome: where its config lives, and its own
// switch.
var claudeInChromeLaunchKeys = []string{"CLAUDE_CONFIG_DIR", "HOME", "CLAUDE_CODE_ENABLE_CFC"}

// claudeChatLaunch is what decides Claude in Chrome for one open chat: the
// deciding part of its launch environment, the folder it runs in, and
// whether it got Claude in Chrome when last checked.
type claudeChatLaunch struct {
	env     map[string]string
	workDir string
	on      bool
}

// claudeInChromeState tracks whether each open Claude Code chat gets Claude in
// Chrome, and the chats still to restart since that changed.
type claudeInChromeState struct {
	mu      sync.Mutex
	mode    func(context.Context) domain.ClaudeInChromeMode
	enabled func(domain.ClaudeInChromeMode, map[string]string, string) bool
	primed  bool
	last    domain.ClaudeInChromeMode
	chats   map[domain.SessionID]claudeChatLaunch
	pending map[domain.SessionID]struct{}
	// restarted counts the chats restarted since the choice last changed.
	restarted int
}

// SetClaudeInChrome supplies the app's Claude in Chrome choice and whether a
// Claude launched under a choice, with a launch environment and working
// folder, gets it, which also reads Claude's own setting.
func (m *Manager) SetClaudeInChrome(mode func(context.Context) domain.ClaudeInChromeMode, enabled func(domain.ClaudeInChromeMode, map[string]string, string) bool) {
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
// whose Claude in Chrome changed since they were last checked, so a change
// applies without the user restarting them. Each chat is judged with its own
// launch environment. The first call only records the app's choice, so the
// daemon can call it before it serves a change. Busy chats restart once their
// turn ends.
func (m *Manager) RefreshClaudeInChrome(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	m.claudeInChrome.mu.Lock()
	enabled, primed, last := m.claudeInChrome.enabled, m.claudeInChrome.primed, m.claudeInChrome.last
	m.claudeInChrome.mu.Unlock()
	if enabled == nil {
		return
	}
	readCtx := context.WithoutCancel(ctx)
	mode := m.claudeInChromeMode(readCtx)
	if !primed {
		m.claudeInChrome.mu.Lock()
		m.claudeInChrome.primed, m.claudeInChrome.last = true, mode
		m.claudeInChrome.mu.Unlock()
		return
	}
	sessions, err := m.store.ListLiveSessions(readCtx)
	if err != nil {
		// Nothing is recorded, so the next check compares from the same point.
		m.logger.Warn("could not list chats to apply Claude in Chrome", "error", err)
		return
	}
	modeChanged := mode != last
	open := map[domain.SessionID]struct{}{}
	for _, rec := range sessions {
		if !claudeChatToRestart(rec) {
			continue
		}
		open[rec.ID] = struct{}{}
		m.claudeInChrome.mu.Lock()
		launch, known := m.claudeInChrome.chats[rec.ID]
		m.claudeInChrome.mu.Unlock()
		if !known {
			var ok bool
			if launch, ok = m.claudeChatLaunch(ctx, rec); !ok {
				// Its launch cannot be judged now, and the change is recorded
				// below, so a restart is what still applies it.
				if modeChanged {
					m.claudeInChrome.mu.Lock()
					m.markClaudeChatPending(rec.ID)
					m.claudeInChrome.mu.Unlock()
				}
				continue
			}
		}
		on := enabled(mode, maps.Clone(launch.env), launch.workDir)
		m.claudeInChrome.mu.Lock()
		// A chat first seen just after the choice changed may have started
		// under the old one, so it restarts too.
		if (known && launch.on != on) || (!known && modeChanged) {
			m.markClaudeChatPending(rec.ID)
		}
		launch.on = on
		if m.claudeInChrome.chats == nil {
			m.claudeInChrome.chats = map[domain.SessionID]claudeChatLaunch{}
		}
		m.claudeInChrome.chats[rec.ID] = launch
		m.claudeInChrome.mu.Unlock()
	}
	m.claudeInChrome.mu.Lock()
	// A stopped chat starts with the current setting, so it is judged afresh.
	for id := range m.claudeInChrome.chats {
		if _, ok := open[id]; !ok {
			delete(m.claudeInChrome.chats, id)
		}
	}
	m.claudeInChrome.last = mode
	if modeChanged {
		m.claudeInChrome.restarted = 0
		logged := string(mode)
		if mode == domain.ClaudeInChromeFollow {
			logged = "follow"
		}
		m.logger.Info("Claude in Chrome setting changed", "mode", logged)
	}
	m.claudeInChrome.mu.Unlock()
	m.restartPendingClaudeChats(ctx)
}

// markClaudeChatPending queues id for a restart. The caller holds the lock.
func (m *Manager) markClaudeChatPending(id domain.SessionID) {
	if m.claudeInChrome.pending == nil {
		m.claudeInChrome.pending = map[domain.SessionID]struct{}{}
	}
	m.claudeInChrome.pending[id] = struct{}{}
}

// forgetClaudeChatLaunch drops what was recorded for a chat that is launching,
// so the next check reads the launch it gets now.
func (m *Manager) forgetClaudeChatLaunch(id domain.SessionID) {
	m.claudeInChrome.mu.Lock()
	delete(m.claudeInChrome.chats, id)
	m.claudeInChrome.mu.Unlock()
}

// claudeChatLaunch builds the part of rec's launch environment that decides
// Claude in Chrome, the way resuming the chat builds it.
func (m *Manager) claudeChatLaunch(ctx context.Context, rec domain.SessionRecord) (claudeChatLaunch, bool) {
	var projectEnv map[string]string
	project, found, err := m.store.GetProject(ctx, string(rec.ProjectID))
	if err != nil {
		return claudeChatLaunch{}, false
	}
	if found {
		projectEnv = project.Config.Env
	}
	env, err := m.runtimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, projectEnv, rec.Harness)
	if err != nil || env == nil {
		return claudeChatLaunch{}, false
	}
	m.applyImportedConfigEnv(ctx, rec, env)
	kept := map[string]string{}
	for key, value := range env {
		for _, name := range claudeInChromeLaunchKeys {
			if strings.EqualFold(key, name) {
				kept[key] = value
			}
		}
	}
	return claudeChatLaunch{env: kept, workDir: rec.Metadata.WorkspacePath}, true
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
	if errors.Is(err, ErrNotFound) || (err == nil && !claudeChatToRestart(rec)) {
		m.doneClaudeChatRestart(id)
		return
	}
	if err != nil {
		m.logger.Debug("chat restart for Claude in Chrome waits: session unreadable", "session", id, "error", err)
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
		m.logger.Warn("could not restart chat cleanly to apply Claude in Chrome", "session", id, "error", err)
	}
	if !stopped {
		if err == nil {
			m.logger.Debug("chat restart for Claude in Chrome waits: chat is not idle yet", "session", id)
		}
		return
	}
	m.logger.Info("restarting chat in the background to apply Claude in Chrome", "session", id)
	m.claudeInChrome.mu.Lock()
	m.claudeInChrome.restarted++
	m.claudeInChrome.mu.Unlock()
	m.doneClaudeChatRestart(id)
}

// ClaudeInChromeProgress reports how far open Claude Code chats are in taking
// the current Claude in Chrome choice, as of the last check.
func (m *Manager) ClaudeInChromeProgress() domain.ClaudeInChromeProgress {
	m.claudeInChrome.mu.Lock()
	defer m.claudeInChrome.mu.Unlock()
	open := len(m.claudeInChrome.chats)
	for id := range m.claudeInChrome.pending {
		if _, known := m.claudeInChrome.chats[id]; !known {
			open++
		}
	}
	return domain.ClaudeInChromeProgress{Open: open, Restarting: len(m.claudeInChrome.pending), Restarted: m.claudeInChrome.restarted}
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
