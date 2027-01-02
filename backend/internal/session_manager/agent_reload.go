package sessionmanager

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ChatReloader reloads a Chat session's provider so it picks up new MCP
// servers, skills and models.
type ChatReloader interface {
	CanReloadChat(id domain.SessionID) bool
	ReloadChat(ctx context.Context, id domain.SessionID, launch func(env map[string]string, workspace string) ([]ports.ChatMCPServerConfig, bool)) (ports.ChatReloadResult, error)
}

// ErrReloadUnsupported reports an agent that cannot restart on its own conversation.
var ErrReloadUnsupported = errors.New("session: this agent cannot restart on its conversation")

var (
	agentReloadPoll        = time.Second
	agentReloadWait        = 6 * time.Hour
	agentReloadCatalogWait = time.Minute
	agentReloadReadyWait   = 2 * time.Minute
)

// ReloadAgent schedules the session's agent to pick up new MCP servers,
// skills, models and effort levels once its current turn ends, so an agent can
// ask for its own reload without being stopped inside the tool call that
// asked. The agent then gets a note in its conversation. pending reports a
// reload that was already waiting.
func (m *Manager) ReloadAgent(ctx context.Context, id domain.SessionID) (pending bool, err error) {
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return false, errors.Errorf("reload agent: %w", err)
	}
	if err := m.reloadable(rec); err != nil {
		return false, errors.Errorf("reload agent %s: %w", id, err)
	}
	m.reloadsMu.Lock()
	defer m.reloadsMu.Unlock()
	if m.reloads[id] {
		return true, nil
	}
	if err := m.beginAgentSwitchAttempt(); err != nil {
		return false, errors.Errorf("reload agent %s: %w", id, err)
	}
	if m.reloads == nil {
		m.reloads = make(map[domain.SessionID]bool)
	}
	m.reloads[id] = true
	go m.runAgentReload(id)
	return false, nil
}

func (m *Manager) reloadable(rec domain.SessionRecord) error {
	if rec.IsTerminated {
		return ErrTerminated
	}
	if rec.Activity.State == domain.ActivityExited {
		return ErrAgentExited
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		if reloader, ok := m.chat.(ChatReloader); !ok || !reloader.CanReloadChat(rec.ID) {
			return ErrReloadUnsupported
		}
		return nil
	}
	if strings.TrimSpace(rec.Metadata.AgentSessionID) == "" {
		return ErrReloadUnsupported
	}
	return nil
}

func (m *Manager) runAgentReload(id domain.SessionID) {
	defer m.agentSwitchWorkers.Done()
	defer func() {
		m.reloadsMu.Lock()
		delete(m.reloads, id)
		m.reloadsMu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(m.backgroundContext, agentReloadWait)
	defer cancel()
	ticker := time.NewTicker(agentReloadPoll)
	defer ticker.Stop()
	var catalog reloadCatalog
	for {
		note, done, err := m.tryAgentReload(ctx, id, &catalog)
		if err != nil {
			m.logger.Warn("agent reload failed", "sessionID", id, "error", err)
			note, done = fmt.Sprintf("Orchestrator could not finish reloading this agent: %v.", err), true
		}
		if done {
			noteCtx, cancelNote := context.WithTimeout(m.backgroundContext, agentReloadWait)
			m.deliverReloadNote(noteCtx, id, note)
			cancelNote()
			return
		}
		select {
		case <-ctx.Done():
			m.logger.Warn("agent reload: gave up waiting for the turn to end", "sessionID", id, "error", ctx.Err())
			return
		case <-ticker.C:
		}
	}
}

// deliverReloadNote waits out a draft in the terminal's composer, which Send
// refuses to type over, rather than dropping the note.
func (m *Manager) deliverReloadNote(ctx context.Context, id domain.SessionID, note string) {
	for {
		err := m.Send(ctx, id, note, nil)
		if !errors.Is(err, ErrComposerBusy) {
			if err != nil {
				m.logger.Warn("agent reload: could not deliver the note", "sessionID", id, "error", err)
			}
			return
		}
		select {
		case <-ctx.Done():
			m.logger.Warn("agent reload: a draft kept the note from being delivered", "sessionID", id, "error", ctx.Err())
			return
		case <-time.After(agentReloadPoll):
		}
	}
}

// reloadCatalog is the agent's catalog, rediscovered once the reload can run.
type reloadCatalog struct {
	fetched bool
	models  *ports.AgentModelCatalog
}

// refreshCatalogForReload rediscovers the agent's models and efforts, so
// pickers, spawns and switches stop validating against a cached list that
// predates the agent's new configuration. A stale catalog, the cached one a
// failed discovery falls back to, is not returned: it cannot prove an effort
// is gone.
func (m *Manager) refreshCatalogForReload(ctx context.Context, rec domain.SessionRecord) *ports.AgentModelCatalog {
	if m.modelCatalog == nil {
		return nil
	}
	catalogCtx, cancel := context.WithTimeout(ctx, agentReloadCatalogWait)
	defer cancel()
	catalog, err := m.modelCatalog.Models(catalogCtx, string(rec.Harness), string(rec.ProjectID), true)
	if err != nil || catalog.Stale {
		m.logger.Warn("agent reload: model catalog refresh failed", "sessionID", rec.ID, "harness", rec.Harness, "error", err, "warning", catalog.Warning)
		return nil
	}
	return &catalog
}

func (m *Manager) tryAgentReload(ctx context.Context, id domain.SessionID, catalog *reloadCatalog) (note string, done bool, err error) {
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return "", false, err
	}
	if err := m.reloadable(rec); err != nil {
		return "", false, err
	}
	if rec.Activity.State != domain.ActivityIdle {
		return "", false, nil
	}
	if !catalog.fetched {
		catalog.models, catalog.fetched = m.refreshCatalogForReload(ctx, rec), true
	}
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		reloader, ok := m.chat.(ChatReloader)
		if !ok {
			return "", false, ErrReloadUnsupported
		}
		result, err := reloader.ReloadChat(ctx, id, func(env map[string]string, workspace string) ([]ports.ChatMCPServerConfig, bool) {
			skillsChanged := false
			if agent, ok := m.agents.Agent(rec.Harness); ok {
				skillsChanged = m.syncSkills(ctx, agent, rec.ID, workspace, env)
			}
			return m.connectorServers(ctx, rec.Harness, rec.ProjectID, workspace, env, true), skillsChanged
		})
		if err != nil || !result.Done {
			return "", false, err
		}
		return reloadNote(result.InPlace, result.DroppedEffort), true, nil
	}
	dropped, done, err := m.reloadTerminal(ctx, rec, catalog.models)
	if err != nil || !done {
		return "", false, err
	}
	readyCtx, cancel := context.WithTimeout(ctx, agentReloadReadyWait)
	defer cancel()
	if _, err := m.waitForTransitionDeliveryReady(readyCtx, id, time.Time{}); err != nil {
		m.logger.Warn("agent reload: the restarted terminal did not report ready; sending the note anyway", "sessionID", id, "error", err)
	}
	return reloadNote(false, dropped), true, nil
}

// dropUncataloguedEffort clears a terminal session's saved effort when the
// freshly discovered catalog lists its model without that effort, so the
// relaunch does not ask the agent for a level it no longer offers.
func (m *Manager) dropUncataloguedEffort(ctx context.Context, rec domain.SessionRecord, catalog *ports.AgentModelCatalog) string {
	effort, model := strings.TrimSpace(rec.Metadata.Effort), strings.TrimSpace(rec.Metadata.Model)
	if catalog == nil || effort == "" || model == "" {
		return ""
	}
	for _, item := range catalog.Models {
		if item.ID != model || len(item.Efforts) == 0 || slices.Contains(item.Efforts, effort) {
			continue
		}
		if err := m.PersistChatEffort(ctx, rec.ID, ""); err != nil {
			m.logger.Warn("agent reload: could not clear an effort the agent no longer offers", "sessionID", rec.ID, "effort", effort, "error", err)
			return ""
		}
		return effort
	}
	return ""
}

// reloadTerminal restarts an idle terminal agent on its native conversation:
// the version-refresh restart, without its stale-release and viewer checks,
// because the agent asked for it. A draft in the composer or a command the
// agent left running keeps the reload waiting.
func (m *Manager) reloadTerminal(ctx context.Context, rec domain.SessionRecord, catalog *ports.AgentModelCatalog) (dropped string, done bool, err error) {
	if err := m.beginAgentOperation(ctx, rec.ID, agentOperationResume); err != nil {
		if errors.Is(err, errAgentOperationInProgress) {
			return "", false, nil
		}
		return "", false, err
	}
	defer m.endAgentOperation(rec.ID, agentOperationResume)
	if active, err := m.hasActiveInterfaceTransition(ctx, rec.ID); err != nil || active {
		return "", false, err
	}
	if m.terminalBusyForReload(ctx, rec) {
		return "", false, nil
	}
	lastInputAt, releaseInput := m.beginTerminalInputDrain(rec)
	if releaseInput != nil {
		defer releaseInput()
	}
	current, err := m.getRecord(ctx, rec.ID)
	if err != nil {
		return "", false, err
	}
	if current.Metadata.RuntimeLaunchID != rec.Metadata.RuntimeLaunchID || current.Activity.State != domain.ActivityIdle ||
		!m.terminalIdleForRestart(ctx, current, lastInputAt) {
		return "", false, nil
	}
	if !terminalRefreshIdentityVerified(current) {
		return "", false, ErrReloadUnsupported
	}
	releaseHarness, err := m.beginHarnessUse(current.Harness)
	if err != nil {
		return "", false, nil
	}
	defer releaseHarness()
	if dropped = m.dropUncataloguedEffort(ctx, current, catalog); dropped != "" {
		current.Metadata.Effort = ""
	}
	if err := m.releaseTerminalRuntime(ctx, current); err != nil {
		return "", false, err
	}
	if _, err := m.resumeAgentRecordWithPolicy(ctx, "reload agent", current, true); err != nil {
		return "", false, err
	}
	m.logger.Info("terminal session restarted to reload its configuration", "sessionID", rec.ID, "harness", current.Harness)
	return dropped, true, nil
}

// terminalBusyForReload reports a live question or a draft in the composer, which the
// screen shows even when it was typed over a direct tmux attach, or a command
// the agent left running (tests, a dev server) that a restart would stop. Both
// are read before input is closed: keystrokes that arrive while it is closed
// are dropped, not queued.
func (m *Manager) terminalBusyForReload(ctx context.Context, rec domain.SessionRecord) bool {
	if m.probeComposer(ctx, rec, m.lastTerminalInputAt(rec), probeDelivery) != nil {
		return true
	}
	inspector, ok := m.runtime.(ports.WorkloadCommandInspector)
	if !ok {
		return false
	}
	commands, err := inspector.RunningWorkloadCommands(ctx, runtimeHandle(rec.Metadata), ports.SupervisedProcessRef{
		SessionID: rec.ID, LaunchID: rec.Metadata.RuntimeLaunchID,
	})
	return err != nil || commands > 0
}

func reloadNote(inPlace bool, droppedEffort string) string {
	note := "Orchestrator reloaded this agent: it restarted on this conversation with fresh configuration, so new MCP servers, skills, models and effort levels are now available. Continue where you left off."
	if inPlace {
		note = "Orchestrator reloaded this agent in place: its MCP servers restarted from current configuration and its model list was refreshed, so new MCP servers and models are now available. Its skills had not changed. Continue where you left off."
	}
	if droppedEffort != "" {
		note += fmt.Sprintf(" The saved effort %q is no longer offered for this model, so it now runs on the model's default effort.", droppedEffort)
	}
	return note
}
