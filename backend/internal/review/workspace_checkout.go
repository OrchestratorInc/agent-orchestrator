package review

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

type workspaceCatalog interface {
	ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error)
	ListSessionWorktrees(context.Context, domain.SessionID) ([]domain.SessionWorktreeRecord, error)
}

// workspaceBatch resolves only due PRs. A reviewer process has one working
// directory; automatic sweeps pick up other repositories after this batch.
func (e *Engine) workspaceBatch(ctx context.Context, worker domain.SessionRecord, prs []domain.PullRequest, due []PRReviewState, auto bool) ([]PRReviewState, string, error) {
	if len(due) == 0 || e.projects == nil {
		return due, "", nil
	}
	project, ok, err := e.projects.GetProject(ctx, string(worker.ProjectID))
	if err != nil {
		return nil, "", err
	}
	if !ok {
		return nil, "", fmt.Errorf("%w: review project missing", ErrNotFound)
	}
	if project.Kind != domain.ProjectKindWorkspace {
		return due, "", nil
	}
	catalog, ok := e.projects.(workspaceCatalog)
	if !ok {
		return nil, "", fmt.Errorf("%w: workspace checkout records unavailable", ErrInvalid)
	}
	repos, err := catalog.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, "", err
	}
	trees, err := catalog.ListSessionWorktrees(ctx, worker.ID)
	if err != nil {
		return nil, "", err
	}
	owners := map[string]domain.PullRequest{}
	for _, pr := range prs {
		owners[pr.URL] = pr
	}
	var selected []PRReviewState
	var directory string
	for _, state := range due {
		pr := owners[state.PRURL]
		path, err := reviewCheckout(ctx, project, worker, repos, trees, pr)
		if err != nil {
			return nil, "", err
		}
		if directory != "" && directory != path {
			if auto {
				continue
			}
			return nil, "", fmt.Errorf("%w: review spans several workspace repositories; select a pull request with --pr", ErrInvalid)
		}
		directory = path
		selected = append(selected, state)
	}
	return selected, directory, nil
}

func reviewCheckout(ctx context.Context, p domain.ProjectRecord, w domain.SessionRecord, repos []domain.WorkspaceRepoRecord, trees []domain.SessionWorktreeRecord, pr domain.PullRequest) (string, error) {
	matches := func(raw string) bool {
		id, err := domain.ParseRepositoryIdentity(raw)
		if err != nil || pr.Provider != id.Provider || !strings.EqualFold(pr.Host, id.Host) {
			return false
		}
		name := id.Namespace + "/" + id.Name
		return name == pr.Repo || (id.Provider == "github" && strings.EqualFold(name, pr.Repo))
	}
	name, rel, origin := "", "", ""
	if matches(p.RepoOriginURL) || matches(p.Config.CanonicalRepoURL) {
		name = domain.RootWorkspaceRepoName
		origin = p.RepoOriginURL
		rel = "."
	}
	for _, r := range repos {
		if !matches(r.RepoOriginURL) {
			continue
		}
		if name != "" || r.Name == "" || r.Name == domain.RootWorkspaceRepoName || !filepath.IsLocal(r.RelativePath) || filepath.Clean(r.RelativePath) == "." {
			return "", fmt.Errorf("%w: ambiguous workspace repository for %s", ErrInvalid, pr.URL)
		}
		name, rel, origin = r.Name, r.RelativePath, r.RepoOriginURL
	}
	if name == "" {
		return "", fmt.Errorf("%w: no registered workspace repository owns %s", ErrInvalid, pr.URL)
	}
	expected := filepath.Join(w.Metadata.WorkspacePath, rel)
	var path string
	for _, tree := range trees {
		if tree.RepoName != name {
			continue
		}
		if path != "" || tree.SessionID != w.ID || tree.WorktreePath == "" || filepath.Clean(tree.WorktreePath) != expected {
			return "", fmt.Errorf("%w: inconsistent worktree for %s", ErrInvalid, name)
		}
		path = tree.WorktreePath
	}
	if path == "" {
		return "", fmt.Errorf("%w: missing session worktree for %s", ErrInvalid, name)
	}
	root, err := filepath.EvalSymlinks(w.Metadata.WorkspacePath)
	if err != nil {
		return "", err
	}
	actual, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	if actual != filepath.Join(root, rel) {
		return "", fmt.Errorf("%w: workspace checkout moved", ErrInvalid)
	}
	top, err := process.CommandContext(ctx, "git", "-C", path, "rev-parse", "--show-toplevel").Output()
	if err != nil {
		return "", fmt.Errorf("%w: cannot verify workspace checkout", ErrInvalid)
	}
	topPath, err := filepath.EvalSymlinks(filepath.FromSlash(strings.TrimSpace(string(top))))
	if err != nil || topPath != actual {
		return "", fmt.Errorf("%w: unexpected workspace checkout root", ErrInvalid)
	}
	out, err := process.CommandContext(ctx, "git", "-C", path, "remote", "get-url", "origin").Output()
	saved, savedErr := domain.ParseRepositoryIdentity(origin)
	current, currentErr := domain.ParseRepositoryIdentity(strings.TrimSpace(string(out)))
	if err != nil || savedErr != nil || currentErr != nil || current != saved {
		return "", fmt.Errorf("%w: workspace checkout origin differs from registration", ErrInvalid)
	}
	return path, nil
}
