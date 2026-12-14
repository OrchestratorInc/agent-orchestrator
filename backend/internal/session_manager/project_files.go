package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// WriteProjectFiles rewrites REPOS.md in every live session folder checked out
// from a project's owned root, so running agents see repo changes without a
// restart. The owned root ignores the file, so no checkout turns dirty. A
// session made before the project moved onto its owned root is checked out
// from the old root, which may track a REPOS.md of its own, so it is skipped.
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
		if rec.IsTerminated || rec.WorkspaceLayout == domain.SessionWorkspaceLayoutSingle || rec.Metadata.WorkspacePath == "" ||
			!checkedOutFrom(rec, project.Path) {
			continue
		}
		m.writeReposFile(rec.Metadata.WorkspacePath, text)
	}
	return nil
}

// checkedOutFrom reports a session whose root checkout came from root.
func checkedOutFrom(rec domain.SessionRecord, root string) bool {
	source := rec.Metadata.WorkspaceRepoPath
	return source != "" && root != "" && filepath.Clean(source) == filepath.Clean(root)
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

// sessionSetupView is the project as a nested session made before its project
// moved onto an owned root knows it, for replaying setup and cleanup. Moving
// put the old root's setup on a new repo row and moved its children one level
// down; this view puts the old root back as the project path with its setup,
// and workspaceReposFor returns the children where the session has them. Any
// other session gets project unchanged.
func (m *Manager) sessionSetupView(ctx context.Context, project domain.ProjectRecord, rec domain.SessionRecord) domain.ProjectRecord {
	source := filepath.Clean(rec.Metadata.WorkspaceRepoPath)
	if rec.WorkspaceLayout != domain.SessionWorkspaceLayoutNested || !project.RootManaged ||
		project.Kind.WithDefault() != domain.ProjectKindWorkspace || rec.Metadata.WorkspaceRepoPath == "" ||
		source == filepath.Clean(project.Path) {
		return project
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return project
	}
	for _, repo := range repos {
		if strings.Contains(filepath.ToSlash(repo.RelativePath), "/") || filepath.Clean(repo.SourcePathUnder(project.Path)) != source {
			continue
		}
		view := project
		view.Path = source
		view.RootManaged = false
		view.Config.DefaultBranch = repo.DefaultBranch
		view.Config.Symlinks = repo.Setup.Symlinks
		view.Config.PostCreate = repo.Setup.PostCreate
		view.Config.PreRemove = repo.Setup.PreRemove
		return view
	}
	return project
}

// workspaceReposFor lists a workspace project's repos where a session of
// project has them. For a sessionSetupView (its path is one repo's source),
// that repo is the session root and the repos under it sit one level up;
// repos outside it came later and the session has no checkout of them.
func (m *Manager) workspaceReposFor(ctx context.Context, project domain.ProjectRecord) ([]domain.WorkspaceRepoRecord, error) {
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil || project.RootManaged {
		return repos, err
	}
	root := filepath.Clean(project.Path)
	for _, repo := range repos {
		rel := filepath.ToSlash(repo.RelativePath)
		if repo.Origin != domain.WorkspaceRepoOriginAdded || strings.Contains(rel, "/") || filepath.Clean(repo.SourcePath) != root {
			continue
		}
		var under []domain.WorkspaceRepoRecord
		for _, child := range repos {
			if rest, ok := strings.CutPrefix(filepath.ToSlash(child.RelativePath), rel+"/"); ok {
				child.RelativePath = rest
				under = append(under, child)
			}
		}
		return under, nil
	}
	return repos, nil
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
	if project.Config.Identity != nil {
		objective = strings.TrimSpace(project.Config.Identity.Objective)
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

// SupportsChat reports whether an agent has a Chat driver at all, whether or
// not it is installed or signed in here.
func (m *Manager) SupportsChat(harness domain.AgentHarness) bool {
	return m.chat != nil && m.chat.SupportsChat(harness)
}

// CanRunInChat reports whether an agent can run in Chat here: it has a Chat
// driver, and readiness does not say it is missing or signed out. A readiness
// check that fails says nothing either way, so it returns the error rather
// than false: a caller must not retire or replace an orchestrator over a
// probe that went wrong once.
func (m *Manager) CanRunInChat(ctx context.Context, harness domain.AgentHarness) (bool, error) {
	if m.chat == nil || !m.chat.SupportsChat(harness) {
		return false, nil
	}
	if m.agentReadiness == nil {
		return true, nil
	}
	snapshot, err := m.agentReadiness.EnsureAgentReadiness(ctx, string(harness), domain.AgentReadinessPurposeLaunch)
	if err != nil {
		return false, errors.Errorf("check %s readiness: %w", harness, err)
	}
	return snapshot.EffectiveReadiness != domain.AgentReadinessNotReady, nil
}
