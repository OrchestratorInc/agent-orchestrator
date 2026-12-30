package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

// taskAgentSendWait is how long a send waits for an early agent that is still
// starting before it gives up on it and starts its own.
const taskAgentSendWait = time.Second

// earlyAgent is the chat agent started for a prepared task before its first
// send, with everything a send has to match to use it.
type earlyAgent struct {
	modelLoginRevision string
	effectiveLogin     string
	harness            domain.AgentHarness
	agentConfig        ports.AgentConfig
	accountID          string
	fastMode           bool
	autoCompactWindow  string
	systemPrompt       string
	// projectEnv is the project's environment the agent was launched with.
	projectEnv  map[string]string
	endpointEnv map[string]string
}

func (a *earlyAgent) matches(b *earlyAgent) bool { return a != nil && reflect.DeepEqual(a, b) }

// StartTaskAgent starts cfg's agent in an unclaimed preparation's worktree, in
// the background, so the first send finds it running. A later call replaces
// the choice. Only one preparation has an agent at a time: each is a process
// the user may never send to.
func (m *Manager) StartTaskAgent(token domain.TaskPreparationToken, cfg ports.SpawnConfig) {
	m.noteTaskSpawnActivity()
	m.changeTaskAgent(token, &cfg)
}

// StopTaskAgent stops an unclaimed preparation's agent and keeps its worktree.
func (m *Manager) StopTaskAgent(token domain.TaskPreparationToken) {
	m.changeTaskAgent(token, nil)
}

func (m *Manager) changeTaskAgent(token domain.TaskPreparationToken, cfg *ports.SpawnConfig) {
	token = domain.TaskPreparationToken(strings.TrimSpace(string(token)))
	work, previous, done := m.recordTaskAgentChoice(token, cfg)
	if work == nil {
		return
	}
	// Changes run one at a time in the order they were made, and within one,
	// every other preparation's agent stops before this one starts.
	m.runInBackground(func() {
		defer close(done)
		if previous != nil {
			<-previous
		}
		for _, apply := range work {
			if err := apply(); err != nil {
				m.logger.Warn("change prepared task's agent", "error", err)
				return
			}
		}
	})
}

// recordTaskAgentChoice returns the stops of other preparations' agents, then
// token's own change, with the queue position the work must wait for.
func (m *Manager) recordTaskAgentChoice(token domain.TaskPreparationToken, cfg *ports.SpawnConfig) (work []func() error, previous, done chan struct{}) {
	m.taskPreparationsMu.Lock()
	defer m.taskPreparationsMu.Unlock()
	if m.taskPreparations[token] == nil {
		return nil, nil, nil
	}
	var own func() error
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
		apply := func() error { return m.applyTaskAgent(m.backgroundContext, prep, want, choice) }
		if key == token {
			own = apply
		} else {
			work = append(work, apply)
		}
	}
	previous, done = m.taskAgentTail, make(chan struct{})
	m.taskAgentTail = done
	return append(work, own), previous, done
}

// applyTaskAgent makes choice prep's agent. A start that a later choice has
// replaced is skipped; a stop always runs, because the queue keeps them in order.
func (m *Manager) applyTaskAgent(ctx context.Context, prep *taskPreparation, cfg *ports.SpawnConfig, choice int) error {
	if cfg == nil {
		select {
		case <-prep.done:
		default:
			return nil // no agent starts before its worktree exists
		}
	}
	select {
	case <-prep.done:
	case <-ctx.Done():
		return ctx.Err()
	}
	prep.agentMu.Lock()
	defer prep.agentMu.Unlock()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	m.taskPreparationsMu.Lock()
	current := m.taskPreparations[domain.TaskPreparationToken(prep.record.ID)] == prep && !prep.cancelled &&
		(cfg == nil || prep.agentChoice == choice)
	if current {
		prep.cancelAgentStart = cancel
	}
	m.taskPreparationsMu.Unlock()
	if !current || prep.err != nil || prep.workspace.Path == "" {
		return nil
	}
	err := m.startTaskAgent(ctx, prep, cfg)
	if err != nil && ctx.Err() != nil && cfg != nil {
		return nil // replaced by a later choice
	}
	return err
}

// settleTaskAgent waits for a claimed preparation's agent start to finish,
// interrupting it after taskAgentSendWait, so the send's own account binding
// comes after the early start's.
func (m *Manager) settleTaskAgent(ctx context.Context, prep *taskPreparation) error {
	timer := time.AfterFunc(taskAgentSendWait, func() { m.interruptTaskAgentStart(prep) })
	defer timer.Stop()
	if err := lockContext(ctx, &prep.agentMu); err != nil {
		return err
	}
	prep.agentMu.Unlock()
	return nil
}

// lockContext locks mu unless ctx ends first.
func lockContext(ctx context.Context, mu *sync.Mutex) error {
	locked := make(chan struct{})
	go func() {
		mu.Lock()
		close(locked)
	}()
	select {
	case <-locked:
		return nil
	case <-ctx.Done():
		go func() {
			<-locked
			mu.Unlock()
		}()
		return ctx.Err()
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
	if spawn.AgentConfig.Permissions == "" {
		spawn.AgentConfig.Permissions = m.defaultPermissions(ctx, spawn.Harness, spawn.Kind, prep.project.Config)
	}
	resolved, err := m.resolveAgentConfig(ctx, spawn, prep.project.Config)
	if err != nil {
		return errors.Join(err, m.stopTaskAgent(ctx, prep))
	}
	spawn.AgentConfig, spawn.AgentConfigResolved = resolved, true
	boundDefault := spawn.AgentAccountID == ""
	var defaultRev uint64
	if boundDefault {
		defaultRev = m.agentDefaultRevision(spawn.Harness)
	}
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
	want, err := m.earlyAgentFor(ctx, id, spawn, systemPrompt, prep.project.Config.Env, "", false)
	if err == nil {
		err = m.checkTaskLogin(ctx, prep, spawn, prep.project, want)
	}
	if err != nil {
		return errors.Join(err, m.stopTaskAgent(ctx, prep))
	}
	if prep.agent.matches(want) && m.chat.HasLiveChatController(id) {
		prep.agentBoundDefault = boundDefault
		prep.agentDefaultRevision = defaultRev
		return nil
	}
	if err := m.stopTaskAgent(ctx, prep); err != nil {
		return err
	}
	systemPromptFile, err := m.prepareSystemPromptFile(id, spawn.Harness, systemPrompt)
	if err != nil {
		return err
	}
	prep.systemPromptFile = systemPromptFile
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
	prep.agentBoundDefault = boundDefault
	prep.agentDefaultRevision = defaultRev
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

func (m *Manager) earlyAgentEndpointEnv(harness domain.AgentHarness, projectEnv map[string]string) (map[string]string, error) {
	endpointEnv, err := m.loadHarnessEndpointEnv(harness, projectEnv, envKeysCaseInsensitive)
	if err != nil {
		return nil, err
	}
	if len(endpointEnv) == 0 {
		return nil, nil
	}
	return endpointEnv, nil
}

func (m *Manager) earlyAgentFor(ctx context.Context, id domain.SessionID, cfg ports.SpawnConfig, systemPrompt string, projectEnv map[string]string, knownAccountID string, useKnownAccount bool) (*earlyAgent, error) {
	endpointEnv, err := m.earlyAgentEndpointEnv(cfg.Harness, projectEnv)
	if err != nil {
		return nil, err
	}
	agent := &earlyAgent{
		modelLoginRevision: cfg.ModelLoginRevision,
		harness:            cfg.Harness, agentConfig: cfg.AgentConfig, fastMode: cfg.FastMode,
		autoCompactWindow: cfg.AutoCompactWindow, systemPrompt: systemPrompt,
	}
	if len(projectEnv) > 0 {
		agent.projectEnv = projectEnv
	}
	if len(endpointEnv) > 0 {
		agent.endpointEnv = endpointEnv
	}
	if m.agentAccounts != nil {
		if useKnownAccount {
			agent.accountID = knownAccountID
		} else {
			accountID, err := m.agentAccounts.SessionAccountID(ctx, id, cfg.Harness)
			if err != nil {
				return nil, err
			}
			agent.accountID = accountID
		}
	}
	return agent, nil
}

func (m *Manager) checkTaskLogin(ctx context.Context, prep *taskPreparation, cfg ports.SpawnConfig, project domain.ProjectRecord, want *earlyAgent) error {
	if cfg.Harness != domain.HarnessClaudeCode {
		return nil
	}
	env, err := m.claudeLoginEnv(ctx, prep.record, project)
	if err != nil {
		return err
	}
	want.effectiveLogin = agentcreds.ClaudeLoginRevision(ctx, prep.workspace.Path, env)
	if cfg.ModelLoginRevision != "" && cfg.ModelLoginRevision != want.effectiveLogin {
		return ports.ErrModelLoginChanged
	}
	return nil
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
	prep.agentBoundDefault = false
	prep.agentDefaultRevision = 0
	prep.systemPromptFile = ""
	return nil
}

type defaultAccountRevisionTracker interface {
	DefaultAccountRevision(domain.AgentHarness) uint64
}

func (m *Manager) agentDefaultRevision(harness domain.AgentHarness) uint64 {
	tracker, ok := m.agentAccounts.(defaultAccountRevisionTracker)
	if !ok {
		return 0
	}
	return tracker.DefaultAccountRevision(harness)
}

func (m *Manager) hasMatchingEarlyAccount(prep *taskPreparation, id domain.SessionID, harness domain.AgentHarness, accountID string, projectEnv map[string]string) bool {
	if prep == nil || accountID != "" || m.agentAccounts == nil || m.chat == nil || !m.chat.HasLiveChatController(id) {
		return false
	}
	endpointEnv, err := m.earlyAgentEndpointEnv(harness, projectEnv)
	if err != nil {
		return false
	}
	prep.agentMu.Lock()
	defer prep.agentMu.Unlock()
	if prep.agent == nil || prep.agent.harness != harness || !reflect.DeepEqual(prep.agent.endpointEnv, endpointEnv) {
		return false
	}
	rev := m.agentDefaultRevision(harness)
	return prep.agentBoundDefault && rev != 0 && prep.agentDefaultRevision == rev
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
func (m *Manager) takeTaskAgent(ctx context.Context, prep *taskPreparation, cfg ports.SpawnConfig, project domain.ProjectRecord, systemPrompt string, usable, accountMatched bool) (bool, error) {
	if err := lockContext(ctx, &prep.agentMu); err != nil {
		return false, err
	}
	defer prep.agentMu.Unlock()
	if prep.agent == nil {
		return false, nil
	}
	useKnownAccount := accountMatched && prep.agent.harness == cfg.Harness
	want, err := m.earlyAgentFor(ctx, prep.record.ID, cfg, systemPrompt, project.Config.Env, prep.agent.accountID, useKnownAccount)
	if err == nil {
		if err := m.checkTaskLogin(ctx, prep, cfg, project, want); err != nil {
			return false, errors.Join(err, m.stopTaskAgent(ctx, prep))
		}
		// An older picker may omit the revision. Rebuilding the same selection
		// under a replacement login would silently treat it as a custom model.
		if cfg.Harness == domain.HarnessClaudeCode && cfg.ModelLoginRevision == "" && cfg.AgentConfig.Model != "" &&
			prep.agent.harness == cfg.Harness && prep.agent.agentConfig.Model == cfg.AgentConfig.Model &&
			prep.agent.accountID == want.accountID && reflect.DeepEqual(prep.agent.endpointEnv, want.endpointEnv) &&
			prep.agent.effectiveLogin != want.effectiveLogin {
			return false, errors.Join(ports.ErrModelLoginChanged, m.stopTaskAgent(ctx, prep))
		}
	}
	// The project as Send reads it: Setup added since the page opened rules the agent out.
	if err == nil && usable && cfg.Fork == nil && m.canStartTaskAgentEarly(ctx, project, &cfg) &&
		prep.agent.matches(want) && m.chat.HasLiveChatController(prep.record.ID) {
		return true, nil
	}
	if err != nil {
		m.logger.Warn("compare prepared task's agent with the send", "sessionID", prep.record.ID, "error", err)
	}
	return false, m.stopTaskAgent(ctx, prep)
}
