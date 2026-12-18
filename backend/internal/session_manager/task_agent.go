package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// taskAgentSendWait is how long a send waits for an early agent that is still
// starting before it gives up on it and starts its own.
const taskAgentSendWait = time.Second

// earlyAgent is the chat agent started for a prepared task before its first
// send, with everything a send has to match to use it.
type earlyAgent struct {
	harness           domain.AgentHarness
	agentConfig       ports.AgentConfig
	accountID         string
	fastMode          bool
	autoCompactWindow string
	systemPrompt      string
}

func (a *earlyAgent) matches(b *earlyAgent) bool { return a != nil && reflect.DeepEqual(a, b) }

// StartTaskAgent starts cfg's agent in an unclaimed preparation's worktree, in
// the background, so the first send finds it running. A later call replaces
// the choice. Only one preparation has an agent at a time: each is a process
// the user may never send to.
func (m *Manager) StartTaskAgent(token domain.TaskPreparationToken, cfg ports.SpawnConfig) {
	m.changeTaskAgent(token, &cfg)
}

// StopTaskAgent stops an unclaimed preparation's agent and keeps its worktree.
func (m *Manager) StopTaskAgent(token domain.TaskPreparationToken) {
	m.changeTaskAgent(token, nil)
}

func (m *Manager) changeTaskAgent(token domain.TaskPreparationToken, cfg *ports.SpawnConfig) {
	token = domain.TaskPreparationToken(strings.TrimSpace(string(token)))
	for _, apply := range m.recordTaskAgentChoice(token, cfg) {
		m.runInBackground(apply)
	}
}

func (m *Manager) recordTaskAgentChoice(token domain.TaskPreparationToken, cfg *ports.SpawnConfig) []func() {
	m.taskPreparationsMu.Lock()
	defer m.taskPreparationsMu.Unlock()
	if m.taskPreparations[token] == nil {
		return nil
	}
	var work []func()
	for key, prep := range m.taskPreparations {
		want := cfg
		if key != token {
			if cfg == nil {
				continue
			}
			want = nil
		}
		prep.agentChoice++
		choice := prep.agentChoice
		if prep.cancelAgentStart != nil {
			prep.cancelAgentStart()
		}
		work = append(work, func() { m.applyTaskAgent(m.backgroundContext, prep, want, choice) })
	}
	return work
}

func (m *Manager) applyTaskAgent(ctx context.Context, prep *taskPreparation, cfg *ports.SpawnConfig, choice int) {
	select {
	case <-prep.done:
	case <-ctx.Done():
		return
	}
	prep.agentMu.Lock()
	defer prep.agentMu.Unlock()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	m.taskPreparationsMu.Lock()
	current := m.taskPreparations[domain.TaskPreparationToken(prep.record.ID)] == prep && !prep.cancelled && prep.agentChoice == choice
	if current {
		prep.cancelAgentStart = cancel
	}
	m.taskPreparationsMu.Unlock()
	if !current || prep.err != nil || prep.workspace.Path == "" {
		return
	}
	if err := m.startTaskAgent(ctx, prep, cfg); err != nil && ctx.Err() == nil {
		m.logger.Warn("start prepared task's agent", "sessionID", prep.record.ID, "error", err)
	}
}

func (m *Manager) interruptTaskAgentStart(prep *taskPreparation) {
	m.taskPreparationsMu.Lock()
	defer m.taskPreparationsMu.Unlock()
	if prep.cancelAgentStart != nil {
		prep.cancelAgentStart()
	}
}

// startTaskAgent leaves prep with cfg's agent, or with none when cfg is nil or
// must start on send. The caller holds prep.agentMu.
func (m *Manager) startTaskAgent(ctx context.Context, prep *taskPreparation, cfg *ports.SpawnConfig) error {
	if cfg == nil || !m.canStartTaskAgentEarly(ctx, prep.project, cfg) {
		return m.stopTaskAgent(ctx, prep)
	}
	id := prep.record.ID
	spawn := *cfg
	spawn.ProjectID = domain.ProjectID(prep.project.ID)
	spawn.Harness = effectiveHarness(spawn.Harness, spawn.Kind, prep.project.Config)
	spawn.RequestedMode = domain.SessionModeChat
	resolved, err := m.resolveAgentConfig(ctx, spawn, prep.project.Config)
	if err != nil {
		return errors.Join(err, m.stopTaskAgent(ctx, prep))
	}
	spawn.AgentConfig, spawn.AgentConfigResolved = resolved, true
	if m.agentAccounts != nil {
		if err := m.agentAccounts.BindSession(ctx, id, spawn.Harness, spawn.AgentAccountID); err != nil {
			return errors.Join(err, m.stopTaskAgent(ctx, prep))
		}
	}
	m.reserveArtifactDir(id)
	_, systemPrompt, _, err := m.spawnTexts(ctx, spawn, id)
	if err != nil {
		return errors.Join(err, m.stopTaskAgent(ctx, prep))
	}
	want, err := m.earlyAgentFor(ctx, id, spawn, systemPrompt)
	if err != nil {
		return errors.Join(err, m.stopTaskAgent(ctx, prep))
	}
	if prep.agent.matches(want) && m.chat.HasLiveChatController(id) {
		return nil
	}
	if err := m.stopTaskAgent(ctx, prep); err != nil {
		return err
	}
	systemPromptFile, err := m.prepareSystemPromptFile(id, spawn.Harness, systemPrompt)
	if err != nil {
		return err
	}
	releaseHarness, err := m.beginHarnessUse(spawn.Harness)
	if err != nil {
		return err
	}
	defer releaseHarness()
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return err
	}
	rec.Harness = spawn.Harness
	if err := m.store.UpdateSession(ctx, rec); err != nil {
		return err
	}
	// Set first, so a start that fails half way is stopped and cleared too.
	prep.agent = want
	if _, err := m.launchChatController(ctx, chatSpawn{
		cfg: spawn, project: prep.project, projectKind: prep.project.Kind.WithDefault(), record: rec,
		workspace: prep.workspace, workspaceProject: prep.workspaceProject,
		systemPrompt: systemPrompt, systemPromptFile: systemPromptFile,
		promptQueued: true, keepWorkspace: true,
	}); err != nil {
		return errors.Join(err, m.stopTaskAgent(ctx, prep))
	}
	return nil
}

func (m *Manager) earlyAgentFor(ctx context.Context, id domain.SessionID, cfg ports.SpawnConfig, systemPrompt string) (*earlyAgent, error) {
	agent := &earlyAgent{
		harness: cfg.Harness, agentConfig: cfg.AgentConfig, fastMode: cfg.FastMode,
		autoCompactWindow: cfg.AutoCompactWindow, systemPrompt: systemPrompt,
	}
	if m.agentAccounts != nil {
		accountID, err := m.agentAccounts.SessionAccountID(ctx, id, cfg.Harness)
		if err != nil {
			return nil, err
		}
		agent.accountID = accountID
	}
	return agent, nil
}

// canStartTaskAgentEarly is false for a project whose Setup puts files in the
// worktree on send: an agent already running would have missed them.
func (m *Manager) canStartTaskAgentEarly(ctx context.Context, project domain.ProjectRecord, cfg *ports.SpawnConfig) bool {
	switch effectiveHarness(cfg.Harness, cfg.Kind, project.Config) {
	case domain.HarnessClaudeCode, domain.HarnessCodex:
	default:
		return false
	}
	if m.chat == nil || project.Kind.WithDefault() != domain.ProjectKindSingleRepo ||
		len(project.Config.Symlinks) > 0 || len(m.setupSteps(ctx, project)) > 0 {
		return false
	}
	if _, err := os.Lstat(filepath.Join(project.Path, ".worktreeinclude")); !errors.Is(err, os.ErrNotExist) {
		return false
	}
	return m.resolveSessionMode(ctx, cfg.Kind, cfg.RequestedMode) == domain.SessionModeChat
}

// stopTaskAgent stops prep's agent and removes its conversation, so the hidden
// session is as it was before. The caller holds prep.agentMu.
func (m *Manager) stopTaskAgent(ctx context.Context, prep *taskPreparation) error {
	if prep.agent == nil {
		return nil
	}
	ctx, cancel := spawnRollbackContext(ctx)
	defer cancel()
	if err := m.clearTaskPreparationChat(ctx, prep.record.ID); err != nil {
		return err
	}
	prep.agent = nil
	return nil
}

func (m *Manager) clearTaskPreparationChat(ctx context.Context, id domain.SessionID) error {
	if err := m.chat.StopChat(ctx, id); err != nil {
		return errors.Errorf("stop prepared task's agent: %w", err)
	}
	return m.store.ClearTaskPreparationChat(ctx, id)
}

// takeTaskAgent reports whether a send can use the claimed preparation's agent,
// and stops one it cannot use. It runs while the session is still hidden, so
// the replaced agent leaves nothing in the user's thread. A synchronous spawn
// (usable false) always starts its own. An agent that fails to stop is an
// error: it would take the send's prompt.
func (m *Manager) takeTaskAgent(ctx context.Context, prep *taskPreparation, cfg ports.SpawnConfig, systemPrompt string, usable bool) (bool, error) {
	timer := time.AfterFunc(taskAgentSendWait, func() { m.interruptTaskAgentStart(prep) })
	prep.agentMu.Lock()
	defer prep.agentMu.Unlock()
	timer.Stop()
	if prep.agent == nil {
		return false, nil
	}
	want, err := m.earlyAgentFor(ctx, prep.record.ID, cfg, systemPrompt)
	if err == nil && usable && cfg.Fork == nil &&
		prep.agent.matches(want) && m.chat.HasLiveChatController(prep.record.ID) {
		return true, nil
	}
	if err != nil {
		m.logger.Warn("compare prepared task's agent with the send", "sessionID", prep.record.ID, "error", err)
	}
	return false, m.stopTaskAgent(ctx, prep)
}
