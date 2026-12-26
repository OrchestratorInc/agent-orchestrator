package sessionmanager

import (
	"context"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// workspaceRepoFor finds the one repository of a workspace project that keys
// name: its name, its checkout on this computer and its folder in a session,
// empty for the workspace folder itself.
func (m *Manager) workspaceRepoFor(ctx context.Context, project domain.ProjectRecord, renames []domain.RepositoryRename, keys []string) (name, path, folder string, err error) {
	repos, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return "", "", "", err
	}
	names := domain.MatchWorkspaceRepos(domain.WorkspaceRepoKeys(project, repos, renames), keys)
	switch {
	case len(names) == 0:
		return "", "", "", ErrTransferRepoMismatch
	case len(names) > 1:
		return "", "", "", errors.Errorf("%w: the workspace on that computer has this repository more than once (%s)", ErrTransferUnsupported, strings.Join(names, ", "))
	}
	for _, repo := range repos {
		if repo.Name == names[0] {
			return repo.Name, repo.SourcePathUnder(project.Path), repo.RelativePath, nil
		}
	}
	return domain.RootWorkspaceRepoName, project.Path, "", nil
}

// discardReceivedWorkspace removes the checkouts and new branches of a receive
// that did not finish. The source still has the work; anything else a checkout
// holds stays at that repo's preserved ref.
func (m *Manager) discardReceivedWorkspace(ctx context.Context, project *ports.WorkspaceProjectInfo) error {
	for i := len(project.Worktrees) - 1; i >= 0; i-- {
		ws := workspaceInfoFromRepoInfo(project.Worktrees[i])
		if _, err := os.Stat(ws.Path); errors.Is(err, os.ErrNotExist) {
			continue
		}
		ref, err := m.workspace.StashUncommitted(ctx, ws)
		if err != nil {
			return err
		}
		if err := m.workspace.ForceDestroy(ctx, ws); err != nil {
			return err
		}
		if git, ok := m.workspace.(ports.WorkspaceTransfer); ok && ref != "" && project.ReceivedTree != "" {
			if tree, err := git.RevParse(ctx, ws.RepoPath, ref+"^{tree}"); err == nil && tree == project.ReceivedTree {
				if err := git.DropPreserved(ctx, ws.RepoPath, ref); err != nil {
					return err
				}
			}
		}
	}
	return m.deletePreparedBranches(ctx, ports.WorkspaceInfo{}, project)
}

// dropReceivedRefs removes what a failed receive fetched: the uncommitted work
// and, when the receive created it, the branch, unless it moved on or is in use.
func (m *Manager) dropReceivedRefs(ctx context.Context, git ports.WorkspaceTransfer, ws ports.WorkspaceInfo, preservedRef string, createdBranch bool) {
	ctx, cancel := spawnRollbackContext(ctx)
	defer cancel()
	if preservedRef != "" {
		if err := git.DropPreserved(ctx, ws.RepoPath, preservedRef); err != nil {
			m.logger.Warn("transfer: could not remove the work of a failed receive", "ref", preservedRef, "error", err)
		}
	}
	if cleaner, ok := m.workspace.(ports.WorkspacePreparationBranchCleaner); ok && createdBranch {
		if err := cleaner.DeletePreparedBranch(ctx, ws); err != nil {
			m.logger.Warn("transfer: could not remove the branch of a failed receive", "branch", ws.Branch, "error", err)
		}
	}
}

// restoreBranchesBesideMoved puts back the branch of each repo that could not
// take a moved session's branch name and started on the session's own instead.
func (m *Manager) restoreBranchesBesideMoved(ctx context.Context, project domain.ProjectRecord, rec domain.SessionRecord, rows []ports.WorkspaceRepoInfo) error {
	git, ok := m.workspace.(ports.WorkspaceTransfer)
	own := DefaultSpawnBranch(rec.ID, rec.Kind, sessionPrefix(project), domain.ProjectKindWorkspace, m.dataDir)
	if !ok || !movedHere(rec) || rec.Metadata.Branch == own {
		return nil
	}
	for i := range rows {
		exists, err := git.RefExists(ctx, rows[i].RepoPath, "refs/heads/"+own)
		if err != nil {
			return err
		}
		if exists {
			rows[i].Branch = own
		}
	}
	return nil
}

// movedHere reports a session that another computer moved to this one.
func movedHere(rec domain.SessionRecord) bool {
	return strings.HasPrefix(rec.ClientRequestID, "transfer-")
}
