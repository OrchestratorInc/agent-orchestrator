package session

import (
	"cmp"
	"context"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// MoveRepository is where a moved session left one of its repositories.
type MoveRepository struct {
	RepoKey   string `json:"repoKey"`
	URL       string `json:"url"`
	Directory string `json:"directory"`
	Main      bool   `json:"main,omitempty"`
	Tip       string `json:"tip,omitempty"`
	WIP       bool   `json:"wip,omitempty"`
}

// MovePreviewRepository is one repository a move of several would carry.
type MovePreviewRepository struct {
	RepoKey       string
	URL           string
	Directory     string
	Main          bool
	DefaultBranch string
	Changed       bool
	Changes       []sessionmove.Change
}

type workspaceRepo struct {
	key, url  string
	name      string
	directory string
	source    string
	exclude   []string
}

func (r workspaceRepo) label() string {
	if id, err := domain.ParseRepositoryIdentity(strings.TrimSpace(r.url)); err == nil {
		return id.Namespace + "/" + id.Name
	}
	return r.directory
}

func (r workspaceRepo) capture(worktree string, temporary bool) sessionmove.CaptureOptions {
	return sessionmove.CaptureOptions{Worktree: worktree, Exclude: r.exclude, AllowDetached: true, Temporary: temporary}
}

func (s *Service) workspaceRepos(ctx context.Context, project domain.ProjectRecord) ([]workspaceRepo, error) {
	rows, err := s.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return nil, errors.Errorf("list workspace repositories for project %s: %w", project.ID, err)
	}
	var repos []workspaceRepo
	for _, row := range rows {
		if row.GitStatus.WithDefault() == domain.GitStatusNeedsInit {
			continue
		}
		repo := workspaceRepo{
			key: domain.RepositoryKey(row.RepoOriginURL), name: row.Name, directory: row.RelativePath,
			source: row.SourcePathUnder(project.Path), exclude: row.Setup.Symlinks,
		}
		if id, err := domain.ParseRepositoryIdentity(strings.TrimSpace(row.RepoOriginURL)); err == nil {
			host, _, _ := strings.Cut(repo.key, "/")
			repo.url = "https://" + host + "/" + id.Namespace + "/" + id.Name
		}
		repos = append(repos, repo)
	}
	return repos, nil
}

func refuseWorkspace(project domain.ProjectRecord, repos []workspaceRepo) error {
	if strings.TrimSpace(project.RepoOriginURL) != "" {
		return apierr.Conflict("MOVE_WORKSPACE_ROOT", "The workspace folder is itself a repository with an origin, with other repositories inside it. Orchestrator Cloud keeps repositories next to each other, so this session cannot move.", nil)
	}
	if len(repos) < 2 {
		return apierr.Conflict("MOVE_UNSUPPORTED_PROJECT", "A workspace needs at least two repositories for its sessions to move.", nil)
	}
	seen := map[string]string{}
	for _, repo := range repos {
		if repo.key == "" {
			return apierr.Conflict("MOVE_NO_ORIGIN", repo.directory+" has no origin repository Orchestrator Cloud can fetch from.", nil)
		}
		if other, ok := seen[repo.key]; ok {
			return apierr.Conflict("MOVE_DUPLICATE_REPOSITORY", fmt.Sprintf("%s and %s are the same repository, %s. Orchestrator Cloud takes each repository once.", other, repo.directory, repo.label()), nil)
		}
		seen[repo.key] = repo.directory
	}
	return nil
}

type plannedRepo struct {
	workspaceRepo
	worktree string
	state    sessionmove.RepositoryState
	tip      string
}

func (r plannedRepo) changed() bool { return r.worktree != "" && !r.state.Published }

// branch is the branch the move must continue on for this repository, "" when any will do.
func (r plannedRepo) branch() string {
	branch := r.state.Capture.Branch
	if r.changed() || (r.state.BranchPublished && branch != r.state.DefaultBranch) {
		return branch
	}
	return ""
}

func discardCaptures(repos []plannedRepo) {
	for _, repo := range repos {
		repo.state.Capture.Discard()
	}
}

// planWorkspaceMove checks every repository. The caller of a temporary plan ends it with discardCaptures.
func (s *Service) planWorkspaceMove(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord, temporary bool) (_ []plannedRepo, _ string, err error) {
	repos, err := s.workspaceRepos(ctx, project)
	if err != nil {
		return nil, "", err
	}
	if err := refuseWorkspace(project, repos); err != nil {
		return nil, "", err
	}
	rows, err := s.store.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		return nil, "", errors.Errorf("list worktrees of %s: %w", rec.ID, err)
	}
	rootBase := rec.Metadata.DiffBaseSHA
	worktrees := map[string]domain.SessionWorktreeRecord{}
	for _, row := range rows {
		if row.RepoName == domain.RootWorkspaceRepoName {
			rootBase = row.BaseSHA
			continue
		}
		row.Branch = cmp.Or(row.Branch, rec.Metadata.Branch)
		worktrees[row.RepoName] = row
	}
	if len(worktrees) == 0 {
		return nil, "", apierr.Conflict("MOVE_NO_WORKSPACE", "The session has no worktree to move.", nil)
	}
	var captures []sessionmove.CaptureOptions
	for _, repo := range repos {
		if worktree := worktrees[repo.name].WorktreePath; worktree != "" {
			captures = append(captures, repo.capture(worktree, temporary))
		}
	}
	if err := s.moveSpaceRefusal(ctx, captures...); err != nil {
		return nil, "", err
	}
	if err := sessionmove.CheckWorkspaceRoot(ctx, rec.Metadata.WorkspacePath, rec.Metadata.Branch, rootBase, project.Config.Symlinks); err != nil {
		return nil, "", s.moveCaptureError(ctx, err, captures...)
	}

	left := maps.Clone(worktrees)
	for _, repo := range repos {
		delete(left, repo.name)
	}
	for _, name := range slices.Sorted(maps.Keys(left)) {
		if err := refuseLeftBehind(ctx, name, left[name]); sessionmove.NoSpace(err) {
			return nil, "", s.moveCaptureError(ctx, err, captures...)
		} else if err != nil {
			return nil, "", err
		}
	}

	planned := make([]plannedRepo, len(repos))
	defer func() {
		if err != nil {
			discardCaptures(planned)
		}
	}()
	failures := make([]error, len(repos))
	inEachRepository(len(repos), func(i int) {
		planned[i], failures[i] = s.planRepository(ctx, repos[i], worktrees[repos[i].name], temporary)
	})
	for i, err := range failures {
		if sessionmove.NoSpace(err) {
			return nil, "", s.moveCaptureError(ctx, err, captures...)
		}
		if err != nil {
			return nil, "", s.moveRepositoryError(ctx, repos[i], err)
		}
	}

	branch, holder := "", workspaceRepo{}
	for _, repo := range planned {
		switch own := repo.branch(); {
		case own == "":
		case branch == "":
			branch, holder = own, repo.workspaceRepo
		case own != branch:
			return nil, "", apierr.Conflict("MOVE_BRANCHES_DIFFER", fmt.Sprintf("%s is on %s and %s is on %s. A move continues every repository on one branch. Switch them to the same one, or detach one whose branch is finished and pushed (git switch --detach), then try again.",
				holder.label(), branch, repo.label(), own), nil)
		}
	}
	if branch == "" {
		branch = rec.Metadata.Branch
	}
	if branch == "" {
		return nil, "", s.moveAPIError(ctx, sessionmove.ErrDetachedHead)
	}
	inEachRepository(len(planned), func(i int) {
		repo := planned[i]
		if branch == repo.state.DefaultBranch {
			failures[i] = apierr.Conflict("MOVE_DEFAULT_BRANCH", fmt.Sprintf("The move would continue on %s, the repository's default branch. Put the session's work on another branch, then try again.", branch), nil)
			return
		}
		if repo.worktree == "" || repo.changed() {
			return
		}
		if failures[i] = sessionmove.RefuseUnpushedBranch(ctx, repo.worktree, branch); failures[i] == nil {
			failures[i] = sessionmove.RefuseOriginAhead(ctx, repo.worktree, branch, repo.tip)
		}
	})
	for i, err := range failures {
		if errors.Is(err, sessionmove.ErrRemoteAhead) {
			err = apierr.Conflict("MOVE_REMOTE_AHEAD", fmt.Sprintf("Origin's branch %s has commits that are not in this session's checkout, and the move would continue on that branch without them. Switch to it and pull first.", branch), nil)
		}
		if err != nil {
			return nil, "", s.moveRepositoryError(ctx, repos[i], err)
		}
	}
	return planned, branch, nil
}

// refuseLeftBehind refuses a checkout with work whose repository the project no longer has.
func refuseLeftBehind(ctx context.Context, name string, row domain.SessionWorktreeRecord) error {
	if _, err := os.Stat(row.WorktreePath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	state, err := sessionmove.InspectRepository(ctx, sessionmove.CaptureOptions{Worktree: row.WorktreePath, Temporary: true})
	state.Capture.Discard()
	if sessionmove.NoSpace(err) {
		return err
	}
	if err == nil && state.Published && sessionmove.RefuseUnpushedBranch(ctx, row.WorktreePath, row.Branch) == nil {
		return nil
	}
	return apierr.Conflict("MOVE_REPOSITORY_REMOVED", name+" has work in this session, but the project no longer has that repository. Add it back to the project, then try again.", nil)
}

func (s *Service) planRepository(ctx context.Context, repo workspaceRepo, row domain.SessionWorktreeRecord, temporary bool) (plannedRepo, error) {
	worktree := row.WorktreePath
	out := plannedRepo{workspaceRepo: s.currentRepository(ctx, repo), worktree: worktree}
	if worktree == "" {
		var err error
		out.state.DefaultBranch, out.tip, err = sessionmove.OriginDefaultTip(ctx, repo.source)
		return out, err
	}
	if _, err := os.Stat(worktree); err != nil {
		return out, apierr.Conflict("MOVE_NO_WORKSPACE", "The session's checkout is missing.", nil)
	}
	var err error
	if out.state, err = sessionmove.InspectRepository(ctx, repo.capture(worktree, temporary)); err != nil {
		return out, err
	}
	out.tip = out.state.Capture.Tip()
	return out, sessionmove.RefuseUnpushedBranch(ctx, worktree, row.Branch)
}

// currentRepository follows renames, as the GitHub App knows only the current name.
func (s *Service) currentRepository(ctx context.Context, repo workspaceRepo) workspaceRepo {
	id, err := domain.ParseRepositoryIdentity(repo.url)
	if err != nil || id.Host != "github.com" || s.githubRepos == nil {
		return repo
	}
	current, err := s.githubRepos.ResolveGitHubRepository(ctx, id.Namespace, id.Name)
	if err != nil || current.FullName == "" {
		return repo
	}
	repo.url = "https://github.com/" + current.FullName
	repo.key = domain.RepositoryKey(repo.url)
	return repo
}

func (s *Service) previewWorkspaceMove(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord) (MovePreview, error) {
	repos, branch, err := s.planWorkspaceMove(ctx, rec, project, true)
	if err != nil {
		return MovePreview{}, err
	}
	defer discardCaptures(repos)
	out := MovePreview{Branch: branch, Transcript: s.moveTranscriptInfo(ctx, rec, project), Artifacts: s.artifactTotals(ctx, rec)}
	for i, repo := range repos {
		out.Repositories = append(out.Repositories, MovePreviewRepository{
			RepoKey: repo.key, URL: repo.url, Directory: repo.directory, Main: i == 0,
			DefaultBranch: repo.state.DefaultBranch, Changed: repo.changed(), Changes: repo.state.Capture.Changes,
		})
		for _, path := range repo.state.Capture.Withheld {
			out.Withheld = append(out.Withheld, repo.directory+"/"+path)
		}
	}
	return out, nil
}

func (s *Service) exportWorkspaceMove(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord, label string, in MoveExportInput) (MoveExport, error) {
	repos, branch, err := s.planWorkspaceMove(ctx, rec, project, false)
	if err != nil {
		return MoveExport{}, err
	}
	prs, err := s.openPullRequests(ctx, rec.ID)
	if err != nil {
		return MoveExport{}, err
	}
	out := MoveExport{Manifest: moveManifest(rec, label, prs), Artifacts: s.artifactTotals(ctx, rec)}
	out.Manifest.RepoKey, out.Manifest.Branch = repos[0].key, branch
	out.Manifest.Tip, out.Manifest.WIP = repos[0].tip, repos[0].state.WIP
	folders := make([]string, 0, len(repos))
	for i, repo := range repos {
		out.Changes += len(repo.state.Capture.Changes)
		for _, path := range repo.state.Capture.Submodules {
			out.Submodules = append(out.Submodules, repo.directory+"/"+path)
		}
		out.Manifest.Repositories = append(out.Manifest.Repositories, MoveRepository{
			RepoKey: repo.key, URL: repo.url, Directory: repo.directory, Main: i == 0, Tip: repo.tip, WIP: repo.state.WIP,
		})
		folders = append(folders, fmt.Sprintf("%s (folder %s on %s)", repo.label(), repo.directory, label))
	}
	if s.moveNotes != nil {
		section := moveRepositoriesNote(out.Manifest, folders)
		note, err := s.moveNotes.MoveNote(ctx, rec, label, "", in.ArtifactsCopied, CloudPromptMaxBytes-len(section)-2)
		if err != nil {
			return MoveExport{}, err
		}
		out.HandoffNote = note + "\n\n" + section
	}
	if err := s.recordMoveStarted(ctx, rec.ID, in.MoveID); err != nil {
		return MoveExport{}, err
	}
	for _, repo := range repos {
		if !repo.changed() {
			continue
		}
		if err := sessionmove.PushBranch(ctx, repo.worktree, repo.state.Capture, sessionmove.GitHubFileLimit); err != nil {
			return MoveExport{}, s.moveRepositoryError(ctx, repo.workspaceRepo, s.movePushError(ctx, err, repo.capture(repo.worktree, false)))
		}
	}
	return out, nil
}

func moveRepositoriesNote(m MoveManifest, folders []string) string {
	source := strings.TrimSpace(m.SourceLabel)
	if source == "" {
		source = "Orchestrator Cloud"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "This session moved here from %s with %d repositories, each in its own folder and all on branch %s:", source, len(m.Repositories), m.Branch)
	wip := false
	for i, repo := range m.Repositories {
		fmt.Fprintf(&b, "\n- %s", folders[i])
		switch {
		case repo.Tip == "":
			b.WriteString(": it was not checked out there, so it is at its default branch.")
		case repo.WIP:
			wip = true
			fmt.Fprintf(&b, ": commit %s holds the work that was not committed there.", repo.Tip)
		default:
			fmt.Fprintf(&b, ": at commit %s.", repo.Tip)
		}
	}
	if wip {
		b.WriteString("\nOrchestrator made the commits that hold uncommitted work, not you or the user. Keep them, amend them, or squash them.")
	}
	return b.String()
}

// placeMovedRepositories checks every repository before it moves any branch.
func (s *Service) placeMovedRepositories(ctx context.Context, project domain.ProjectRecord, m MoveManifest) (string, error) {
	var repos []workspaceRepo
	if project.Kind.WithDefault() == domain.ProjectKindWorkspace {
		var err error
		if repos, err = s.workspaceRepos(ctx, project); err != nil {
			return "", err
		}
	}
	keys := make([]string, 0, len(m.Repositories))
	for _, repo := range m.Repositories {
		if repo.Tip != "" && !fullCommitSHA.MatchString(repo.Tip) {
			return "", apierr.Invalid("MOVE_MANIFEST_INVALID", "every repository's tip must be a full commit id", nil)
		}
		keys = append(keys, repo.RepoKey)
	}
	matched, ok := s.matchRepositories(ctx, keys, repos)
	if !ok {
		return "", apierr.Conflict("MOVE_REPO_MISMATCH", "This project does not have the same repositories as the moved session.", map[string]any{"want": keys})
	}
	if err := refuseWorkspace(project, matched); err != nil {
		return "", err
	}
	if err := sessionmove.RefuseCheckedOut(ctx, project.Path, m.Branch); err != nil {
		return "", s.moveAPIError(ctx, err)
	}
	failures, tips := make([]error, len(matched)), make([]string, len(matched))
	inEachRepository(len(matched), func(i int) {
		source := matched[i].source
		if tips[i] = m.Repositories[i].Tip; tips[i] == "" {
			_, tips[i], failures[i] = sessionmove.OriginDefaultTip(ctx, source)
		} else {
			failures[i] = sessionmove.FetchOrigin(ctx, source)
		}
		if failures[i] == nil {
			failures[i] = sessionmove.CheckPlaceBranch(ctx, source, m.Branch, tips[i])
		}
	})
	for i, err := range failures {
		if err != nil {
			return "", s.moveRepositoryError(ctx, matched[i], err)
		}
	}
	folders := make([]string, 0, len(matched))
	for i, repo := range matched {
		if err := sessionmove.PlaceBranch(ctx, repo.source, m.Branch, tips[i]); err != nil {
			return "", s.moveRepositoryError(ctx, repo, err)
		}
		folders = append(folders, fmt.Sprintf("%s (folder %s)", repo.label(), repo.directory))
	}
	return moveRepositoriesNote(m, folders), nil
}

func (s *Service) matchRepositories(ctx context.Context, keys []string, repos []workspaceRepo) ([]workspaceRepo, bool) {
	if len(keys) != len(repos) {
		return nil, false
	}
	out := make([]workspaceRepo, 0, len(keys))
	used := make([]bool, len(repos))
	for _, key := range keys {
		same := s.moveRepoMatcher(ctx, key)
		found := false
		for i, repo := range repos {
			if !used[i] && same(repo.url) {
				used[i], found = true, true
				out = append(out, repo)
				break
			}
		}
		if !found {
			return nil, false
		}
	}
	return out, true
}

func (s *Service) workspaceMoveTargets(ctx context.Context, projects []domain.ProjectRecord, keys []string, branch string) ([]MoveTarget, error) {
	var out []MoveTarget
	for _, project := range projects {
		if !project.ArchivedAt.IsZero() || project.Kind.WithDefault() != domain.ProjectKindWorkspace {
			continue
		}
		repos, err := s.workspaceRepos(ctx, project)
		if err != nil {
			return nil, err
		}
		matched, ok := s.matchRepositories(ctx, keys, repos)
		if !ok {
			continue
		}
		out = append(out, MoveTarget{Project: project, Refusal: s.workspaceTargetRefusal(ctx, project, matched, branch)})
	}
	return out, nil
}

func (s *Service) workspaceTargetRefusal(ctx context.Context, project domain.ProjectRecord, repos []workspaceRepo, branch string) *apierr.Error {
	var refusal *apierr.Error
	if errors.As(refuseWorkspace(project, repos), &refusal) {
		return refusal
	}
	if err := sessionmove.RefuseCheckedOut(ctx, project.Path, branch); err != nil {
		return s.moveTargetRefusal(ctx, project, branch, err)
	}
	failures := make([]error, len(repos))
	inEachRepository(len(repos), func(i int) {
		failures[i] = sessionmove.CheckImportBranch(ctx, repos[i].source, branch)
	})
	for i, err := range failures {
		if err != nil {
			refusal = s.moveTargetRefusal(ctx, project, branch, err)
			refusal.Message = repos[i].label() + ": " + refusal.Message
			return refusal
		}
	}
	return nil
}

func (s *Service) releaseMovedBranches(ctx context.Context, rec domain.SessionRecord) {
	paths := []string{}
	if rec.Metadata.WorkspacePath != "" {
		paths = append(paths, rec.Metadata.WorkspacePath)
	}
	rows, err := s.store.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		s.moveLog().WarnContext(ctx, "move: list the moved session's worktrees", "session", rec.ID, "err", err)
	}
	for _, row := range rows {
		if row.RepoName != domain.RootWorkspaceRepoName && row.WorktreePath != "" && row.WorktreePath != rec.Metadata.WorkspacePath {
			paths = append(paths, row.WorktreePath)
		}
	}
	for _, path := range paths {
		if err := sessionmove.ReleaseBranch(ctx, path); err != nil {
			s.moveLog().WarnContext(ctx, "move: release the branch in the moved worktree", "session", rec.ID, "err", err)
		}
	}
}

func (s *Service) moveRepositoryError(ctx context.Context, repo workspaceRepo, err error) error {
	var refusal *apierr.Error
	if !errors.As(err, &refusal) && !errors.As(s.moveAPIError(ctx, err), &refusal) {
		return err
	}
	details := map[string]any{"repository": repo.key}
	for key, value := range refusal.Details {
		details[key] = value
	}
	named := *refusal
	named.Message, named.Details = repo.label()+": "+refusal.Message, details
	return &named
}

const maxParallelMoveRepositories = 4

func inEachRepository(count int, work func(int)) {
	var group sync.WaitGroup
	slots := make(chan struct{}, maxParallelMoveRepositories)
	for i := range count {
		slots <- struct{}{}
		group.Go(func() {
			defer func() { <-slots }()
			work(i)
		})
	}
	group.Wait()
}
