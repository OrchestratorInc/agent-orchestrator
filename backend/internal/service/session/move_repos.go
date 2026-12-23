package session

import (
	"cmp"
	"context"
	"fmt"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sync/errgroup"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// MoveRepo is one repository of a session that has its repositories side by side in one folder.
type MoveRepo struct {
	Name          string `json:"name"`
	RepoKey       string `json:"repoKey"`
	Branch        string `json:"branch"`
	Tip           string `json:"tip"`
	WIP           bool   `json:"wip"`
	DefaultBranch string `json:"defaultBranch,omitempty"`
	// Pushed is false for a repository the session did not change: its commit is already on the default branch.
	Pushed bool `json:"pushed"`
}

// movingRepo is one repository a move carries. name is "" when it is the session's only checkout.
type movingRepo struct {
	name          string
	repoKey       string
	worktree      string
	branch        string
	configured    string
	exclude       []string
	defaultBranch string
	capture       sessionmove.Capture
	push          bool
}

const maxParallelMoveRepos = 4

// movingRepos lists the checkouts a session's move carries, without reading them.
func (s *Service) movingRepos(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord) ([]movingRepo, error) {
	noOrigin := func(name string) error {
		return moveRepoError(name, apierr.Conflict("MOVE_NO_ORIGIN", "The project has no origin repository Orchestrator Cloud can fetch from.", nil))
	}
	switch project.Kind.WithDefault() {
	case domain.ProjectKindSingleRepo:
		key := domain.RepositoryKey(project.RepoOriginURL)
		if key == "" {
			return nil, noOrigin("")
		}
		return []movingRepo{{
			repoKey: key, worktree: rec.Metadata.WorkspacePath,
			configured: project.Config.WorktreeBaseBranch(), exclude: project.Config.Symlinks,
		}}, nil
	case domain.ProjectKindWorkspace:
	default:
		return nil, apierr.Conflict("MOVE_UNSUPPORTED_PROJECT", "This project has no repository to move.", nil)
	}

	registered, err := s.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, errors.Errorf("list workspace repositories for project %s: %w", project.ID, err)
	}
	if rec.WorkspaceLayout == domain.SessionWorkspaceLayoutSingle {
		source := filepath.Clean(rec.Metadata.WorkspaceRepoPath)
		for _, repo := range registered {
			if rec.Metadata.WorkspaceRepoPath == "" || filepath.Clean(repo.SourcePathUnder(project.Path)) != source {
				continue
			}
			key := domain.RepositoryKey(repo.RepoOriginURL)
			if key == "" {
				return nil, noOrigin(repo.Name)
			}
			return []movingRepo{{
				repoKey: key, worktree: rec.Metadata.WorkspacePath,
				configured: repo.DefaultBranch, exclude: repo.Setup.Symlinks,
			}}, nil
		}
		return nil, apierr.Conflict("MOVE_REPO_REMOVED", "The session's repository is no longer in the project. Add it back before moving the session.", nil)
	}
	if !project.RootManaged && domain.RepositoryKey(project.RepoOriginURL) != "" {
		return nil, apierr.Conflict("MOVE_NESTED_REPOSITORIES",
			"This project's folder is a repository with other repositories inside it. Orchestrator Cloud keeps repositories side by side, so the session cannot move.", nil)
	}
	byName := make(map[string]domain.WorkspaceRepoRecord, len(registered))
	for _, repo := range registered {
		byName[repo.Name] = repo
	}
	rows, err := s.store.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		return nil, errors.Errorf("list worktrees of %s: %w", rec.ID, err)
	}
	var repos []movingRepo
	for _, row := range rows {
		if row.RepoName == domain.RootWorkspaceRepoName {
			continue
		}
		repo, ok := byName[row.RepoName]
		if !ok {
			return nil, apierr.Conflict("MOVE_REPO_REMOVED",
				fmt.Sprintf("%s is no longer in the project. Add it back before moving the session.", row.RepoName), nil)
		}
		key := domain.RepositoryKey(repo.RepoOriginURL)
		if key == "" {
			return nil, noOrigin(repo.Name)
		}
		if i := slices.IndexFunc(repos, func(other movingRepo) bool { return other.repoKey == key }); i >= 0 {
			return nil, apierr.Conflict("MOVE_DUPLICATE_REPOSITORY",
				fmt.Sprintf("%s and %s are the same repository. Orchestrator Cloud keeps one checkout of each, so the session cannot move.", repos[i].name, repo.Name), nil)
		}
		repos = append(repos, movingRepo{
			name: repo.Name, repoKey: key, worktree: row.WorktreePath, branch: row.Branch,
			configured: repo.DefaultBranch, exclude: repo.Setup.Symlinks,
		})
	}
	if len(repos) == 0 {
		return nil, apierr.Conflict("MOVE_NO_ORIGIN", "The session has no repository to move.", nil)
	}
	return repos, nil
}

// captureMovingRepos reads every checkout and refuses the whole move when one cannot be pushed. It pushes nothing.
func (s *Service) captureMovingRepos(ctx context.Context, repos []movingRepo, checkAccess bool) error {
	group, groupCtx := errgroup.WithContext(ctx)
	group.SetLimit(maxParallelMoveRepos)
	for i := range repos {
		group.Go(func() error {
			if err := captureMovingRepo(groupCtx, &repos[i], checkAccess); err != nil {
				return moveRepoError(repos[i].name, s.moveAPIError(ctx, err))
			}
			return nil
		})
	}
	if err := group.Wait(); err != nil {
		return err
	}
	var first *movingRepo
	for i := range repos {
		repo := &repos[i]
		if !repo.push {
			continue
		}
		if first == nil {
			first = repo
		} else if repo.capture.Branch != first.capture.Branch {
			return apierr.Conflict("MOVE_BRANCH_MISMATCH",
				fmt.Sprintf("%s is on %s but %s is on %s. Orchestrator Cloud uses one branch name for every repository, so rename one to match first.",
					first.name, first.capture.Branch, repo.name, repo.capture.Branch), nil)
		}
	}
	return nil
}

func captureMovingRepo(ctx context.Context, repo *movingRepo, checkAccess bool) error {
	def, refusal := sessionmove.RefuseDefaultBranch(ctx, repo.worktree, repo.configured)
	if refusal != nil && !errors.Is(refusal, sessionmove.ErrDefaultBranch) {
		return refusal
	}
	if refusal != nil && repo.name == "" {
		return refusal
	}
	capture, err := sessionmove.CaptureWorktree(ctx, sessionmove.CaptureOptions{Worktree: repo.worktree, Exclude: repo.exclude})
	if err != nil {
		return err
	}
	repo.defaultBranch, repo.capture = def, capture
	repo.push = repo.name == "" || capture.Commit != "" || !sessionmove.NothingToPush(ctx, repo.worktree, def, capture.Branch, capture.Base)
	if !repo.push {
		if repo.branch != "" && repo.branch != capture.Branch && sessionmove.HasUnmergedCommits(ctx, repo.worktree, def, repo.branch) {
			return apierr.Conflict("MOVE_BRANCH_MISMATCH",
				fmt.Sprintf("The worktree is on %s, but the session's branch %s has commits that would stay behind. Switch back to %s first.", capture.Branch, repo.branch, repo.branch), nil)
		}
		return nil
	}
	if refusal != nil {
		return refusal
	}
	if err := sessionmove.CheckPush(ctx, repo.worktree, capture, sessionmove.GitHubFileLimit); err != nil {
		return err
	}
	if checkAccess {
		return sessionmove.CheckPushAccess(ctx, repo.worktree, capture)
	}
	return nil
}

// primaryMovingRepo is the repository the manifest's single-repository fields describe: the first the move pushes.
func primaryMovingRepo(repos []movingRepo) movingRepo {
	for _, repo := range repos {
		if repo.push {
			return repo
		}
	}
	return repos[0]
}

// manifestRepos lists the repositories of a session that has them side by side, and nil for one checkout.
func manifestRepos(repos []movingRepo) []MoveRepo {
	if len(repos) == 1 && repos[0].name == "" {
		return nil
	}
	out := make([]MoveRepo, 0, len(repos))
	for _, repo := range repos {
		out = append(out, MoveRepo{
			Name: repo.name, RepoKey: repo.repoKey, Branch: repo.capture.Branch, Tip: repo.capture.Tip(),
			WIP: repo.capture.Commit != "", DefaultBranch: repo.defaultBranch, Pushed: repo.push,
		})
	}
	return out
}

// inRepo writes a path in repo as the session sees it, from the folder that holds its repositories.
func inRepo(repo movingRepo, file string) string {
	if repo.name == "" {
		return file
	}
	return path.Join(repo.name, file)
}

// moveRepoError names the repository in a refusal when the session has several.
func moveRepoError(name string, err error) error {
	var refusal *apierr.Error
	if name == "" || !errors.As(err, &refusal) {
		return err
	}
	named := *refusal
	named.Message = name + ": " + refusal.Message
	named.Details = map[string]any{"repo": name}
	for key, value := range refusal.Details {
		named.Details[key] = value
	}
	return &named
}

// looseFiles lists what the session wrote in the folder that holds its repositories, outside every one of them.
func (s *Service) looseFiles(ctx context.Context, rec domain.SessionRecord) ([]string, error) {
	rows, err := s.store.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		return nil, errors.Errorf("list worktrees of %s: %w", rec.ID, err)
	}
	for _, row := range rows {
		if row.RepoName != domain.RootWorkspaceRepoName {
			continue
		}
		root := row.WorktreePath
		files, err := sessionmove.ChangedSince(ctx, row.WorktreePath, cmp.Or(row.BaseSHA, "HEAD"))
		if err != nil {
			return nil, s.moveAPIError(ctx, err)
		}
		return slices.DeleteFunc(files, func(file string) bool {
			return file == domain.ProjectReposFileName || file == domain.ProjectObjectiveFileName ||
				slices.ContainsFunc(rows, func(repo domain.SessionWorktreeRecord) bool {
					return repo.RepoName != domain.RootWorkspaceRepoName && filepath.Join(root, file) == filepath.Clean(repo.WorktreePath)
				})
		}), nil
	}
	return nil, nil
}

// sessionWorktreePaths lists every checkout the session holds a branch in.
func (s *Service) sessionWorktreePaths(ctx context.Context, rec domain.SessionRecord) ([]string, error) {
	var paths []string
	if rec.WorkspaceLayout != domain.SessionWorkspaceLayoutSingle {
		rows, err := s.store.ListSessionWorktrees(ctx, rec.ID)
		if err != nil {
			return nil, errors.Errorf("list worktrees of %s: %w", rec.ID, err)
		}
		for _, row := range rows {
			if row.WorktreePath != "" {
				paths = append(paths, row.WorktreePath)
			}
		}
	}
	if root := rec.Metadata.WorkspacePath; root != "" && !slices.Contains(paths, root) {
		paths = append(paths, root)
	}
	return paths, nil
}

// repoMatch is a repository a move from Orchestrator Cloud places on this machine.
type repoMatch struct {
	want    MoveRepo
	matches func(origin string) bool
}

// movedRepos lists the repositories a moved session needs here.
func (s *Service) movedRepos(ctx context.Context, m MoveManifest) []repoMatch {
	repos := m.Repos
	if len(repos) == 0 {
		repos = []MoveRepo{{RepoKey: m.RepoKey, Tip: m.Tip, Pushed: true}}
	}
	out := make([]repoMatch, 0, len(repos))
	for _, repo := range repos {
		out = append(out, repoMatch{want: repo, matches: s.moveRepoMatcher(ctx, repo.RepoKey)})
	}
	return out
}

// projectRepo is a repository of a project on this machine. name is "" when it is the project's only one.
type projectRepo struct{ name, path, origin string }

func (r projectRepo) label() string { return cmp.Or(r.name, filepath.Base(r.path)) }

// matchProjectRepos finds project's repository for each wanted one, and lists the keys of those it lacks.
// others are what a new session also checks out: the project's folder, and the repositories the moved session does not have.
func (s *Service) matchProjectRepos(ctx context.Context, project domain.ProjectRecord, wanted []repoMatch) (matched, others []projectRepo, missing []string, err error) {
	var sources []projectRepo
	switch project.Kind.WithDefault() {
	case domain.ProjectKindSingleRepo:
		sources = []projectRepo{{path: project.Path, origin: project.RepoOriginURL}}
	case domain.ProjectKindWorkspace:
		registered, err := s.store.ListWorkspaceRepos(ctx, project.ID)
		if err != nil {
			return nil, nil, nil, errors.Errorf("list workspace repositories for project %s: %w", project.ID, err)
		}
		for _, repo := range registered {
			if repo.GitStatus != domain.GitStatusNeedsInit {
				sources = append(sources, projectRepo{repo.Name, repo.SourcePathUnder(project.Path), repo.RepoOriginURL})
			}
		}
		others = append(others, projectRepo{name: filepath.Base(project.Path), path: project.Path})
	}
	for _, want := range wanted {
		i := slices.IndexFunc(sources, func(repo projectRepo) bool {
			return want.matches(repo.origin) && !slices.Contains(matched, repo)
		})
		if i < 0 {
			missing = append(missing, want.want.RepoKey)
			continue
		}
		matched = append(matched, sources[i])
	}
	for _, repo := range sources {
		if !slices.Contains(matched, repo) {
			others = append(others, repo)
		}
	}
	return matched, others, missing, nil
}

// checkTargetRepos returns the first repository a session on branch could not check out, and why.
func checkTargetRepos(ctx context.Context, matched, others []projectRepo, branch string) (projectRepo, error) {
	for _, repo := range others {
		if err := sessionmove.CheckBranchFree(ctx, repo.path, branch); err != nil {
			return repo, err
		}
	}
	for _, repo := range matched {
		if err := sessionmove.CheckImportBranch(ctx, repo.path, branch); err != nil {
			return repo, err
		}
	}
	return projectRepo{}, nil
}

// placeMovedRepos puts the session's branch at its commit in every repository of project, after checking that each one can take it.
func (s *Service) placeMovedRepos(ctx context.Context, project domain.ProjectRecord, m MoveManifest) error {
	wanted := s.movedRepos(ctx, m)
	matched, others, missing, err := s.matchProjectRepos(ctx, project, wanted)
	if err != nil {
		return err
	}
	if len(missing) > 0 {
		message := "This project is a different repository from the moved session's."
		if len(wanted) > 1 {
			message = "This project does not have every repository of the moved session: " + strings.Join(missing, ", ") + "."
		}
		return apierr.Conflict("MOVE_REPO_MISMATCH", message, map[string]any{
			"repoKey": domain.RepositoryKey(project.RepoOriginURL), "want": missing[0], "missing": missing,
		})
	}
	for _, repo := range others {
		if err := sessionmove.CheckBranchFree(ctx, repo.path, m.Branch); err != nil {
			return moveRepoError(repo.name, s.moveAPIError(ctx, err))
		}
	}
	if len(matched) > 1 {
		for i, repo := range matched {
			if err := sessionmove.CheckImportTip(ctx, repo.path, m.Branch, wanted[i].want.Tip); err != nil {
				return moveRepoError(repo.name, s.moveAPIError(ctx, err))
			}
		}
	}
	var before []string
	for i, repo := range matched {
		commit, err := sessionmove.ImportBranch(ctx, repo.path, m.Branch, wanted[i].want.Tip)
		if err != nil {
			left := s.restoreBranches(ctx, matched, wanted, before, m.Branch)
			if errors.Is(err, sessionmove.ErrNotRestored) {
				left = append(left, repo.label())
			}
			return notRestoredError(moveRepoError(repo.name, s.moveAPIError(ctx, err)), m.Branch, left)
		}
		before = append(before, commit)
	}
	return nil
}

// restoreBranches undoes the placements of a move that failed partway, and names the repositories it could not.
// before holds one commit for each placement made.
func (s *Service) restoreBranches(ctx context.Context, matched []projectRepo, wanted []repoMatch, before []string, branch string) []string {
	var left []string
	for i, commit := range before {
		if err := sessionmove.RestoreBranch(ctx, matched[i].path, branch, wanted[i].want.Tip, commit); err != nil {
			s.moveLog().WarnContext(ctx, "move: put a branch back after a failed move", "repo", matched[i].path, "branch", branch, "err", err)
			left = append(left, matched[i].label())
		}
	}
	return left
}

// notRestoredError adds to a failed move's error the repositories that still have its branch at the moved commit.
func notRestoredError(err error, branch string, left []string) error {
	if len(left) == 0 {
		return err
	}
	note := fmt.Sprintf("Orchestrator could not put %s back where it was in: %s. Check that branch there before you try again.", branch, strings.Join(left, ", "))
	var refusal *apierr.Error
	if !errors.As(err, &refusal) {
		refusal = apierr.Unavailable("SERVICE_UNAVAILABLE", "The move was stopped before it finished.")
		refusal.Cause = err
	}
	noted := *refusal
	noted.Message = refusal.Message + " " + note
	noted.Details = map[string]any{"notRestored": left}
	for key, value := range refusal.Details {
		noted.Details[key] = value
	}
	return &noted
}
