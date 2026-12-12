package review

import (
	"context"
	"encoding/hex"
	"fmt"
	"os"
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
	owners := pullRequestsByURL(prs)
	var selected []PRReviewState
	var directory string
	first, ok := owners[due[0].PRURL]
	if !ok {
		return nil, "", fmt.Errorf("%w: due pull request %s not tracked in this workspace", ErrInvalid, due[0].PRURL)
	}
	for _, state := range due {
		pr, ok := owners[state.PRURL]
		if !ok {
			return nil, "", fmt.Errorf("%w: due pull request %s not tracked in this workspace", ErrInvalid, state.PRURL)
		}
		// Scope the sweep before touching unrelated worktrees: their absence
		// must not stop this repository's eligible review.
		if auto && state.PRURL != due[0].PRURL && !samePRRepository(pr, first) {
			continue
		}
		path, err := reviewCheckout(ctx, project, worker, repos, trees, pr, state.TargetSHA)
		if err != nil {
			return nil, "", err
		}
		if directory != "" && directory != path {
			return nil, "", fmt.Errorf("%w: review spans several workspace repositories; select a pull request with --pr", ErrInvalid)
		}
		directory = path
		selected = append(selected, state)
	}
	return selected, directory, nil
}

func pullRequestsByURL(prs []domain.PullRequest) map[string]domain.PullRequest {
	byURL := make(map[string]domain.PullRequest, len(prs))
	for _, pr := range prs {
		byURL[pr.URL] = pr
	}
	return byURL
}

func samePRRepository(a, b domain.PullRequest) bool {
	return a.Provider == b.Provider && a.Host == b.Host && sameRepositoryName(a.Provider, a.Repo, b.Repo)
}

func sameRepositoryName(provider, a, b string) bool {
	return a == b || (provider == "github" && strings.EqualFold(a, b))
}

// restoreWorkspaceReviewer resolves the checkout for the previous launch, not
// the worker root and not a PR chosen from today's review queue.
// The saved run identifies the repository and pinned commit even when the PR
// tracker is unavailable. Missing history is not enough to guess a checkout.
func (e *Engine) restoreWorkspaceReviewer(ctx context.Context, worker domain.SessionRecord, review domain.Review, runs []domain.ReviewRun) (string, error) {
	path := worker.Metadata.WorkspacePath
	if e.projects == nil {
		return path, nil
	}
	project, ok, err := e.projects.GetProject(ctx, string(worker.ProjectID))
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("%w: review project missing", ErrNotFound)
	}
	if project.Kind != domain.ProjectKindWorkspace {
		return path, nil
	}
	catalog, ok := e.projects.(workspaceCatalog)
	if !ok {
		return "", fmt.Errorf("%w: workspace reviewer checkout records unavailable", ErrInvalid)
	}
	run, pr, err := previousWorkspaceLaunch(runs, review.ReviewerLaunchID)
	if err != nil {
		return "", err
	}
	repos, err := catalog.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return "", err
	}
	trees, err := catalog.ListSessionWorktrees(ctx, worker.ID)
	if err != nil {
		return "", err
	}
	// Restore the historical conversation; a newer remote PR head is not the
	// old review's target and does not have to be available for this restore.
	return reviewCheckout(ctx, project, worker, repos, trees, pr, run.TargetSHA)
}

func previousWorkspaceLaunch(runs []domain.ReviewRun, launchID string) (domain.ReviewRun, domain.PullRequest, error) {
	priority := func(run domain.ReviewRun) int {
		switch {
		case launchID != "" && run.LaunchID == launchID:
			return 3
		case run.LaunchID != "":
			return 2
		default:
			return 1
		}
	}
	highest := 0
	for _, run := range runs {
		if run.PRURL != "" {
			highest = max(highest, priority(run))
		}
	}
	var latest domain.ReviewRun
	var owner domain.PullRequest
	for _, run := range runs {
		if run.PRURL == "" || priority(run) != highest {
			continue
		}
		ref, err := domain.ParseChangeRequestURL(run.PRURL)
		if err != nil {
			return domain.ReviewRun{}, domain.PullRequest{}, fmt.Errorf("%w: saved reviewer pull request is invalid; start a review for the intended pull request", ErrInvalid)
		}
		pr := domain.PullRequest{URL: ref.URL, Provider: ref.Provider, Host: ref.Host, Repo: ref.Repository, Number: ref.Number}
		// A second restore produces a new launch ID but no new review run.
		// In that case historical launches can identify the checkout only
		// when every candidate belongs to the same repository.
		if latest.PRURL != "" && !samePRRepository(owner, pr) {
			return domain.ReviewRun{}, domain.PullRequest{}, fmt.Errorf("%w: workspace reviewer history spans repositories; start a review for the intended pull request", ErrInvalid)
		}
		if latest.PRURL == "" || run.CreatedAt.After(latest.CreatedAt) {
			latest, owner = run, pr
		}
	}
	if latest.PRURL == "" {
		return domain.ReviewRun{}, domain.PullRequest{}, fmt.Errorf("%w: no workspace reviewer launch history; start a review for the intended pull request", ErrInvalid)
	}
	return latest, owner, nil
}

func reviewCheckout(ctx context.Context, p domain.ProjectRecord, w domain.SessionRecord, repos []domain.WorkspaceRepoRecord, trees []domain.SessionWorktreeRecord, pr domain.PullRequest, targetSHA string) (string, error) {
	matches := func(raw string) bool {
		id, err := domain.ParseRepositoryIdentity(raw)
		if err != nil || pr.Provider != id.Provider || pr.Host != id.Host {
			return false
		}
		name := id.Namespace + "/" + id.Name
		return sameRepositoryName(id.Provider, name, pr.Repo)
	}
	name, rel, origin := "", "", ""
	if matches(p.RepoOriginURL) || matches(p.Config.CanonicalRepoURL) {
		name = domain.RootWorkspaceRepoName
		origin = p.RepoOriginURL
		if strings.TrimSpace(origin) == "" {
			origin = p.Config.CanonicalRepoURL
		}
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
		if name != domain.RootWorkspaceRepoName {
			return "", fmt.Errorf("%w: missing session worktree for %s", ErrInvalid, name)
		}
		// Legacy root checkouts may predate the per-repository records.
		// Preserve the same Git root, registered origin and pinned-commit
		// validation below; never infer a path for an unregistered child.
		path = expected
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
	if err != nil || savedErr != nil || currentErr != nil || current.Provider != saved.Provider || current.Host != saved.Host ||
		!sameRepositoryName(saved.Provider, current.Namespace, saved.Namespace) || !sameRepositoryName(saved.Provider, current.Name, saved.Name) {
		return "", fmt.Errorf("%w: workspace checkout origin differs from registration", ErrInvalid)
	}
	if !validCommitOID(targetSHA) {
		return "", fmt.Errorf("%w: workspace review has no valid pinned commit for %s", ErrInvalid, pr.URL)
	}
	commit := process.CommandContext(ctx, "git", "-C", path, "--no-replace-objects", "cat-file", "-t", targetSHA)
	commit.Env = append(os.Environ(), "GIT_NO_LAZY_FETCH=1")
	kind, err := commit.Output()
	if err != nil || strings.TrimSpace(string(kind)) != "commit" {
		return "", fmt.Errorf("%w: pinned commit %s is unavailable in workspace checkout for %s", ErrInvalid, targetSHA, pr.URL)
	}
	return path, nil
}

func validCommitOID(raw string) bool {
	if len(raw) != 40 && len(raw) != 64 {
		return false
	}
	_, err := hex.DecodeString(raw)
	return err == nil
}
