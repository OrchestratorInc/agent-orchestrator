package sessionmanager

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type claudeHistoryAccountSupport interface {
	IsSavedClaudeAccount(ctx context.Context, id domain.SessionID) (bool, error)
	PrepareClaudeHistory(ctx context.Context, id domain.SessionID, historyDir string) error
	SessionLaunchEnvForHistory(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, historyDir string) (map[string]string, error)
	SessionLaunchEnvWithForHistory(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID, historyDir string) (map[string]string, error)
}

type claudeHistoryDirStore interface {
	SetSessionClaudeHistoryDir(ctx context.Context, id domain.SessionID, dir string, now time.Time) (bool, error)
}

// SetClaudeHistory configures the isolated history root, opt-in toggle, and
// auto-memory env callback for new saved-account Claude Code sessions.
func (m *Manager) SetClaudeHistory(root string, enabled func(context.Context) bool, applyAutoMemory func(env map[string]string, projectPath, workspacePath string)) {
	m.claudeHistoryMu.Lock()
	defer m.claudeHistoryMu.Unlock()
	m.claudeHistoryRoot = strings.TrimSpace(root)
	m.isolateClaudeHistory = enabled
	m.claudeAutoMemory = applyAutoMemory
}

func (m *Manager) claudeHistorySettings() (string, func(context.Context) bool, func(env map[string]string, projectPath, workspacePath string)) {
	m.claudeHistoryMu.Lock()
	defer m.claudeHistoryMu.Unlock()
	return m.claudeHistoryRoot, m.isolateClaudeHistory, m.claudeAutoMemory
}

func (m *Manager) assignClaudeHistoryDir(ctx context.Context, rec *domain.SessionRecord, forkSource domain.SessionID) error {
	if rec == nil || rec.Harness != domain.HarnessClaudeCode || rec.Metadata.ImportSource != nil || rec.Metadata.ClaudeHistoryDir != "" {
		return nil
	}
	support, ok := m.agentAccounts.(claudeHistoryAccountSupport)
	if !ok {
		return nil
	}
	dir := ""
	if forkSource != "" {
		source, found, err := m.store.GetSession(ctx, forkSource)
		if err != nil {
			return err
		}
		if found {
			dir = strings.TrimSpace(source.Metadata.ClaudeHistoryDir)
		}
	} else {
		root, enabled, _ := m.claudeHistorySettings()
		if root == "" || enabled == nil || !enabled(ctx) {
			return nil
		}
		saved, err := support.IsSavedClaudeAccount(ctx, rec.ID)
		if err != nil || !saved {
			return err
		}
		dir = root
	}
	if dir == "" {
		return nil
	}
	if forkSource != "" {
		saved, err := support.IsSavedClaudeAccount(ctx, rec.ID)
		if err != nil {
			return err
		}
		if !saved {
			return errors.Errorf("%w: isolated history is currently limited to saved accounts", ErrNativeConversationMissing)
		}
	}
	if err := support.PrepareClaudeHistory(ctx, rec.ID, dir); err != nil {
		return err
	}
	setter, ok := m.store.(claudeHistoryDirStore)
	if ok {
		if _, err := setter.SetSessionClaudeHistoryDir(ctx, rec.ID, dir, m.clock()); err != nil {
			return err
		}
	}
	rec.Metadata.ClaudeHistoryDir = dir
	return nil
}

func (m *Manager) clearClaudeHistoryDir(ctx context.Context, id domain.SessionID) {
	if setter, ok := m.store.(claudeHistoryDirStore); ok && id != "" {
		_, _ = setter.SetSessionClaudeHistoryDir(ctx, id, "", m.clock())
	}
}

func (m *Manager) sessionClaudeHistoryDir(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) (string, error) {
	if m.store == nil || id == "" || (harness != "" && harness != domain.HarnessClaudeCode) {
		return "", nil
	}
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		return "", err
	}
	if !found {
		return "", nil
	}
	return strings.TrimSpace(rec.Metadata.ClaudeHistoryDir), nil
}

func (m *Manager) refreshClaudeAutoMemoryForWorkspace(ctx context.Context, rec domain.SessionRecord, workspacePath string, env map[string]string) {
	if rec.Harness != "" && rec.Harness != domain.HarnessClaudeCode {
		return
	}
	historyDir := strings.TrimSpace(rec.Metadata.ClaudeHistoryDir)
	if historyDir == "" {
		if dir, err := m.sessionClaudeHistoryDir(ctx, rec.ID, rec.Harness); err == nil {
			historyDir = dir
		}
	}
	m.applyClaudeAutoMemoryEnv(ctx, rec.ID, rec.ProjectID, workspacePath, historyDir, env)
}

func (m *Manager) applyClaudeAutoMemoryEnv(ctx context.Context, id domain.SessionID, projectID domain.ProjectID, workspacePath, historyDir string, env map[string]string) {
	_, _, applyAutoMemory := m.claudeHistorySettings()
	if historyDir == "" || env == nil || applyAutoMemory == nil {
		return
	}
	var projectPath string
	if m.store != nil {
		if projectID != "" {
			if proj, found, err := m.store.GetProject(ctx, string(projectID)); err == nil && found {
				projectPath = proj.Path
			}
		}
		if workspacePath == "" && id != "" {
			if rec, found, err := m.store.GetSession(ctx, id); err == nil && found {
				workspacePath = rec.Metadata.WorkspacePath
			}
		}
	}
	applyAutoMemory(env, projectPath, workspacePath)
}
