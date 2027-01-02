package sessionmanager

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ChatPromptRestarter restarts an idle chat provider so it takes a rebuilt prompt.
type ChatPromptRestarter interface {
	RestartForNewPrompt(ctx context.Context, id domain.SessionID) (bool, error)
}

// promptRetryDelay is just over the chat service's quiet period before a restart.
var promptRetryDelay = 31 * time.Second

const maxPromptRetries = 20

// unknownPromptKey never equals a current key, so an adopted process nobody recorded counts as stale.
const unknownPromptKey = ""

// orchestratorIdentityState records the prompt key each live orchestrator started with.
type orchestratorIdentityState struct {
	mu      sync.Mutex
	mode    func(context.Context) (domain.OrchestratorMode, error)
	built   map[domain.SessionID]string
	told    map[domain.SessionID]string
	retries map[domain.SessionID]*promptRetry
	// updateRestart is held by the one restart after an update that may run at a time.
	updateRestart chan struct{}
}

type promptRetry struct {
	timer       *time.Timer
	attempts    int
	afterUpdate bool
}

type promptLaunchStore interface {
	PutOrchestratorPromptLaunch(ctx context.Context, id domain.SessionID, generation, key string) error
	OrchestratorPromptLaunch(ctx context.Context, id domain.SessionID, generation string) (string, bool, error)
}

// SetOrchestratorMode supplies the V1/V2 setting; without it sessions get the V1 prompt.
func (m *Manager) SetOrchestratorMode(mode func(context.Context) (domain.OrchestratorMode, error)) {
	m.identity.mu.Lock()
	defer m.identity.mu.Unlock()
	m.identity.mode = mode
}

// orchestratorMode is the saved mode, V1 when it cannot be read.
func (m *Manager) orchestratorMode(ctx context.Context) domain.OrchestratorMode {
	mode, err := m.readOrchestratorMode(ctx)
	if err != nil {
		return domain.OrchestratorModeV1
	}
	return mode
}

func (m *Manager) readOrchestratorMode(ctx context.Context) (domain.OrchestratorMode, error) {
	m.identity.mu.Lock()
	mode := m.identity.mode
	m.identity.mu.Unlock()
	if mode == nil {
		return domain.OrchestratorModeV1, nil
	}
	current, err := mode(ctx)
	if err != nil {
		return "", errors.Errorf("read orchestrator mode: %w", err)
	}
	return current.WithDefault(), nil
}

func (m *Manager) orchestratorIdentity(ctx context.Context, project domain.ProjectRecord) ([]byte, error) {
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, errors.Errorf("list repos for %s: %w", project.ID, err)
	}
	return domain.OrchestratorIdentityYAML(project, repos)
}

func (m *Manager) writeIdentityFile(projectID string, text []byte) string {
	if m.dataDir == "" || projectID == "" {
		return ""
	}
	path := domain.OrchestratorIdentityPath(m.dataDir, domain.ProjectID(projectID))
	if current, err := os.ReadFile(path); err == nil && bytes.Equal(current, text) {
		return path
	}
	if err := writeBytesAtomic(path, text); err != nil {
		m.logger.Warn("write orchestrator.yaml", "projectID", projectID, "error", err)
		return ""
	}
	return path
}

func writeBytesAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-")
	if err != nil {
		return err
	}
	name := tmp.Name()
	_, err = tmp.Write(data)
	err = errors.Join(err, tmp.Chmod(0o600), tmp.Close())
	if err == nil {
		err = os.Rename(name, path)
	}
	if err != nil {
		_ = os.Remove(name)
	}
	return err
}

func (m *Manager) orchestratorV2Prompt(ctx context.Context, cfg *systemPromptConfig, project domain.ProjectRecord, sessionID domain.SessionID) error {
	mode := m.orchestratorMode(ctx)
	if mode != domain.OrchestratorModeV2 || project.ID == "" {
		// V1 keeps the objective in its prompt and a live OBJECTIVE.md, as on main.
		setObjective(cfg, project, m.writeObjectiveFile(project))
		if sessionID != "" {
			m.noteBuiltPrompt(sessionID, orchestratorPromptKey(domain.OrchestratorModeV1, nil, false))
		}
		return nil
	}
	identity, err := m.orchestratorIdentity(ctx, project)
	if err != nil {
		return err
	}
	cfg.V2, cfg.Slack = true, m.slackOffered()
	shown, err := m.orchestratorIdentity(ctx, withoutObjective(project))
	if err != nil {
		return err
	}
	cfg.Identity = string(shown)
	cfg.IdentityFile = m.writeIdentityFile(project.ID, identity)
	// V2 also points at OBJECTIVE.md for the current objective, for now.
	setObjective(cfg, project, m.writeObjectiveFile(project))
	if identity := project.Config.Identity; identity != nil && strings.TrimSpace(identity.Name) != "" {
		cfg.Project.Name = identity.Name
	}
	if sessionID != "" {
		m.noteBuiltPrompt(sessionID, orchestratorPromptKey(mode, identity, cfg.Slack))
	}
	return nil
}

// withoutObjective leaves the objective and its rules out of the identity shown in the prompt, which states them in their own section.
func withoutObjective(project domain.ProjectRecord) domain.ProjectRecord {
	if project.Config.Identity == nil {
		return project
	}
	identity := *project.Config.Identity
	identity.Objective, identity.ObjectiveTemplate, identity.ObjectiveRules, identity.ObjectiveRulesFor, identity.PRWatch = "", "", "", "", false
	project.Config.Identity = &identity
	return project
}

func orchestratorPromptKey(mode domain.OrchestratorMode, identity []byte, slack bool) string {
	if mode != domain.OrchestratorModeV2 {
		return string(domain.OrchestratorModeV1)
	}
	sum := sha256.Sum256(identity)
	return string(mode) + ":" + builtInV2PromptHash(slack) + ":" + hex.EncodeToString(sum[:])
}

// SetSlackOffered wires whether AO Cloud offers Slack bots; nil is no.
func (m *Manager) SetSlackOffered(offered func() bool) { m.slack = offered }

func (m *Manager) slackOffered() bool { return m.slack != nil && m.slack() }

// noteBuiltPrompt remembers the key of the prompt last built for id, until a launch or adoption reports what the
// process really runs on.
func (m *Manager) noteBuiltPrompt(id domain.SessionID, key string) {
	m.identity.mu.Lock()
	defer m.identity.mu.Unlock()
	if m.identity.built == nil {
		m.identity.built = make(map[domain.SessionID]string)
	}
	m.identity.built[id] = key
}

func (m *Manager) builtPromptKey(id domain.SessionID) string {
	m.identity.mu.Lock()
	defer m.identity.mu.Unlock()
	return m.identity.built[id]
}

// recordPromptLaunch notes the prompt a live controller runs on. An adopted process keeps the instructions it was
// launched with, so its key comes from the saved record and never from the prompt just built.
func (m *Manager) recordPromptLaunch(ctx context.Context, id domain.SessionID, generation, builtKey string, adopted bool) {
	if builtKey == "" {
		return
	}
	v1 := builtKey == orchestratorPromptKey(domain.OrchestratorModeV1, nil, false)
	launches, ok := m.store.(promptLaunchStore)
	key := builtKey
	switch {
	case adopted:
		saved, found := "", false
		if ok {
			var err error
			if saved, found, err = launches.OrchestratorPromptLaunch(ctx, id, generation); err != nil {
				m.logger.Warn("read the prompt an orchestrator was launched with", "session", id, "error", err)
			}
		}
		if found {
			key = saved
		} else if !v1 {
			key = unknownPromptKey
		}
	case ok && !v1:
		if err := launches.PutOrchestratorPromptLaunch(context.WithoutCancel(ctx), id, generation, key); err != nil {
			m.logger.Warn("record the prompt an orchestrator was launched with", "session", id, "error", err)
		}
	}
	m.noteOrchestratorPrompt(id, key)
}

func (m *Manager) noteOrchestratorPrompt(id domain.SessionID, key string) {
	m.identity.mu.Lock()
	defer m.identity.mu.Unlock()
	if m.identity.told == nil {
		m.identity.told = make(map[domain.SessionID]string)
	}
	m.identity.told[id] = key
}

func (m *Manager) currentOrchestratorPromptKey(ctx context.Context, projectID domain.ProjectID) (string, error) {
	mode := m.orchestratorMode(ctx)
	if mode != domain.OrchestratorModeV2 {
		return orchestratorPromptKey(mode, nil, false), nil
	}
	project, err := m.loadProject(ctx, projectID)
	if err != nil {
		return "", err
	}
	identity, err := m.orchestratorIdentity(ctx, project)
	if err != nil {
		return "", err
	}
	m.writeIdentityFile(project.ID, identity)
	return orchestratorPromptKey(mode, identity, m.slackOffered()), nil
}

// ErrOrchestratorChatOnly reports a switch to a terminal that a V2 orchestrator refuses.
var ErrOrchestratorChatOnly = errors.New("an orchestrator runs in Chat only; its workers can switch to a terminal")

// MoveTerminalOrchestratorsToChat switches every running V2 orchestrator still in a terminal to Chat, such as one
// left there by V1 or an older build.
func (m *Manager) MoveTerminalOrchestratorsToChat(ctx context.Context) error {
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	projects := projectOrchestrators(recs)
	for _, rec := range recs {
		if len(projects[rec.ProjectID]) == 1 {
			m.moveTerminalOrchestratorToChat(ctx, rec)
		} else if !rec.IsTerminated && domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeTUI && m.chatOnlyOrchestrator(ctx, rec.Kind) {
			m.logger.Warn("V2 Chat conversion deferred until the next startup after resolving duplicate orchestrators", "project", rec.ProjectID, "session", rec.ID)
		}
	}
	return nil
}

// replacedOrchestrator reports whether the project has a newer orchestrator, awake or asleep, as when the user reopened its
// earlier terminal in V1. Moving that one to Chat too would give the project two.
func replacedOrchestrator(rec domain.SessionRecord, recs []domain.SessionRecord) bool {
	return rec.Kind == domain.KindOrchestrator && slices.ContainsFunc(recs, func(other domain.SessionRecord) bool {
		return other.Kind == domain.KindOrchestrator && other.ProjectID == rec.ProjectID && !other.IsTerminated &&
			other.CreatedAt.After(rec.CreatedAt)
	})
}

// moveTerminalOrchestratorToChat starts the switch once the orchestrator's turn ends. One that cannot switch stays in
// its terminal, where its wakes still tell the user the plain facts. One with unsent text moves when the user opens it.
func (m *Manager) moveTerminalOrchestratorToChat(ctx context.Context, rec domain.SessionRecord) {
	if !m.chatOnlyOrchestrator(ctx, rec.Kind) || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI ||
		rec.IsTerminated || rec.HibernatedAt != nil || rec.Activity.State == domain.ActivityExited || rec.ProvisionState.IsProvisioning() ||
		m.chat == nil || !m.chat.SupportsChat(rec.Harness) || m.probeComposer(ctx, rec, m.lastTerminalInputAt(rec), probeStop) != nil {
		return
	}
	recs, err := m.store.ListSessions(ctx, rec.ProjectID)
	if err != nil {
		m.logger.Warn("list a project's orchestrators", "sessionID", rec.ID, "error", err)
		return
	}
	if replacedOrchestrator(rec, recs) {
		return
	}
	_, err = m.StartInterfaceTransition(ctx, rec.ID, domain.SessionModeChat,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil && !errors.Is(err, ErrInterfaceTransitionInProgress) && !errors.Is(err, ErrInterfaceAlreadySelected) {
		m.logger.Warn("move terminal orchestrator to chat", "sessionID", rec.ID, "error", err)
	}
}

// RefreshOrchestratorPrompts restarts stale live orchestrator chats of a project, or of all when projectID is "", once each is idle.
// A V2 orchestrator in a terminal is moved to Chat instead, which starts it on the current prompt.
func (m *Manager) RefreshOrchestratorPrompts(ctx context.Context, projectID domain.ProjectID) error {
	var (
		recs []domain.SessionRecord
		err  error
	)
	if projectID == "" {
		recs, err = m.store.ListAllSessions(ctx)
	} else {
		recs, err = m.store.ListSessions(ctx, projectID)
	}
	if err != nil {
		return err
	}
	var errs []error
	for _, rec := range recs {
		m.moveTerminalOrchestratorToChat(ctx, rec)
		if !liveOrchestratorChat(rec) {
			continue
		}
		if err := m.refreshOrchestratorPrompt(ctx, rec.ID, false); err != nil {
			errs = append(errs, errors.Errorf("refresh prompt of %s: %w", rec.ID, err))
		}
	}
	return errors.Join(errs...)
}

// RefreshOrchestratorPromptsAfterStart restarts, one at a time, the V2 orchestrators whose process runs on a prompt that
// was replaced for all of them, by this build or AO Cloud's Slack offer. Busy ones follow once idle.
func (m *Manager) RefreshOrchestratorPromptsAfterStart(ctx context.Context) error {
	if m.orchestratorMode(ctx) != domain.OrchestratorModeV2 {
		return nil
	}
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	projects := projectOrchestrators(recs)
	var errs []error
	for _, rec := range recs {
		if !liveOrchestratorChat(rec) || len(projects[rec.ProjectID]) != 1 {
			continue
		}
		if err := m.refreshOrchestratorPrompt(ctx, rec.ID, true); err != nil {
			errs = append(errs, errors.Errorf("refresh prompt of %s: %w", rec.ID, err))
		}
	}
	return errors.Join(errs...)
}

// holdUpdateRestart waits for its turn to restart an orchestrator after an update.
func (m *Manager) holdUpdateRestart(ctx context.Context) (func(), error) {
	m.identity.mu.Lock()
	if m.identity.updateRestart == nil {
		m.identity.updateRestart = make(chan struct{}, 1)
	}
	turn := m.identity.updateRestart
	m.identity.mu.Unlock()
	select {
	case turn <- struct{}{}:
		return func() { <-turn }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// waitForPromptRestart outlives the caller's deadline: the next restart may begin only once this start has settled.
func (m *Manager) waitForPromptRestart(id domain.SessionID) {
	waiter, ok := m.chat.(interface {
		WaitForWake(ctx context.Context, id domain.SessionID) error
	})
	if !ok {
		return
	}
	if err := waiter.WaitForWake(m.versionContext(), id); err != nil {
		m.logger.Warn("wait for an orchestrator to start on its updated prompt", "session", id, "error", err)
	}
}

func (m *Manager) refreshOrchestratorPromptsInBackground(projectID domain.ProjectID) {
	go func() {
		ctx, cancel := context.WithTimeout(m.versionContext(), 2*time.Minute)
		defer cancel()
		if err := m.RefreshOrchestratorPrompts(ctx, projectID); err != nil {
			m.logger.Warn("refresh orchestrator prompts", "projectID", projectID, "error", err)
		}
	}()
}

func liveOrchestratorChat(rec domain.SessionRecord) bool {
	return rec.Kind == domain.KindOrchestrator && rec.ProjectID != "" && !rec.IsTerminated &&
		rec.HibernatedAt == nil && rec.Activity.State != domain.ActivityExited &&
		domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat
}

// A session this daemon never started counts as stale: what it was told is unknown.
func (m *Manager) orchestratorPromptStale(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	if !liveOrchestratorChat(rec) {
		return false, nil
	}
	key, err := m.currentOrchestratorPromptKey(ctx, rec.ProjectID)
	if err != nil {
		return false, err
	}
	m.identity.mu.Lock()
	told, known := m.identity.told[rec.ID]
	m.identity.mu.Unlock()
	return !known || told != key, nil
}

func (m *Manager) refreshOrchestratorPrompt(ctx context.Context, id domain.SessionID, afterUpdate bool) error {
	restarter, ok := m.chat.(ChatPromptRestarter)
	if !ok {
		return nil
	}
	if afterUpdate {
		release, err := m.holdUpdateRestart(ctx)
		if err != nil {
			m.markPromptWaiting(id, true)
			m.schedulePromptRetry(id)
			return err
		}
		defer release()
	}
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return err
	}
	stale, err := m.orchestratorPromptStale(ctx, rec)
	if err != nil || !stale {
		m.clearPromptRetry(id)
		return err
	}
	// Registered first, so a turn that ends during the attempt finds it.
	m.markPromptWaiting(id, afterUpdate)
	restarted, err := m.restartForPrompt(ctx, restarter, id)
	if err != nil {
		m.schedulePromptRetry(id)
		return err
	}
	if restarted {
		m.clearPromptRetry(id)
		m.logger.Info("orchestrator restarted with its updated prompt", "session", id, "projectID", rec.ProjectID)
		if afterUpdate {
			m.waitForPromptRestart(id)
		}
		return nil
	}
	if rec.Activity.State == domain.ActivityIdle {
		m.schedulePromptRetry(id)
	}
	return nil
}

func (m *Manager) markPromptWaiting(id domain.SessionID, afterUpdate bool) {
	m.identity.mu.Lock()
	defer m.identity.mu.Unlock()
	if m.identity.retries == nil {
		m.identity.retries = make(map[domain.SessionID]*promptRetry)
	}
	if m.identity.retries[id] == nil {
		m.identity.retries[id] = &promptRetry{}
	}
	m.identity.retries[id].afterUpdate = afterUpdate
}

// restartForPrompt takes the idle-hibernation claim so a restore, kill or switch in progress wins.
func (m *Manager) restartForPrompt(ctx context.Context, restarter ChatPromptRestarter, id domain.SessionID) (bool, error) {
	operationCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := m.beginAgentOperation(operationCtx, id, agentOperationHibernate); err != nil {
		if errors.Is(err, errAgentOperationInProgress) {
			return false, nil
		}
		return false, err
	}
	defer m.endAgentOperation(id, agentOperationHibernate)
	if active, err := m.hasActiveInterfaceTransition(operationCtx, id); err != nil || active {
		return false, err
	}
	return restarter.RestartForNewPrompt(operationCtx, id)
}

func (m *Manager) schedulePromptRetry(id domain.SessionID) {
	m.identity.mu.Lock()
	defer m.identity.mu.Unlock()
	if m.identity.retries == nil {
		m.identity.retries = make(map[domain.SessionID]*promptRetry)
	}
	retry := m.identity.retries[id]
	if retry == nil {
		retry = &promptRetry{}
		m.identity.retries[id] = retry
	}
	if retry.timer != nil || retry.attempts >= maxPromptRetries {
		return
	}
	retry.attempts++
	afterUpdate := retry.afterUpdate
	retry.timer = time.AfterFunc(promptRetryDelay, func() {
		m.identity.mu.Lock()
		if current := m.identity.retries[id]; current != nil {
			current.timer = nil
		}
		m.identity.mu.Unlock()
		ctx, cancel := context.WithTimeout(m.versionContext(), 2*time.Minute)
		defer cancel()
		if err := m.refreshOrchestratorPrompt(ctx, id, afterUpdate); err != nil {
			m.logger.Warn("refresh orchestrator prompt", "session", id, "error", err)
		}
	})
}

func (m *Manager) clearPromptRetry(id domain.SessionID) {
	m.identity.mu.Lock()
	defer m.identity.mu.Unlock()
	if retry := m.identity.retries[id]; retry != nil && retry.timer != nil {
		retry.timer.Stop()
	}
	delete(m.identity.retries, id)
}

func (m *Manager) promptRefreshAfterTurn(rec domain.SessionRecord) {
	if !liveOrchestratorChat(rec) {
		return
	}
	m.identity.mu.Lock()
	retry := m.identity.retries[rec.ID]
	waiting := retry != nil && retry.timer == nil
	if retry != nil {
		retry.attempts = 0
	}
	m.identity.mu.Unlock()
	if waiting {
		m.schedulePromptRetry(rec.ID)
	}
}

// writeObjectiveFile keeps a V1 orchestrator's OBJECTIVE.md current, or removes it when there is no objective.
func (m *Manager) writeObjectiveFile(project domain.ProjectRecord) string {
	if m.dataDir == "" || project.ID == "" {
		return ""
	}
	path := domain.ProjectObjectivePath(m.dataDir, domain.ProjectID(project.ID))
	objective := ""
	if project.Config.Identity != nil {
		objective = strings.TrimSpace(project.Config.Identity.Objective)
	}
	if objective == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			m.logger.Warn("remove OBJECTIVE.md", "projectID", project.ID, "error", err)
		}
		return ""
	}
	if err := writeBytesAtomic(path, []byte(objective+"\n")); err != nil {
		m.logger.Warn("write OBJECTIVE.md", "projectID", project.ID, "error", err)
		return ""
	}
	return path
}

func setObjective(cfg *systemPromptConfig, project domain.ProjectRecord, file string) {
	if identity := project.Config.Identity; identity != nil && strings.TrimSpace(identity.Objective) != "" {
		cfg.Objective, cfg.ObjectiveFile = identity.Objective, file
		cfg.ObjectiveRules, cfg.ObjectiveRulesFor, cfg.PRWatch = identity.ObjectiveRules, identity.ObjectiveRulesFor, identity.PRWatch
	}
}
