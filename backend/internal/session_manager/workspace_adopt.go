package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"os"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrAdoptWorkspaceUnavailable means a new session cannot take over the
// worktree of the session it replaces.
var ErrAdoptWorkspaceUnavailable = errors.New("session workspace cannot be adopted")

// adoptedWorkspaceKey marks a spawn context whose worktree belongs to another
// session. Spawn rollback leaves that worktree in place.
type adoptedWorkspaceKey struct{}

// adoptSessionWorkspace returns the worktree and branch of the source session
// for a new session. It makes no worktree and runs no git command that changes
// the worktree.
func (m *Manager) adoptSessionWorkspace(ctx context.Context, project domain.ProjectRecord, adopt *ports.SpawnAdoptWorkspace, id domain.SessionID) (ports.WorkspaceInfo, error) {
	source, ok, err := m.store.GetSession(ctx, adopt.SourceSessionID)
	if err != nil {
		return ports.WorkspaceInfo{}, fmt.Errorf("adopt workspace of %s: %w", adopt.SourceSessionID, err)
	}
	if !ok {
		return ports.WorkspaceInfo{}, fmt.Errorf("adopt workspace of %s: %w: session not found", adopt.SourceSessionID, ErrAdoptWorkspaceUnavailable)
	}
	if string(source.ProjectID) != project.ID {
		return ports.WorkspaceInfo{}, fmt.Errorf("adopt workspace of %s: %w: different project", source.ID, ErrAdoptWorkspaceUnavailable)
	}
	if project.Kind.WithDefault() == domain.ProjectKindWorkspace || source.Metadata.WorkspaceRepoPath != "" {
		return ports.WorkspaceInfo{}, fmt.Errorf("adopt workspace of %s: %w: multi-repo workspace", source.ID, ErrAdoptWorkspaceUnavailable)
	}
	path, branch := source.Metadata.WorkspacePath, source.Metadata.Branch
	if path == "" || branch == "" {
		return ports.WorkspaceInfo{}, fmt.Errorf("adopt workspace of %s: %w: no saved worktree or branch", source.ID, ErrAdoptWorkspaceUnavailable)
	}
	if info, err := os.Stat(path); err != nil || !info.IsDir() {
		return ports.WorkspaceInfo{}, fmt.Errorf("adopt workspace of %s: %w: worktree is missing", source.ID, ErrAdoptWorkspaceUnavailable)
	}
	return ports.WorkspaceInfo{
		Path:      path,
		Branch:    branch,
		BaseSHA:   source.Metadata.DiffBaseSHA,
		BaseRef:   source.Metadata.DiffBaseRef,
		SessionID: id,
		ProjectID: source.ProjectID,
	}, nil
}
