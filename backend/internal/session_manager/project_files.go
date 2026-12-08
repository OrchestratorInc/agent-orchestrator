package sessionmanager

import (
	"context"
	"os"
	"path/filepath"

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
