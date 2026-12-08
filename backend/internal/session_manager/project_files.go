package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// WriteProjectFiles rewrites REPOS.md in every live session folder of a
// project whose root Orchestrator owns, so running agents see repo changes
// without a restart. The owned root ignores the file, so no checkout turns
// dirty.
func (m *Manager) WriteProjectFiles(ctx context.Context, projectID domain.ProjectID) error {
	project, err := m.loadProject(ctx, projectID)
	if err != nil {
		return err
	}
	m.writeObjectiveFile(project)
	if !project.RootManaged {
		return nil
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return errors.Errorf("list repos for %s: %w", projectID, err)
	}
	recs, err := m.store.ListSessions(ctx, projectID)
	if err != nil {
		return errors.Errorf("list sessions for %s: %w", projectID, err)
	}
	text := []byte(domain.ProjectReposFileText(projectNameForFiles(project), repos))
	for _, rec := range recs {
		if rec.IsTerminated || rec.WorkspaceLayout == domain.SessionWorkspaceLayoutSingle || rec.Metadata.WorkspacePath == "" {
			continue
		}
		m.writeReposFile(rec.Metadata.WorkspacePath, text)
	}
	return nil
}

// writeSessionReposFile writes REPOS.md into a new session's root checkout.
func (m *Manager) writeSessionReposFile(ctx context.Context, project domain.ProjectRecord, workspacePath string) {
	if !project.RootManaged || project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		m.logger.Warn("write REPOS.md: list repos", "projectID", project.ID, "error", err)
		return
	}
	m.writeReposFile(workspacePath, []byte(domain.ProjectReposFileText(projectNameForFiles(project), repos)))
}

func (m *Manager) writeReposFile(dir string, text []byte) {
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return
	}
	if err := os.WriteFile(filepath.Join(dir, domain.ProjectReposFileName), text, 0o600); err != nil {
		m.logger.Warn("write REPOS.md", "dir", dir, "error", err)
	}
}

func projectNameForFiles(project domain.ProjectRecord) string {
	if project.DisplayName != "" {
		return project.DisplayName
	}
	return project.ID
}

// loadSessionProject loads the project as the session knows it. A session made
// as a single-repo checkout before its project gained repos keeps seeing a
// single-repo project on its own repo, with that repo's setup, so restore,
// cleanup and the file views treat it the way it was made.
func (m *Manager) loadSessionProject(ctx context.Context, rec domain.SessionRecord) (domain.ProjectRecord, error) {
	project, err := m.loadProject(ctx, rec.ProjectID)
	if err != nil || rec.WorkspaceLayout != domain.SessionWorkspaceLayoutSingle || project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return project, err
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return domain.ProjectRecord{}, errors.Errorf("list repos for session %s: %w", rec.ID, err)
	}
	view := project
	view.Kind = domain.ProjectKindSingleRepo
	view.RootManaged = false
	source := filepath.Clean(rec.Metadata.WorkspaceRepoPath)
	for _, repo := range repos {
		path := repo.SourcePathUnder(project.Path)
		if rec.Metadata.WorkspaceRepoPath != "" && filepath.Clean(path) != source {
			continue
		}
		view.Path = path
		view.Config.DefaultBranch = repo.DefaultBranch
		view.Config.Symlinks = repo.Setup.Symlinks
		view.Config.PostCreate = repo.Setup.PostCreate
		view.Config.PreRemove = repo.Setup.PreRemove
		return view, nil
	}
	if rec.Metadata.WorkspaceRepoPath != "" {
		view.Path = rec.Metadata.WorkspaceRepoPath
	}
	return view, nil
}

// OwnedRootRepairer recreates a project's owned root when it is missing on
// disk.
type OwnedRootRepairer interface {
	RepairOwnedRoot(ctx context.Context, id domain.ProjectID) error
}

// SetOwnedRootRepairer late-binds the project service, which owns root
// creation. Call it before the daemon serves requests.
func (m *Manager) SetOwnedRootRepairer(repairer OwnedRootRepairer) {
	m.ownedRoots = repairer
}

// repairOwnedRoot rebuilds a missing owned root before a spawn needs it.
func (m *Manager) repairOwnedRoot(ctx context.Context, project domain.ProjectRecord) error {
	if !project.RootManaged || m.ownedRoots == nil {
		return nil
	}
	if _, err := os.Stat(project.Path); err == nil || !errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return m.ownedRoots.RepairOwnedRoot(ctx, domain.ProjectID(project.ID))
}

// writeObjectiveFile writes the project's OBJECTIVE.md under the data dir, or
// removes it when the objective is cleared. It returns the path while there is
// an objective, else "".
func (m *Manager) writeObjectiveFile(project domain.ProjectRecord) string {
	if m.dataDir == "" || project.ID == "" {
		return ""
	}
	path := domain.ProjectObjectivePath(m.dataDir, domain.ProjectID(project.ID))
	objective := ""
	if project.Config.Bot != nil {
		objective = strings.TrimSpace(project.Config.Bot.Objective)
	}
	if objective == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			m.logger.Warn("remove OBJECTIVE.md", "projectID", project.ID, "error", err)
		}
		return ""
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		m.logger.Warn("write OBJECTIVE.md", "projectID", project.ID, "error", err)
		return ""
	}
	if err := os.WriteFile(path, []byte(objective+"\n"), 0o600); err != nil {
		m.logger.Warn("write OBJECTIVE.md", "projectID", project.ID, "error", err)
		return ""
	}
	return path
}

// CanRunInChat reports whether an agent can run in Chat here: it has a Chat
// driver, and readiness does not say it is missing or signed out.
func (m *Manager) CanRunInChat(ctx context.Context, harness domain.AgentHarness) bool {
	if m.chat == nil || !m.chat.SupportsChat(harness) {
		return false
	}
	if m.agentReadiness == nil {
		return true
	}
	snapshot, err := m.agentReadiness.EnsureAgentReadiness(ctx, string(harness), domain.AgentReadinessPurposeLaunch)
	return err == nil && snapshot.EffectiveReadiness != domain.AgentReadinessNotReady
}
