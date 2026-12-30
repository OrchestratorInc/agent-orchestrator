package review

import (
	"context"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

type workspaceCatalog interface {
	ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error)
	ListSessionWorktrees(context.Context, domain.SessionID) ([]domain.SessionWorktreeRecord, error)
}

func (e *Engine) workspaceReview(ctx context.Context, worker domain.SessionRecord) (*workspaceReview, error) {
	if e.projects == nil {
		return nil, nil
	}
	project, ok, err := e.projects.GetProject(ctx, string(worker.ProjectID))
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errors.Errorf("%w: review project missing", ErrNotFound)
	}
	if project.Kind != domain.ProjectKindWorkspace {
		return nil, nil
	}
	catalog, ok := e.projects.(workspaceCatalog)
	if !ok {
		return nil, errors.Errorf("%w: workspace checkout records unavailable", ErrInvalid)
	}
	repos, err := catalog.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, err
	}
	trees, err := catalog.ListSessionWorktrees(ctx, worker.ID)
	if err != nil {
		return nil, err
	}
	return &workspaceReview{project: project, repos: repos, trees: trees}, nil
}

type workspaceReview struct {
	project domain.ProjectRecord
	repos   []domain.WorkspaceRepoRecord
	trees   []domain.SessionWorktreeRecord
}

func (workspace *workspaceReview) batch(ctx context.Context, worker domain.SessionRecord, prs []domain.PullRequest, due []PRReviewState, auto bool, activeCheckout string) ([]PRReviewState, string, error) {
	owners := pullRequestsByURL(prs)
	var selected []PRReviewState
	var first domain.PullRequest
	var directory string
	var firstErr error
	var busy bool
	for _, state := range due {
		pr, ok := owners[state.PRURL]
		if !ok {
			return nil, "", errors.Errorf("%w: due pull request %s not tracked in this workspace", ErrInvalid, state.PRURL)
		}
		if len(selected) > 0 && !samePRRepository(pr, first) {
			continue
		}
		path, err := reviewCheckout(ctx, workspace.project, worker, workspace.repos, workspace.trees, pr, state.TargetSHA)
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if activeCheckout != "" && !sameWorkspacePath(path, activeCheckout) {
			busy = true
			continue
		}
		if len(selected) == 0 {
			first, directory = pr, path
		}
		selected = append(selected, state)
	}
	if len(selected) == 0 && !auto {
		if busy {
			return nil, "", errors.Errorf("%w: the workspace reviewer is still running in another checkout", ErrReviewAlreadyRunning)
		}
		return nil, "", firstErr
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

func (e *Engine) restoreWorkspaceReviewer(ctx context.Context, worker domain.SessionRecord, review domain.Review, runs []domain.ReviewRun) (string, string, error) {
	workspace, err := e.workspaceReview(ctx, worker)
	if err != nil {
		return "", "", err
	}
	if workspace == nil {
		return worker.Metadata.WorkspacePath, "", nil
	}
	return workspace.previousCheckout(ctx, worker, review, runs, true)
}

func (workspace *workspaceReview) previousCheckout(ctx context.Context, worker domain.SessionRecord, review domain.Review, runs []domain.ReviewRun, verifyHead bool) (string, string, error) {
	run, err := previousWorkspaceLaunch(runs, review)
	if err != nil {
		return "", "", err
	}
	if run.PRURL == "" {
		return worker.Metadata.WorkspacePath, "", nil
	}
	pr, err := savedReviewPR(run.PRURL)
	if err != nil {
		return "", "", err
	}
	if verifyHead {
		path, err := reviewCheckout(ctx, workspace.project, worker, workspace.repos, workspace.trees, pr, run.TargetSHA)
		return path, run.ID, err
	}
	path, err := workspaceCheckoutPath(ctx, workspace.project, worker, workspace.repos, workspace.trees, pr)
	return path, run.ID, err
}

func savedReviewPR(url string) (domain.PullRequest, error) {
	ref, err := domain.ParseChangeRequestURL(url)
	if err != nil {
		return domain.PullRequest{}, errors.Errorf("%w: saved reviewer pull request is invalid; start a review for the intended pull request", ErrInvalid)
	}
	return domain.PullRequest{URL: ref.URL, Provider: ref.Provider, Host: ref.Host, Repo: ref.Repository, Number: ref.Number}, nil
}

func previousWorkspaceLaunch(runs []domain.ReviewRun, review domain.Review) (domain.ReviewRun, error) {
	if review.WorkspaceCheckoutRunID != "" {
		for _, run := range runs {
			if run.ID == review.WorkspaceCheckoutRunID && run.PRURL != "" {
				return run, nil
			}
		}
		return domain.ReviewRun{}, errors.Errorf("%w: saved workspace reviewer run is missing", ErrInvalid)
	}
	priority := func(run domain.ReviewRun) int {
		switch {
		case review.ReviewerLaunchID != "" && run.LaunchID == review.ReviewerLaunchID:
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
		pr, err := savedReviewPR(run.PRURL)
		if err != nil {
			return domain.ReviewRun{}, err
		}
		if latest.PRURL != "" && !samePRRepository(owner, pr) {
			return domain.ReviewRun{}, errors.Errorf("%w: workspace reviewer history spans repositories; start a review for the intended pull request", ErrInvalid)
		}
		if latest.PRURL == "" || run.CreatedAt.After(latest.CreatedAt) {
			latest, owner = run, pr
		}
	}
	return latest, nil
}

func reviewCheckout(ctx context.Context, p domain.ProjectRecord, w domain.SessionRecord, repos []domain.WorkspaceRepoRecord, trees []domain.SessionWorktreeRecord, pr domain.PullRequest, targetSHA string) (string, error) {
	path, err := workspaceCheckoutPath(ctx, p, w, repos, trees, pr)
	if err != nil {
		return "", err
	}
	if !validCommitOID(targetSHA) {
		return "", errors.Errorf("%w: workspace review has no valid pinned commit for %s", ErrInvalid, pr.URL)
	}
	commit := process.CommandContext(ctx, "git", "-C", path, "--no-replace-objects", "cat-file", "-t", targetSHA)
	commit.Env = append(os.Environ(), "GIT_NO_LAZY_FETCH=1")
	kind, err := commit.Output()
	if err != nil || strings.TrimSpace(string(kind)) != "commit" {
		return "", errors.Errorf("%w: pinned commit %s is unavailable in workspace checkout for %s", ErrInvalid, targetSHA, pr.URL)
	}
	return path, nil
}

func workspaceCheckoutPath(ctx context.Context, p domain.ProjectRecord, w domain.SessionRecord, repos []domain.WorkspaceRepoRecord, trees []domain.SessionWorktreeRecord, pr domain.PullRequest) (string, error) {
	matches := func(raw string) bool {
		id, err := domain.ParseRepositoryIdentity(raw)
		if err != nil || pr.Provider != id.Provider || pr.Host != id.Host {
			return false
		}
		name := id.Namespace + "/" + id.Name
		return sameRepositoryName(id.Provider, name, pr.Repo)
	}
	name, rel, origin := "", "", ""
	if rootHoldsRepo(p, w) && (matches(p.RepoOriginURL) || matches(p.Config.CanonicalRepoURL)) {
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
		if p.RootManaged && name == domain.RootWorkspaceRepoName {
			continue // The repo moved into a child after this session checked it out as its root.
		}
		if name != "" || r.Name == "" || r.Name == domain.RootWorkspaceRepoName || !filepath.IsLocal(r.RelativePath) || filepath.Clean(r.RelativePath) == "." {
			return "", errors.Errorf("%w: ambiguous workspace repository for %s", ErrInvalid, pr.URL)
		}
		name, rel, origin = r.Name, r.RelativePath, r.RepoOriginURL
	}
	if name == "" {
		return "", errors.Errorf("%w: no registered workspace repository owns %s", ErrInvalid, pr.URL)
	}
	expected := filepath.Join(w.Metadata.WorkspacePath, rel)
	var path string
	for _, tree := range trees {
		if tree.RepoName != name {
			continue
		}
		if path != "" || tree.SessionID != w.ID || tree.WorktreePath == "" || !sameWorkspacePath(tree.WorktreePath, expected) {
			return "", errors.Errorf("%w: inconsistent worktree for %s", ErrInvalid, name)
		}
		path = tree.WorktreePath
	}
	if path == "" {
		if name != domain.RootWorkspaceRepoName {
			return "", errors.Errorf("%w: missing session worktree for %s", ErrInvalid, name)
		}
		// Legacy root checkouts may predate the per-repository records.
		// Preserve the same Git root, registered origin and pinned-commit
		// validation below; never infer a path for an unregistered child.
		path = expected
	}
	root, err := filepath.EvalSymlinks(w.Metadata.WorkspacePath)
	if err != nil {
		return "", errors.Errorf("%w: cannot resolve workspace root: %w", ErrInvalid, err)
	}
	actual, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", errors.Errorf("%w: cannot resolve workspace checkout: %w", ErrInvalid, err)
	}
	if !sameWorkspacePath(actual, filepath.Join(root, rel)) {
		return "", errors.Errorf("%w: workspace checkout moved", ErrInvalid)
	}
	top, err := process.CommandContext(ctx, "git", "-C", path, "rev-parse", "--show-toplevel").Output()
	if err != nil {
		return "", errors.Errorf("%w: cannot verify workspace checkout", ErrInvalid)
	}
	topPath, err := filepath.EvalSymlinks(filepath.FromSlash(strings.TrimSpace(string(top))))
	if err != nil || !sameWorkspacePath(topPath, actual) {
		return "", errors.Errorf("%w: unexpected workspace checkout root", ErrInvalid)
	}
	out, err := process.CommandContext(ctx, "git", "-C", path, "remote", "get-url", "origin").Output()
	saved, savedErr := domain.ParseRepositoryIdentity(origin)
	current, currentErr := domain.ParseRepositoryIdentity(strings.TrimSpace(string(out)))
	if err != nil || savedErr != nil || currentErr != nil || current.Provider != saved.Provider || current.Host != saved.Host ||
		!sameRepositoryName(saved.Provider, current.Namespace, saved.Namespace) || !sameRepositoryName(saved.Provider, current.Name, saved.Name) {
		return "", errors.Errorf("%w: workspace checkout origin differs from registration", ErrInvalid)
	}
	return path, nil
}

// rootHoldsRepo reports whether the session's root is a checkout of the project's
// own repository. A root Orchestrator owns holds only its files: the project keeps
// its repository URL, but the checkout is one of the children. A session made
// before its project moved onto such a root still has the repository at its root.
// So does one with no recorded source: it predates that record and owned roots.
func rootHoldsRepo(p domain.ProjectRecord, w domain.SessionRecord) bool {
	source := w.Metadata.WorkspaceRepoPath
	return !p.RootManaged || source == "" || filepath.Clean(source) != filepath.Clean(p.Path)
}

func sameWorkspacePath(a, b string) bool {
	if filepath.Clean(a) == filepath.Clean(b) {
		return true
	}
	rel, err := filepath.Rel(a, b)
	if err != nil || rel != "." {
		return false
	}
	from, fromErr := os.Stat(a)
	to, toErr := os.Stat(b)
	return fromErr == nil && toErr == nil && os.SameFile(from, to)
}

func validCommitOID(raw string) bool {
	if len(raw) != 40 && len(raw) != 64 {
		return false
	}
	_, err := hex.DecodeString(raw)
	return err == nil
}
