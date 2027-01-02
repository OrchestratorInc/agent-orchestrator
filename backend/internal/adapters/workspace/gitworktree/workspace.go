package gitworktree

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/box"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitdefault"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	defaultGitBinary              = "git"
	defaultBranchResolutionBudget = 5 * time.Second
	// automaticDefaultRecheck is how long one live lookup of a repository's
	// remote HEAD stays current. Within it, an automatic default branch is read
	// from the HEAD Git cached from that lookup; the branch's commits are still
	// refreshed by the caller's fetch. After it, the cached HEAD is still used
	// at once and the lookup runs again in the background, so a remote that
	// renames its default branch is picked up by the start after that.
	automaticDefaultRecheck = 10 * time.Minute
	gitPipeDrainDelay       = time.Second
)

// ErrUnsafePath is returned when a resolved worktree path escapes the managed
// root (path traversal guard). It is an adapter-local alias of
// ports.ErrWorkspaceUnsafePath, so cleanup can report it by name.
var (
	ErrUnsafePath = ports.ErrWorkspaceUnsafePath
)

// teardownLocks serializes the repo-touching git worktree teardown sequences
// (destroy, ForceDestroy, forceDestroyPath) per repository. Each writes shared
// `.git/worktrees/*` metadata, and project removal now tears down all of a
// project's sessions concurrently, so interleaved prune/remove/list commands
// against one repo would race. Different repositories are independent and stay
// unlocked, so unrelated projects still tear down in parallel.
var (
	teardownMu    sync.Mutex
	teardownLocks = map[string]*sync.Mutex{}
)

// repoTeardownLock canonicalizes repo and returns the release for the
// per-repository teardown lock a single git worktree teardown sequence must
// hold while it mutates the repo.
func repoTeardownLock(repo string) (func(), error) {
	key, err := physicalAbs(repo)
	if err != nil {
		return nil, err
	}
	teardownMu.Lock()
	m := teardownLocks[key]
	if m == nil {
		m = &sync.Mutex{}
		teardownLocks[key] = m
	}
	teardownMu.Unlock()
	m.Lock()
	return m.Unlock, nil
}

// ErrPreservedConflict is an adapter-local alias of ports.ErrPreservedConflict.
// Tests inside this package use this name; callers outside use ports.ErrPreservedConflict
// and errors.Is works because the adapter wraps the ports sentinel.
var ErrPreservedConflict = ports.ErrPreservedConflict

// ErrBranchCheckedOutElsewhere and ErrBranchNotFetched are adapter-local aliases
// of the port-level sentinels: they preserve the gitworktree-prefixed message
// while letting the service layer match on ports.ErrWorkspaceBranchCheckedOutElsewhere
// / ports.ErrWorkspaceBranchNotFetched without importing this package. Tests
// inside the adapter use these names; callers outside use the port sentinels.
var (
	ErrBranchCheckedOutElsewhere = ports.ErrWorkspaceBranchCheckedOutElsewhere
	ErrBranchNotFetched          = ports.ErrWorkspaceBranchNotFetched
	ErrBranchInvalid             = ports.ErrWorkspaceBranchInvalid
	ErrDefaultBranchUnresolved   = ports.ErrWorkspaceDefaultBranchUnresolved
	// ErrWorktreeLocked is an adapter-local alias of ports.ErrWorkspaceLocked,
	// following the same aliasing convention as the branch sentinels above.
	ErrWorktreeLocked = ports.ErrWorkspaceLocked
	// ErrPathOccupied is an adapter-local alias of ports.ErrWorkspacePathOccupied.
	ErrPathOccupied = ports.ErrWorkspacePathOccupied
)

// RepoResolver maps a project to the absolute path of its source git repo.
type RepoResolver interface {
	RepoPath(projectID domain.ProjectID) (string, error)
}

// StaticRepoResolver is a RepoResolver backed by a fixed project→repo-path map.
type StaticRepoResolver map[domain.ProjectID]string

// RepoPath returns the configured repo path for a project, or an error if none
// is configured.
func (r StaticRepoResolver) RepoPath(projectID domain.ProjectID) (string, error) {
	path := r[projectID]
	if path == "" {
		return "", errors.Errorf("gitworktree: no repo configured for project %q", projectID)
	}
	return path, nil
}

// Options configures a gitworktree Workspace. ManagedRoot and RepoResolver are
// required; Binary falls back to git from PATH.
type Options struct {
	Binary       string
	ManagedRoot  string
	RepoResolver RepoResolver
	// Logger receives the failures background removal cannot return to a
	// caller. Optional; nil silences them.
	Logger *slog.Logger
}

// Workspace creates per-session git worktrees under a managed root. It
// implements ports.Workspace.
type Workspace struct {
	binary      string
	managedRoot string
	repos       RepoResolver
	run         commandRunner
	logger      *slog.Logger
	// discards tracks background worktree removals so tests can wait for them.
	// Production never waits: that deferral is the point (see discard.go).
	discards sync.WaitGroup
	// now is the clock for automaticDefaultRecheck; tests replace it.
	now func() time.Time
	// liveDefaultAt records, per repository, when automatic default-branch
	// resolution last asked the remote for its HEAD.
	liveDefaultMu sync.Mutex
	liveDefaultAt map[string]time.Time
	// headRefreshes tracks background remote HEAD lookups so tests can wait
	// for them. Production never waits.
	headRefreshes sync.WaitGroup
}

type commandRunner func(ctx context.Context, binary string, args ...string) ([]byte, error)

var _ ports.Workspace = (*Workspace)(nil)
var _ ports.WorkspaceDefaultBranchRefresher = (*Workspace)(nil)
var _ ports.WorkspaceDefaultBranchBudgetedResolver = (*Workspace)(nil)
var _ ports.WorkspaceProject = (*Workspace)(nil)
var _ ports.WorkspaceObserver = (*Workspace)(nil)
var _ ports.WorkspaceReclaimer = (*Workspace)(nil)
var _ ports.WorkspacePreparationBranchCleaner = (*Workspace)(nil)

// New builds a gitworktree Workspace, validating that ManagedRoot and
// RepoResolver are set and resolving the root to an absolute, symlink-free path.
func New(opts Options) (*Workspace, error) {
	binary := opts.Binary
	if binary == "" {
		binary = defaultGitBinary
	}
	if opts.ManagedRoot == "" {
		return nil, errors.New("gitworktree: ManagedRoot is required")
	}
	if opts.RepoResolver == nil {
		return nil, errors.New("gitworktree: RepoResolver is required")
	}
	root, err := physicalAbs(opts.ManagedRoot)
	if err != nil {
		return nil, errors.Errorf("gitworktree: managed root: %w", err)
	}
	w := &Workspace{
		binary:      binary,
		managedRoot: filepath.Clean(root),
		repos:       opts.RepoResolver,
		run:         runCommand,
		logger:      opts.Logger,
		now:         time.Now,
	}
	// A daemon that died mid-removal leaves directories under the discard root
	// that nothing else will ever look at again. Sweeping at construction is
	// the one moment we know the root is ours.
	w.sweepDiscarded()
	return w, nil
}

// ResolveDefaultBranch selects a canonical remote-tracking ref. A configured
// branch is resolved from local repository state only. A slash is treated as
// a remote qualifier only when its prefix exactly matches a configured remote;
// otherwise it remains part of an origin branch name such as release/2026. An
// automatic default goes through resolveAutomaticDefault, whose network work is
// bounded by defaultBranchResolutionBudget.
func (w *Workspace) ResolveDefaultBranch(ctx context.Context, repoPath, configuredBranch string) (ports.WorkspaceDefaultBranch, error) {
	remoteCtx, cancelRemote := context.WithTimeout(ctx, defaultBranchResolutionBudget)
	defer cancelRemote()
	return w.ResolveDefaultBranchWithin(ctx, remoteCtx, repoPath, configuredBranch)
}

// ResolveDefaultBranchWithin is ResolveDefaultBranch with its network work
// bounded by the caller's remoteCtx, which several repositories can share.
func (w *Workspace) ResolveDefaultBranchWithin(ctx, remoteCtx context.Context, repoPath, configuredBranch string) (ports.WorkspaceDefaultBranch, error) {
	repo, err := physicalAbs(repoPath)
	if err != nil {
		return ports.WorkspaceDefaultBranch{}, errors.Errorf("gitworktree: repo path: %w", err)
	}
	branch := strings.TrimSpace(configuredBranch)
	if branch == "" {
		resolution, fetched, err := w.resolveAutomaticDefault(ctx, remoteCtx, repo, true)
		if err != nil {
			return ports.WorkspaceDefaultBranch{}, errors.Errorf("gitworktree: resolve repository default for %q: %w", repo, err)
		}
		return ports.WorkspaceDefaultBranch{
			Remote:  resolution.Remote,
			Branch:  resolution.Branch,
			BaseRef: resolution.Ref,
			Fetched: fetched,
		}, nil
	}
	remote, branch, qualifiedRemote, err := w.resolveConfiguredRemoteBranch(ctx, repo, branch)
	if err != nil {
		return ports.WorkspaceDefaultBranch{}, err
	}
	if err := w.validateBranch(ctx, repo, branch); err != nil {
		return ports.WorkspaceDefaultBranch{}, err
	}
	remoteRef := "refs/remotes/" + remote + "/" + branch
	if exists, err := w.refExists(ctx, repo, remoteRef); err != nil {
		return ports.WorkspaceDefaultBranch{}, err
	} else if exists {
		return ports.WorkspaceDefaultBranch{
			Remote:  remote,
			Branch:  branch,
			BaseRef: remoteRef,
		}, nil
	}
	if !qualifiedRemote {
		localRef := "refs/heads/" + branch
		if exists, err := w.refExists(ctx, repo, localRef); err != nil {
			return ports.WorkspaceDefaultBranch{}, err
		} else if exists {
			return ports.WorkspaceDefaultBranch{
				Remote:  remote,
				Branch:  branch,
				BaseRef: localRef,
			}, nil
		}
	}
	if !qualifiedRemote && gitdefault.New(w.binary, gitdefault.Runner(w.run)).UnbornCloneBranch(ctx, repo) == branch {
		return ports.WorkspaceDefaultBranch{}, nil
	}
	return ports.WorkspaceDefaultBranch{
		Remote:  remote,
		Branch:  branch,
		BaseRef: remoteRef,
	}, nil
}

// FetchDefaultBranch refreshes the exact target returned by
// ResolveDefaultBranch using an explicit refspec.
func (w *Workspace) FetchDefaultBranch(ctx context.Context, repoPath string, target ports.WorkspaceDefaultBranch) error {
	repo, err := physicalAbs(repoPath)
	if err != nil {
		return errors.Errorf("gitworktree: repo path: %w", err)
	}
	if strings.TrimSpace(target.Remote) == "" {
		return errors.New("gitworktree: remote is required")
	}
	if strings.TrimSpace(target.Branch) == "" {
		return errors.New("gitworktree: branch is required")
	}
	wantRef := "refs/remotes/" + target.Remote + "/" + target.Branch
	localRef := "refs/heads/" + target.Branch
	if target.BaseRef == localRef {
		return nil
	}
	if target.BaseRef != wantRef {
		return errors.Errorf("gitworktree: invalid default branch target %q (want %q)", target.BaseRef, wantRef)
	}
	err = w.validateBranch(ctx, repo, target.Branch)
	if errors.Is(err, ErrBranchInvalid) {
		return err
	}
	remoteConfirmsMissing := func() bool { return true }
	if target.Requested && w.onlyRemoteKnowsBranch(ctx, repo, target) {
		// Beside the fetch, not after it, so a slow remote has the whole limit for each answer.
		lookupCtx, cancelLookup := context.WithCancel(ctx)
		lookedUp := make(chan struct{})
		var lookupErr error
		go func() {
			defer close(lookedUp)
			_, lookupErr = w.run(lookupCtx, w.binary, remoteBranchExistsArgs(repo, target.Remote, target.Branch)...)
		}()
		defer func() {
			cancelLookup()
			<-lookedUp
		}()
		remoteConfirmsMissing = func() bool {
			<-lookedUp
			return exitCode(lookupErr) == remoteBranchMissingExitCode
		}
	}
	if err == nil {
		_, err = w.run(ctx, w.binary, fetchBranchArgs(repo, target.Remote, target.Branch)...)
	}
	if err == nil {
		return nil
	}
	if !remoteConfirmsMissing() {
		return errors.Errorf("%w: %q was not found locally and could not be looked up on %q; check the connection and retry, or, if the branch is new, name the branch it starts from with --base (%v)", ErrBranchNotFetched, target.Branch, target.Remote, err)
	}
	return errors.Errorf("gitworktree: fetch %s %s: %w", target.Remote, target.Branch, err)
}

// onlyRemoteKnowsBranch reports that the branch is not known locally, so only
// its remote can tell whether it exists.
func (w *Workspace) onlyRemoteKnowsBranch(fetchCtx context.Context, repo string, target ports.WorkspaceDefaultBranch) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(fetchCtx), defaultBranchResolutionBudget)
	defer cancel()
	for _, ref := range []string{"refs/heads/" + target.Branch, target.BaseRef} {
		exists, err := w.refExists(ctx, repo, ref)
		if err != nil {
			// A broken repository gets its own recovery message from Create.
			return exitCode(err) != gitFatalExitCode
		}
		if exists {
			return false
		}
	}
	exists, err := w.remoteExists(ctx, repo, target.Remote)
	return err != nil || exists
}

func exitCode(err error) int {
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode()
	}
	return -1
}

func (w *Workspace) remoteExists(ctx context.Context, repo, remote string) (bool, error) {
	out, err := w.run(ctx, w.binary, remoteListArgs(repo)...)
	if err != nil {
		return false, errors.Errorf("gitworktree: list remotes: %w", err)
	}
	for _, candidate := range strings.Fields(string(out)) {
		if candidate == remote {
			return true, nil
		}
	}
	return false, nil
}

// Create adds a git worktree for the session under the managed root, checking
// out the requested branch, and returns where it landed.
func (w *Workspace) Create(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	if err := validateConfig(cfg); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	repo, err := w.repoPathForConfig(cfg)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	if err := w.enableWorktreeConfig(ctx, repo); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	if err := w.validateBranch(ctx, repo, cfg.Branch); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	if cfg.RequireNewBranch {
		exists, err := w.branchNameTaken(ctx, repo, cfg.Branch, true)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
		if exists {
			return ports.WorkspaceInfo{}, errors.Errorf("%w: %q", ports.ErrWorkspaceBranchAlreadyExists, cfg.Branch)
		}
	}
	if cfg.FreshBranch && !cfg.RequireNewBranch {
		if cfg.Branch, err = w.unusedBranch(ctx, repo, cfg.Branch); err != nil {
			return ports.WorkspaceInfo{}, err
		}
	}
	path, err := w.managedPath(cfg)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	if info, ok, err := w.existingWorktree(ctx, repo, path, cfg); err != nil {
		return ports.WorkspaceInfo{}, err
	} else if ok {
		if cfg.FreshBranch {
			return ports.WorkspaceInfo{}, errors.Errorf("gitworktree: prepared workspace path %q already exists", path)
		}
		refs, err := w.resolveWorktreeRefsLocalWithBudget(ctx, repo, cfg.Branch, cfg.BaseBranch)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
		info.BaseRef = refs.baseRef
		return info, nil
	}
	seedRef := ""
	seedSHA := ""
	if cfg.FreshBranch && cfg.StartRef == "" {
		resolveRefs := w.resolveWorktreeRefsWithBudget
		if cfg.BaseRef != "" {
			resolveRefs = w.resolveWorktreeRefsLocalWithBudget
		}
		refs, err := resolveRefs(ctx, repo, cfg.Branch, cfg.BaseBranch)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
		cfg.BaseRef, seedRef = refs.baseRef, refs.seedRef
		if cfg.StartPoint != "" {
			seedRef = cfg.StartPoint
		}
		seedSHA, err = w.revParse(ctx, repo, seedRef)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
	}
	if cfg.FreshBranch && cfg.StartRef != "" {
		seedRef = cfg.StartRef
		seedSHA, err = w.revParse(ctx, repo, seedRef)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
	}
	baseRef, err := w.addWorktree(ctx, repo, path, cfg.Branch, cfg.BaseBranch, worktreeRefs{baseRef: cfg.BaseRef, seedRef: seedRef}, true, cfg.RequireNewBranch)
	if err != nil {
		// An occupied path is refused before git runs, so there is no prepared
		// branch or worktree to roll back, and the rollback would misreport the
		// untouched folder as an unregistered partial worktree.
		if cfg.FreshBranch && !errors.Is(err, ErrPathOccupied) {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer cancel()
			info := ports.WorkspaceInfo{Path: path, Branch: cfg.Branch, BaseSHA: seedSHA, BaseRef: cfg.BaseRef, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID, RepoPath: repo}
			remaining, cleanupErr := w.rollbackPreparedAdd(cleanupCtx, info)
			if cleanupErr != nil {
				return remaining, errors.Join(err, cleanupErr)
			}
		}
		return ports.WorkspaceInfo{}, err
	}
	var baseSHA string
	if cfg.FreshBranch {
		baseSHA = seedSHA
	}
	w.deleteOrphanedFileSnapshots(ctx, repo)
	return ports.WorkspaceInfo{Path: path, Branch: cfg.Branch, BaseSHA: baseSHA, BaseRef: baseRef, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID, RepoPath: repo}, nil
}

// rollbackPreparedAdd cleans only the exact registered worktree, without
// forcing dirty files away, then deletes the branch only at its creation SHA.
func (w *Workspace) rollbackPreparedAdd(ctx context.Context, info ports.WorkspaceInfo) (ports.WorkspaceInfo, error) {
	records, err := w.listRecords(ctx, info.RepoPath)
	if err != nil {
		return info, err
	}
	if record, ok := findWorktree(records, info.Path); ok {
		if record.Branch != info.Branch {
			info.Path = ""
			return info, errors.Errorf("gitworktree: prepared path is registered on another branch %q", record.Branch)
		}
		if err := w.Destroy(ctx, info); err != nil {
			return info, err
		}
	} else {
		nonEmpty, err := pathExistsNonEmpty(info.Path)
		if err != nil {
			return info, err
		}
		if nonEmpty {
			return info, errors.Errorf("gitworktree: preserve unregistered partial worktree %q: %w", info.Path, ports.ErrWorkspaceDirty)
		}
		if err := os.Remove(info.Path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return info, err
		}
		info.Path = ""
	}
	if err := w.DeletePreparedBranch(ctx, info); err != nil {
		return info, err
	}
	return ports.WorkspaceInfo{}, nil
}

// CreateWorkspaceProject materialises a root-as-repo workspace session: the
// parent repo worktree is created at the session root, then each registered
// child repo is created at its relative path inside that root. All repos share
// one branch name; if the requested branch already exists in any repo, one
// suffixed branch that is free in every repo is selected and used everywhere.
func (w *Workspace) CreateWorkspaceProject(ctx context.Context, cfg ports.WorkspaceProjectConfig) (ports.WorkspaceProjectInfo, error) {
	if err := validateWorkspaceProjectConfig(cfg); err != nil {
		return ports.WorkspaceProjectInfo{}, err
	}
	rootRepo, err := physicalAbs(cfg.RootRepoPath)
	if err != nil {
		return ports.WorkspaceProjectInfo{}, errors.Errorf("gitworktree: root repo path: %w", err)
	}
	if err := w.enableWorktreeConfig(ctx, rootRepo); err != nil {
		return ports.WorkspaceProjectInfo{}, err
	}
	rootPath, err := w.managedPath(ports.WorkspaceConfig{
		ProjectID:     cfg.ProjectID,
		SessionID:     cfg.SessionID,
		Kind:          cfg.Kind,
		SessionPrefix: cfg.SessionPrefix,
		Branch:        firstNonEmpty(cfg.Branch, defaultSessionBranchName(cfg.SessionID)),
	})
	if err != nil {
		return ports.WorkspaceProjectInfo{}, err
	}
	repos := make([]workspaceProjectRepo, 0, len(cfg.Repos)+1)
	repos = append(repos, workspaceProjectRepo{
		name:       domain.RootWorkspaceRepoName,
		repoPath:   rootRepo,
		outputPath: rootPath,
		baseBranch: cfg.BaseBranch,
		baseRef:    cfg.BaseRef,
	})
	for _, child := range cfg.Repos {
		repoPath, err := physicalAbs(child.RepoPath)
		if err != nil {
			return ports.WorkspaceProjectInfo{}, errors.Errorf("gitworktree: child repo %q path: %w", child.Name, err)
		}
		if err := w.enableWorktreeConfig(ctx, repoPath); err != nil {
			return ports.WorkspaceProjectInfo{}, errors.Errorf("gitworktree: child repo %q: %w", child.Name, err)
		}
		rel, err := cleanRelativePath(child.RelativePath)
		if err != nil {
			return ports.WorkspaceProjectInfo{}, errors.Errorf("gitworktree: child repo %q: %w", child.Name, err)
		}
		outPath, err := w.validateManagedPath(filepath.Join(rootPath, filepath.FromSlash(rel)))
		if err != nil {
			return ports.WorkspaceProjectInfo{}, errors.Errorf("gitworktree: child repo %q path: %w", child.Name, err)
		}
		repos = append(repos, workspaceProjectRepo{
			name:         child.Name,
			relativePath: rel,
			repoPath:     repoPath,
			outputPath:   outPath,
			baseBranch:   child.BaseBranch,
			baseRef:      child.BaseRef,
		})
	}
	requestedBranch := firstNonEmpty(cfg.Branch, defaultSessionBranchName(cfg.SessionID))
	existing := make(map[int]struct{}, len(repos))
	recovering := false
	for i, repo := range repos {
		records, err := w.listRecords(ctx, repo.repoPath)
		if err != nil {
			return ports.WorkspaceProjectInfo{}, err
		}
		record, ok := findWorktree(records, repo.outputPath)
		if !ok {
			continue
		}
		if record.Branch != requestedBranch {
			return ports.WorkspaceProjectInfo{}, errors.Errorf(
				"gitworktree: managed path %q already contains branch %q, want %q",
				repo.outputPath, record.Branch, requestedBranch,
			)
		}
		recovering = true
		missing, err := registeredWorktreeDirMissing(record)
		if err != nil {
			return ports.WorkspaceProjectInfo{}, err
		}
		if !missing {
			existing[i] = struct{}{}
		}
	}
	branch := requestedBranch
	if !recovering && !cfg.ReuseBranch {
		branch, err = w.workspaceProjectBranch(ctx, repos, requestedBranch, cfg.FreshBranch, cfg.RequireNewBranch)
		if err != nil {
			return ports.WorkspaceProjectInfo{}, err
		}
	}
	// Resolve every repository base before creating the first worktree,
	// preventing a later unresolved child from leaving session branches behind
	// in earlier repos. One remote budget covers the full pass; local-ref
	// fallback remains available after it expires.
	remoteCtx, cancelRemote := context.WithTimeout(ctx, defaultBranchResolutionBudget)
	defer cancelRemote()
	resolveErrs := make([]error, len(repos))
	inParallel(len(repos), func(i int) {
		if i == 0 && cfg.StartRef != "" {
			repos[i].seedRef, repos[i].baseRef = cfg.StartRef, cfg.StartRef
			return
		}
		resolveErrs[i] = w.resolveWorkspaceProjectBase(ctx, remoteCtx, &repos[i], i == 0, branch)
	})
	for _, err := range resolveErrs {
		if err != nil {
			return ports.WorkspaceProjectInfo{}, err
		}
	}
	created := make([]workspaceProjectRepo, 0, len(repos))
	touched := make([]ports.WorkspaceRepoInfo, 0, len(repos))
	out := ports.WorkspaceProjectInfo{Worktrees: make([]ports.WorkspaceRepoInfo, 0, len(repos))}
	fail := func(cause error) (ports.WorkspaceProjectInfo, error) {
		if cfg.FreshBranch {
			return w.rollbackWorkspaceProjectPreparation(ctx, out, touched, cause)
		}
		// A cancelled or expired start must still remove what it created, or a
		// retry would treat the half-built root as existing on the next attempt.
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		for i := len(created) - 1; i >= 0; i-- {
			_ = w.forceDestroyPath(cleanupCtx, created[i].repoPath, created[i].outputPath)
		}
		return ports.WorkspaceProjectInfo{}, cause
	}
	added := make([]workspaceProjectAdd, len(repos))
	for _, wave := range workspaceProjectWaves(repos) {
		inParallel(len(wave), func(n int) {
			i := wave[n]
			_, recovered := existing[i]
			added[i] = w.addWorkspaceProjectRepo(ctx, cfg, repos[i], branch, recovered)
		})
		var failure error
		for _, i := range wave {
			if added[i].touched {
				touched = append(touched, added[i].info)
			}
			if added[i].created {
				created = append(created, repos[i])
			}
			if failure == nil {
				failure = added[i].err
			}
		}
		out.Worktrees = out.Worktrees[:0]
		for i, add := range added {
			if add.done {
				info := add.info
				info.BaseSHA = add.baseSHA
				out.Worktrees = append(out.Worktrees, info)
				if repos[i].name == domain.RootWorkspaceRepoName {
					rootSHA := add.baseSHA
					if cfg.FreshBranch {
						rootSHA = info.CreationSHA
					}
					out.Root = ports.WorkspaceInfo{Path: info.Path, Branch: branch, BaseSHA: rootSHA, BaseRef: info.BaseRef, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID}
				}
			}
		}
		if failure != nil {
			return fail(failure)
		}
	}
	return out, nil
}

type workspaceProjectAdd struct {
	info    ports.WorkspaceRepoInfo
	baseSHA string
	touched bool
	created bool
	done    bool
	err     error
}

func (w *Workspace) addWorkspaceProjectRepo(ctx context.Context, cfg ports.WorkspaceProjectConfig, repo workspaceProjectRepo, branch string, recovered bool) workspaceProjectAdd {
	creationSHA := ""
	if repo.unbornBranch != "" {
		creationSHA = ports.UnbornCreationSHA
	} else if cfg.FreshBranch {
		localBranch, err := w.refExists(ctx, repo.repoPath, "refs/heads/"+branch)
		if err != nil {
			return workspaceProjectAdd{err: err}
		}
		// A recovered branch may already contain user commits. Only a SHA
		// durably captured by its original creation can authorize deletion.
		if !localBranch {
			creationSHA, err = w.revParse(ctx, repo.repoPath, repo.seedRef)
			if err != nil {
				return workspaceProjectAdd{err: err}
			}
		}
	}
	add := workspaceProjectAdd{info: ports.WorkspaceRepoInfo{
		RepoName: repo.name, RepoPath: repo.repoPath, Path: repo.outputPath,
		Branch: branch, CreationSHA: creationSHA, BaseRef: repo.baseRef,
		SessionID: cfg.SessionID, ProjectID: cfg.ProjectID, RelativePath: repo.relativePath,
	}}
	if repo.unbornBranch == "" {
		add.baseSHA, add.err = w.revParse(ctx, repo.repoPath, repo.baseRef)
		if add.err != nil {
			return add
		}
		add.info.BaseSHA = add.baseSHA
	}
	if !recovered {
		add.touched = cfg.FreshBranch
		add.baseSHA, add.err = w.createWorkspaceProjectRepo(ctx, repo, branch, cfg.RequireNewBranch)
		if add.err != nil {
			return add
		}
		add.created = true
	}
	add.done = true
	return add
}

// workspaceProjectWaves groups repos by nesting depth: a repo's folder must
// exist before one nested inside it is added.
func workspaceProjectWaves(repos []workspaceProjectRepo) [][]int {
	var waves [][]int
	for i, repo := range repos {
		depth := 0
		for _, other := range repos {
			if strings.HasPrefix(repo.outputPath, other.outputPath+string(filepath.Separator)) {
				depth++
			}
		}
		for len(waves) <= depth {
			waves = append(waves, nil)
		}
		waves[depth] = append(waves[depth], i)
	}
	return waves
}

const maxParallelRepoGit = 4

func inParallel(count int, work func(int)) {
	var group sync.WaitGroup
	slots := make(chan struct{}, maxParallelRepoGit)
	for i := range count {
		slots <- struct{}{}
		group.Go(func() {
			defer func() { <-slots }()
			work(i)
		})
	}
	group.Wait()
}

func (w *Workspace) resolveWorkspaceProjectBase(ctx, remoteCtx context.Context, repo *workspaceProjectRepo, root bool, branch string) error {
	if root {
		refs, err := w.resolveWorkspaceRootRefs(ctx, remoteCtx, repo.repoPath, repo.baseBranch, repo.baseRef == "")
		if err != nil {
			return errors.Errorf("gitworktree: resolve workspace repo %q base: %w", repo.name, err)
		}
		repo.seedRef, repo.baseRef = refs.seedRef, refs.baseRef
		return nil
	}
	if repo.baseRef != "" {
		repo.seedRef = repo.baseRef
		requestedRef := "origin/" + branch
		if exists, err := w.refExists(ctx, repo.repoPath, requestedRef); err != nil {
			return errors.Errorf("gitworktree: inspect workspace repo %q requested branch: %w", repo.name, err)
		} else if exists {
			repo.seedRef = requestedRef
		}
		return nil
	}
	if repo.baseBranch == "" {
		repo.unbornBranch = gitdefault.New(w.binary, gitdefault.Runner(w.run)).UnbornCloneBranch(ctx, repo.repoPath)
		if repo.unbornBranch != "" {
			return nil
		}
	}
	refs, err := w.resolveWorktreeRefs(ctx, remoteCtx, repo.repoPath, branch, repo.baseBranch, true)
	if err != nil {
		return errors.Errorf("gitworktree: resolve workspace repo %q base: %w", repo.name, err)
	}
	repo.seedRef, repo.baseRef = refs.seedRef, refs.baseRef
	return nil
}

func (w *Workspace) rollbackWorkspaceProjectPreparation(ctx context.Context, out ports.WorkspaceProjectInfo, touched []ports.WorkspaceRepoInfo, cause error) (ports.WorkspaceProjectInfo, error) {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	keep := make(map[string]bool, len(out.Worktrees)+len(touched))
	for _, row := range out.Worktrees {
		keep[row.Path] = true // recovered worktrees are not ours to roll back
	}
	for i := len(touched) - 1; i >= 0; i-- {
		row := touched[i]
		info := ports.WorkspaceInfo{Path: row.Path, Branch: row.Branch, BaseSHA: row.CreationSHA, BaseRef: row.BaseRef, RepoPath: row.RepoPath, SessionID: row.SessionID, ProjectID: row.ProjectID}
		if _, err := w.rollbackPreparedAdd(cleanupCtx, info); err != nil {
			cause = errors.Join(cause, err)
			keep[row.Path] = true
			// A nested child can be ignored by its parent repo. If it is dirty,
			// the parent may look clean and remove the child's files, so do not
			// continue teardown toward the root after any child failure.
			break
		}
		delete(keep, row.Path)
	}
	remaining := ports.WorkspaceProjectInfo{Worktrees: make([]ports.WorkspaceRepoInfo, 0, len(keep))}
	for _, row := range append(out.Worktrees, touched...) {
		if !keep[row.Path] {
			continue
		}
		remaining.Worktrees = append(remaining.Worktrees, row)
		delete(keep, row.Path)
		if row.RepoName == domain.RootWorkspaceRepoName {
			remaining.Root = ports.WorkspaceInfo{Path: row.Path, Branch: row.Branch, BaseSHA: row.CreationSHA, BaseRef: row.BaseRef, RepoPath: row.RepoPath, SessionID: row.SessionID, ProjectID: row.ProjectID}
		}
	}
	return remaining, cause
}

func (w *Workspace) resolveWorkspaceRootRefs(ctx, remoteCtx context.Context, repo, configuredBranch string, fetchBase bool) (worktreeRefs, error) {
	branch := strings.TrimSpace(configuredBranch)
	if branch == "" {
		if out, err := w.run(ctx, w.binary, "-C", repo, "config", "--local", "--get", gitdefault.ManagedDefaultConfigKey); err == nil {
			branch = strings.TrimSpace(string(out))
		}
	}
	if branch == "" {
		return w.repairWorkspaceRootDefault(ctx, repo)
	}
	if fetchBase {
		w.fetchConfiguredBaseBestEffort(remoteCtx, repo, branch)
	}
	return w.resolveWorktreeRefsFromDefault(ctx, repo, "", branch)
}

func (w *Workspace) repairWorkspaceRootDefault(ctx context.Context, repo string) (worktreeRefs, error) {
	out, err := w.run(ctx, w.binary, "-C", repo, "symbolic-ref", "--short", "HEAD")
	if err != nil {
		return worktreeRefs{}, err
	}
	branch := strings.TrimSpace(string(out))
	if err := w.validateBranch(ctx, repo, branch); err != nil {
		return worktreeRefs{}, err
	}
	ref := "refs/heads/" + branch
	exists, err := w.refExists(ctx, repo, ref)
	if err != nil {
		return worktreeRefs{}, err
	}
	if !exists {
		return worktreeRefs{}, errors.Errorf("workspace root local branch %q has no commit", branch)
	}
	if _, err := w.run(ctx, w.binary, "-C", repo, "config", "--local", gitdefault.ManagedDefaultConfigKey, branch); err != nil {
		return worktreeRefs{}, err
	}
	return worktreeRefs{seedRef: ref, baseRef: ref}, nil
}

// DestroyWorkspaceProject removes worktrees children first, preserving any
// uncommitted changes even when a start is cancelled after publication.
func (w *Workspace) DestroyWorkspaceProject(ctx context.Context, info ports.WorkspaceProjectInfo) error {
	var firstErr error
	for i := len(info.Worktrees) - 1; i >= 0; i-- {
		wt := info.Worktrees[i]
		if wt.Path == "" {
			continue
		}
		repoPath := wt.RepoPath
		if repoPath == "" {
			if firstErr == nil {
				firstErr = errors.Errorf("gitworktree: missing repo path for worktree %q", wt.Path)
			}
			continue
		}
		baseSHA := wt.CreationSHA
		if baseSHA == "" {
			baseSHA = wt.BaseSHA
		}
		err := w.Destroy(ctx, ports.WorkspaceInfo{Path: wt.Path, Branch: wt.Branch, BaseSHA: baseSHA, SessionID: wt.SessionID, ProjectID: wt.ProjectID, RepoPath: repoPath})
		if errors.Is(err, ports.ErrWorkspaceDirty) {
			return err
		}
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Destroy removes the session's worktree and prunes it from the repo, refusing
// (rather than force-deleting) if git still has the path registered afterwards.
func (w *Workspace) Destroy(ctx context.Context, info ports.WorkspaceInfo) error {
	_, err := w.DestroyReclaim(ctx, info)
	return err
}

// DestroyReclaim is Destroy plus the reclaim outcome. A worktree directory that
// was already gone before this call leaves nothing for `git worktree remove` to
// operate on: the prune below still clears the stale registration and the final
// os.RemoveAll is a no-op on a missing path, so the whole teardown reports
// success without any disk having been released. Callers that count reclaimed
// workspaces need that told apart from a real removal.
func (w *Workspace) DestroyReclaim(ctx context.Context, info ports.WorkspaceInfo) (ports.WorkspaceReclaim, error) {
	reclaim, err := w.destroy(ctx, info)
	if err == nil {
		w.deleteFileSnapshots(ctx, info)
	}
	return reclaim, err
}

// deleteFileSnapshots drops the Chat rollback snapshots of a session whose
// worktree is gone, since nothing can restore them any more, and then those of
// any other session in the repository whose worktree went without a Destroy. A
// failure only leaves unreachable refs behind, so it is logged rather than
// failing teardown.
func (w *Workspace) deleteFileSnapshots(ctx context.Context, info ports.WorkspaceInfo) {
	if info.SessionID == "" {
		return
	}
	repo, err := w.repoPathForInfo(info)
	if err == nil {
		err = filesnapshot.DeleteAll(ctx, repo, filesnapshot.SessionPrefix(info.SessionID))
	}
	if err != nil {
		w.logf("gitworktree: delete file snapshots for session %s: %v", info.SessionID, err)
		return
	}
	w.deleteOrphanedFileSnapshots(ctx, repo)
}

// deleteOrphanedFileSnapshots drops the Chat rollback snapshots of every session
// whose worktree is no longer registered in repo, however that session ended. A
// failure only leaves unreachable refs behind, so it is logged.
func (w *Workspace) deleteOrphanedFileSnapshots(ctx context.Context, repo string) {
	records, err := w.listRecords(ctx, repo)
	if err == nil {
		paths := make([]string, len(records))
		for i, record := range records {
			paths[i] = record.Path
		}
		err = filesnapshot.DeleteOrphans(ctx, repo, paths)
	}
	if err != nil {
		w.logf("gitworktree: delete orphaned file snapshots in %s: %v", repo, err)
	}
}

// DeletePreparedBranch is called only after a speculative worktree is gone.
// A branch that moved beyond its original base belongs to the user and stays.
func (w *Workspace) DeletePreparedBranch(ctx context.Context, info ports.WorkspaceInfo) error {
	if info.Branch == "" || info.BaseSHA == "" {
		return nil
	}
	repo, err := w.repoPathForInfo(info)
	if err != nil {
		return err
	}
	if err := w.validateBranch(ctx, repo, info.Branch); err != nil {
		return err
	}
	unlock, err := repoTeardownLock(repo)
	if err != nil {
		return err
	}
	defer unlock()
	if err := w.requireReachableRepo(repo); err != nil {
		return err
	}
	branchRef := "refs/heads/" + info.Branch
	exists, err := w.refExists(ctx, repo, branchRef)
	if err != nil || !exists {
		return err
	}
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return err
	}
	if _, checkedOut := findWorktreeByBranch(records, info.Branch); checkedOut {
		return errors.Errorf("gitworktree: prepared branch %q is still checked out", info.Branch)
	}
	tip, err := w.revParse(ctx, repo, branchRef)
	if err != nil {
		return err
	}
	if tip != info.BaseSHA {
		return nil
	}
	if _, err := w.run(ctx, w.binary, "-C", repo, "update-ref", "-d", branchRef, tip); err != nil {
		return errors.Errorf("gitworktree: delete unmodified prepared branch %q: %w", info.Branch, err)
	}
	return nil
}

// preflightSubmodules refuses an already-dirty worktree before it is renamed
// when the worktree has submodules. Submodule dirtiness is included, so
// submodule.*.ignore cannot hide it. The worktree is left untouched.
func (w *Workspace) preflightSubmodules(ctx context.Context, path string) error {
	if _, err := os.Stat(filepath.Join(path, ".gitmodules")); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return errors.Errorf("gitworktree: inspect submodules in %q: %w", path, err)
	}
	dirty, err := w.isDirtyWithSubmodules(ctx, path)
	if err != nil {
		return err
	}
	if dirty {
		return errors.Errorf("gitworktree: refusing to remove %q: %w (worktree has uncommitted changes)", path, ports.ErrWorkspaceDirty)
	}
	return nil
}

// submoduleCheckout is one populated submodule working tree. parent is the
// display path of the containing submodule (empty at the worktree root), and
// path is the submodule path relative to that parent.
type submoduleCheckout struct {
	displayPath string
	parent      string
	path        string
	gitdir      string
}

// populatedSubmodules discovers every populated submodule, including nested
// ones, at the moved location. It reads the .gitmodules trees and checks for a
// .git entry instead of running git submodule foreach, because the rename broke
// each submodule's relative core.worktree and recursive git commands cannot
// enter them. Discovering here, at probe time, covers a submodule that a
// background writer populated after the pre-flight check.
func (w *Workspace) populatedSubmodules(ctx context.Context, movedPath, originalPath string) ([]submoduleCheckout, error) {
	if originalPath == "" {
		originalPath = movedPath
	}
	type dir struct {
		abs     string
		orig    string
		display string
		gitdir  string
	}
	queue := []dir{{abs: movedPath, orig: originalPath}}
	seen := make(map[string]struct{})
	var submodules []submoduleCheckout
	for len(queue) > 0 {
		current := queue[0]
		queue = queue[1:]
		clean := filepath.Clean(current.abs)
		if _, ok := seen[clean]; ok {
			continue
		}
		seen[clean] = struct{}{}
		var paths []string
		seenPaths := make(map[string]struct{})
		gitmodules := filepath.Join(current.abs, ".gitmodules")
		if _, err := os.Stat(gitmodules); err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return nil, errors.Errorf("gitworktree: inspect %q: %w", gitmodules, err)
			}
		} else {
			declared, err := w.submodulePaths(ctx, gitmodules)
			if err != nil {
				return nil, err
			}
			for _, p := range declared {
				if _, ok := seenPaths[p]; !ok {
					seenPaths[p] = struct{}{}
					paths = append(paths, p)
				}
			}
		}
		gitlinks, err := w.gitlinkPaths(ctx, current.abs, current.gitdir)
		if err != nil {
			return nil, err
		}
		for _, p := range gitlinks {
			if _, ok := seenPaths[p]; !ok {
				seenPaths[p] = struct{}{}
				paths = append(paths, p)
			}
		}
		for _, subPath := range paths {
			worktree := filepath.Join(current.abs, filepath.FromSlash(subPath))
			if rel, err := filepath.Rel(movedPath, worktree); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				return nil, errors.Errorf("gitworktree: submodule path %q escapes worktree %q", subPath, movedPath)
			}
			origWorktree := filepath.Join(current.orig, filepath.FromSlash(subPath))
			gitdir, populated, err := submoduleGitdir(movedPath, originalPath, worktree, origWorktree)
			if err != nil {
				return nil, errors.Errorf("gitworktree: resolve submodule %q in %q: %w", subPath, current.abs, err)
			}
			if !populated {
				continue
			}
			display := subPath
			if current.display != "" {
				display = current.display + "/" + subPath
			}
			submodules = append(submodules, submoduleCheckout{
				displayPath: display,
				parent:      current.display,
				path:        subPath,
				gitdir:      gitdir,
			})
			queue = append(queue, dir{abs: worktree, orig: origWorktree, display: display, gitdir: gitdir})
		}
	}
	return submodules, nil
}

// gitlinkPaths lists mode 160000 gitlink paths in one repo's index using
// NUL-delimited output so undeclared/embedded gitlinks are also discovered.
func (w *Workspace) gitlinkPaths(ctx context.Context, worktree, gitdir string) ([]string, error) {
	var out []byte
	var err error
	if gitdir == "" {
		out, err = w.run(ctx, w.binary, "-C", worktree, "ls-files", "--stage", "-z")
	} else {
		out, err = w.run(ctx, w.binary, "--git-dir", gitdir, "--work-tree", worktree, "ls-files", "--stage", "-z")
	}
	if err != nil {
		return nil, errors.Errorf("gitworktree: list gitlinks in %q: %w", worktree, err)
	}
	var paths []string
	for _, record := range strings.Split(string(out), "\x00") {
		if !strings.HasPrefix(record, "160000 ") {
			continue
		}
		_, subPath, ok := strings.Cut(record, "\t")
		if ok && subPath != "" {
			paths = append(paths, subPath)
		}
	}
	return paths, nil
}

// submodulePaths reads the submodule paths declared in one .gitmodules file.
// Output is NUL-delimited, so paths containing spaces or newlines survive.
func (w *Workspace) submodulePaths(ctx context.Context, gitmodules string) ([]string, error) {
	out, err := w.run(ctx, w.binary, "config", "--file", gitmodules, "--null", "--get-regexp", `^submodule\..*\.path$`)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
			return nil, nil
		}
		return nil, errors.Errorf("gitworktree: read submodule paths in %q: %w", gitmodules, err)
	}
	var paths []string
	for _, record := range strings.Split(string(out), "\x00") {
		if record == "" {
			continue
		}
		_, value, ok := strings.Cut(record, "\n")
		if !ok {
			return nil, errors.Errorf("gitworktree: malformed submodule path entry in %q", gitmodules)
		}
		paths = append(paths, value)
	}
	return paths, nil
}

// submoduleGitdir resolves a populated submodule's git directory from its .git
// entry, resolving relative targets against the original worktree path so
// worktrees moved to a different directory depth (such as orchestrator
// worktrees under .discarded) still find their gitdir.
func submoduleGitdir(movedRoot, originalRoot, movedWorktree, originalWorktree string) (string, bool, error) {
	dotGit := filepath.Join(movedWorktree, ".git")
	info, err := os.Lstat(dotGit)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}
	if info.IsDir() {
		return dotGit, true, nil
	}
	data, err := os.ReadFile(dotGit)
	if err != nil {
		return "", false, err
	}
	target, ok := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir: ")
	if !ok {
		return "", false, errors.New("malformed .git file")
	}
	if !filepath.IsAbs(target) {
		base := originalWorktree
		if base == "" {
			base = movedWorktree
		}
		resolved := filepath.Clean(filepath.Join(base, target))
		if originalRoot != "" && movedRoot != "" {
			if rel, err := filepath.Rel(originalRoot, resolved); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				return filepath.Clean(filepath.Join(movedRoot, rel)), true, nil
			}
		}
		return resolved, true, nil
	}
	return filepath.Clean(target), true, nil
}

// isDirtyIgnoringSubmodules probes only the worktree's own files. The rename
// broke each submodule's relative core.worktree, so the superproject status
// cannot recurse safely; submodule content is checked separately.
func (w *Workspace) isDirtyIgnoringSubmodules(ctx context.Context, path string) (bool, error) {
	out, err := w.run(ctx, w.binary, "-C", path, "status", "--porcelain", "--ignore-submodules=all")
	if err != nil {
		return false, errors.Errorf("gitworktree: status %q: %w", path, err)
	}
	if strings.TrimSpace(string(out)) != "" {
		return true, nil
	}
	// --ignore-submodules=all also hides a staged gitlink change, and a
	// background writer can stage one after the pre-flight probe. Compare the
	// superproject index with HEAD without recursing into submodule worktrees.
	staged, err := w.run(ctx, w.binary, "-C", path, "diff-index", "--cached", "--name-only", "--ignore-submodules=none", "HEAD", "--")
	if err != nil {
		return false, errors.Errorf("gitworktree: staged diff %q: %w", path, err)
	}
	return strings.TrimSpace(string(staged)) != "", nil
}

// submodulesDirty reports whether any populated submodule differs from the
// superproject at movedPath, and whether the probe was conclusive. It runs at
// the moved location with explicit gitdirs because the rename broke each
// submodule's relative core.worktree. Each checkout is checked for working
// tree, index, and untracked changes, and its HEAD is compared to the gitlink
// in its parent's index, so a commit made after the pre-check is not silently
// deleted.
func (w *Workspace) submodulesDirty(ctx context.Context, movedPath string, submodules []submoduleCheckout) (reason string, dirty, conclusive bool) {
	gitdirs := make(map[string]string, len(submodules))
	for _, sm := range submodules {
		gitdirs[sm.displayPath] = sm.gitdir
	}
	for _, sm := range submodules {
		worktree := filepath.Join(movedPath, filepath.FromSlash(sm.displayPath))
		out, err := w.run(ctx, w.binary, "--git-dir", sm.gitdir, "--work-tree", worktree, "status", "--porcelain", "--ignore-submodules=all")
		if err != nil {
			return "", false, false
		}
		if strings.TrimSpace(string(out)) != "" {
			return fmt.Sprintf("submodule %q has uncommitted changes", sm.displayPath), true, true
		}

		// Pruning deletes .git/worktrees/<id>/modules/<name> along with the
		// submodule's object store, local branches, reflogs, and stashes.
		// Check stashes before --reflog so a stash is reported as stashed
		// changes rather than unpushed commits, and avoid --all so tags fetched
		// from upstream whose branch was deleted do not look like unpushed work
		// (a submodule pinned directly to an off-branch tag is still refused).
		stashes, err := w.run(ctx, w.binary, "--git-dir", sm.gitdir, "--work-tree", worktree, "for-each-ref", "refs/stash")
		if err != nil {
			return "", false, false
		}
		if strings.TrimSpace(string(stashes)) != "" {
			return fmt.Sprintf("submodule %q has stashed changes", sm.displayPath), true, true
		}
		unpushed, err := w.run(ctx, w.binary, "--git-dir", sm.gitdir, "--work-tree", worktree, "rev-list", "--branches", "HEAD", "--reflog", "--not", "--remotes")
		if err != nil {
			return "", false, false
		}
		if strings.TrimSpace(string(unpushed)) != "" {
			return fmt.Sprintf("submodule %q has unpushed commits", sm.displayPath), true, true
		}

		head, err := w.run(ctx, w.binary, "--git-dir", sm.gitdir, "--work-tree", worktree, "rev-parse", "HEAD")
		if err != nil {
			return "", false, false
		}

		var indexed []byte
		if sm.parent == "" {
			indexed, err = w.run(ctx, w.binary, "-C", movedPath, "ls-files", "--stage", "--", ":(literal)"+sm.path)
		} else {
			parentGitdir, ok := gitdirs[sm.parent]
			if !ok {
				return "", false, false
			}
			parentWT := filepath.Join(movedPath, filepath.FromSlash(sm.parent))
			indexed, err = w.run(ctx, w.binary, "--git-dir", parentGitdir, "--work-tree", parentWT, "ls-files", "--stage", "--", ":(literal)"+sm.path)
		}
		if err != nil {
			return "", false, false
		}
		lines := strings.Split(strings.TrimSpace(string(indexed)), "\n")
		if len(lines) == 0 || lines[0] == "" {
			return "", false, false
		}
		entry := strings.Fields(lines[0])
		if len(entry) < 3 {
			return "", false, false
		}
		if entry[2] != "0" || len(lines) > 1 {
			return fmt.Sprintf("submodule %q has unmerged changes", sm.displayPath), true, true
		}
		if strings.TrimSpace(string(head)) != entry[1] {
			return fmt.Sprintf("submodule %q HEAD differs from superproject index", sm.displayPath), true, true
		}
	}
	return "", false, true
}

func (w *Workspace) destroy(ctx context.Context, info ports.WorkspaceInfo) (ports.WorkspaceReclaim, error) {
	if info.Path == "" {
		return ports.WorkspaceReclaimAlreadyAbsent, errors.Errorf("%w: empty path", ErrUnsafePath)
	}
	repo, err := w.repoPathForInfo(info)
	if err != nil {
		return ports.WorkspaceReclaimAlreadyAbsent, err
	}
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return ports.WorkspaceReclaimAlreadyAbsent, err
	}
	// Serialize this repo's teardown against other sessions of the same project
	// being killed concurrently; git worktree metadata is shared per repo.
	unlock, err := repoTeardownLock(repo)
	if err != nil {
		return ports.WorkspaceReclaimAlreadyAbsent, errors.Errorf("gitworktree: repo path: %w", err)
	}
	defer unlock()
	// Sampled before any teardown step runs, so it reflects the state this call
	// found rather than the state it left behind. Only a definite absence counts
	// as already-absent; a stat that fails for any other reason (permissions, a
	// racing writer) stays on the removed path so an unknown is never reported
	// as "nothing to do".
	reclaim := ports.WorkspaceReclaimRemoved
	if _, statErr := os.Lstat(path); errors.Is(statErr, os.ErrNotExist) {
		reclaim = ports.WorkspaceReclaimAlreadyAbsent
	}
	if err := w.requireReachableRepo(repo); err != nil {
		return reclaim, err
	}
	// A speculative add may have left a nonempty directory before Git registered
	// it. Never treat that as a clean worktree just because it has no registration.
	if info.BaseSHA != "" {
		records, err := w.listRecords(ctx, repo)
		if err != nil {
			return reclaim, err
		}
		if _, registered := findWorktree(records, path); !registered {
			nonEmpty, err := pathExistsNonEmpty(path)
			if err != nil {
				return reclaim, err
			}
			if nonEmpty {
				return reclaim, errors.Errorf("gitworktree: preserve unregistered partial worktree %q: %w", path, ports.ErrWorkspaceDirty)
			}
		}
	}
	// Move the directory aside rather than waiting out `git worktree remove`'s
	// walk of an ignored-file mountain; falls through to the git-driven path
	// below whenever the move is not clearly safe.
	if handled, err := w.discardWorktree(ctx, repo, path); handled {
		return reclaim, err
	}
	_, removeErr := w.run(ctx, w.binary, worktreeRemoveArgs(repo, path)...)
	// The lift reads the registration's lock from porcelain output, which git
	// never translates, rather than matching the remove error's text.
	if removeErr != nil && w.liftStaleAddLock(ctx, repo, path) {
		_, removeErr = w.run(ctx, w.binary, worktreeRemoveArgs(repo, path)...)
	}
	if _, err := w.run(ctx, w.binary, worktreePruneArgs(repo)...); err != nil {
		return reclaim, errors.Errorf("gitworktree: worktree prune: %w", err)
	}
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return reclaim, err
	}
	if rec, ok := findWorktree(records, path); ok {
		if removeErr != nil {
			if rec.Locked || isLockedWorktreeRemoveError(removeErr) {
				return reclaim, errors.Errorf("gitworktree: refusing to remove %q: %w (worktree remove: %w)", path, ports.ErrWorkspaceLocked, removeErr)
			}
			// Distinguish the dirty-worktree refusal (uncommitted agent work)
			// from other registration leftovers (e.g. a locked worktree) so the
			// Session Manager can preserve the workspace without erroring.
			dirty, statusErr := w.isDirty(ctx, path)
			if statusErr == nil && dirty {
				return reclaim, errors.Errorf("gitworktree: refusing to remove %q: %w (worktree remove: %w)", path, ports.ErrWorkspaceDirty, removeErr)
			}
			if statusErr != nil {
				// A failed probe must stay visible: without it the caller can't
				// tell "not dirty" from "couldn't check".
				return reclaim, errors.Errorf("gitworktree: refusing to remove %q: path is still registered after git worktree prune (worktree remove: %w; dirty probe: %w)", path, removeErr, statusErr)
			}
			return reclaim, errors.Errorf("gitworktree: refusing to remove %q: path is still registered after git worktree prune (worktree remove: %w)", path, removeErr)
		}
		return reclaim, errors.Errorf("gitworktree: refusing to remove %q: path is still registered after git worktree prune", path)
	}
	if err := removeAllWithRetry(ctx, path); err != nil {
		if errors.Is(err, errRemoveRetryExhausted) {
			return reclaim, errors.Errorf("gitworktree: remove unregistered path %q: %w (cause: %w)", path, ports.ErrWorkspaceDeferred, err)
		}
		return reclaim, errors.Errorf("gitworktree: remove unregistered path %q: %w", path, err)
	}
	return reclaim, nil
}

// ForceDestroy removes the session's worktree unconditionally (--force), prunes
// it from git's worktree list, and falls back to os.RemoveAll if any filesystem
// residue remains.
//
// ponytail: only safe to call AFTER the session's uncommitted work has been
// captured via StashUncommitted. Calling it before capture silently
// discards agent work. For interactive teardown (ao session kill, ao cleanup)
// use Destroy, which refuses dirty worktrees via ErrWorkspaceDirty.
func (w *Workspace) ForceDestroy(ctx context.Context, info ports.WorkspaceInfo) error {
	if info.Path == "" {
		return errors.Errorf("%w: empty path", ErrUnsafePath)
	}
	repo, err := w.repoPathForInfo(info)
	if err != nil {
		return err
	}
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return err
	}
	unlock, err := repoTeardownLock(repo)
	if err != nil {
		return errors.Errorf("gitworktree: repo path: %w", err)
	}
	defer unlock()
	if err := w.requireReachableRepo(repo); err != nil {
		return err
	}
	// Force teardown has no refusal to honour, so the move is unconditional:
	// rename the directory out of the way, drop the registration, unlink in the
	// background. This runs on daemon shutdown and orchestrator replacement,
	// which stalled on the same unlink that used to stall a kill.
	if discarded, moved := w.discard(path); moved {
		// A failed prune must leave both halves intact. Deleting anyway would
		// report failure while destroying the directory and stranding its
		// registration, and that dangling entry blocks the path from being
		// used again; restoring lets the caller retry against the state it
		// started from.
		if _, err := w.run(ctx, w.binary, worktreePruneArgs(repo)...); err != nil {
			w.undiscard(discarded, path)
			return errors.Errorf("gitworktree: worktree prune: %w", err)
		}
		w.removeInBackground(discarded)
		return nil
	}
	// --force bypasses git's dirty check; errors here are advisory (the path may
	// already be gone). We proceed to prune regardless.
	_, _ = w.run(ctx, w.binary, worktreeForceRemoveArgs(repo, path)...)
	if _, err := w.run(ctx, w.binary, worktreePruneArgs(repo)...); err != nil {
		return errors.Errorf("gitworktree: worktree prune: %w", err)
	}
	// os.RemoveAll as a backstop: cleans up filesystem residue left behind if
	// git worktree remove --force still left the directory (e.g. files outside
	// git tracking).
	if err := removeAllWithRetry(ctx, path); err != nil {
		return errors.Errorf("gitworktree: force remove path %q: %w", path, err)
	}
	return nil
}

// StashUncommitted captures all uncommitted work in the session's worktree
// into a git commit object WITHOUT mutating the working tree or the global
// stash stack. The commit is stored at refs/ao/preserved/<session-id>.
//
// It builds the preserve commit through a temporary index file so tracked
// edits AND new non-ignored files are captured while .gitignore-d files are
// silently skipped (honoured because we never pass -f/--force to git-add).
//
// Returns the full ref name (e.g. "refs/ao/preserved/sess-1"). Returns an
// empty string (and no error) if the worktree is clean.
func (w *Workspace) StashUncommitted(ctx context.Context, info ports.WorkspaceInfo) (string, error) {
	if info.Path == "" {
		return "", errors.Errorf("%w: empty path", ErrUnsafePath)
	}
	if info.SessionID == "" {
		return "", errors.New("gitworktree: session id is required for StashUncommitted")
	}
	repo, err := w.repoPathForInfo(info)
	if err != nil {
		return "", err
	}
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", errors.Errorf("gitworktree: stale worktree %q: %w", path, ports.ErrWorkspaceStale)
		}
		return "", errors.Errorf("gitworktree: stat worktree %q: %w", path, err)
	}
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return "", err
	}
	if _, ok := findWorktree(records, path); !ok {
		return "", errors.Errorf("gitworktree: worktree %q is not registered: %w", path, ports.ErrWorkspaceStale)
	}

	// Log the count of ignored paths that will be skipped.
	if skipCount, err := w.countIgnoredPaths(ctx, path); err == nil {
		slog.InfoContext(ctx, "gitworktree: StashUncommitted skipping ignored paths",
			"session", string(info.SessionID),
			"skipped_count", skipCount,
		)
	}

	// Reserve a unique path for the temp index in the system temp dir (not ~/.ao).
	// We must NOT pre-create the file: git requires GIT_INDEX_FILE to either not
	// exist (it creates it) or be a valid git index. os.CreateTemp gives us a
	// unique name; we close and remove it immediately so git gets an absent path.
	tmpIdx, err := os.CreateTemp("", "ao-preserve-idx-*")
	if err != nil {
		return "", errors.Errorf("gitworktree: reserve temp index path: %w", err)
	}
	tmpIdxPath := tmpIdx.Name()
	_ = tmpIdx.Close()
	// Remove now so git sees an absent path (not a 0-byte corrupt index).
	_ = os.Remove(tmpIdxPath)
	// Deferred remove is a best-effort cleanup in case git leaves the file.
	defer func() { _ = os.Remove(tmpIdxPath) }()

	// Start from the real index: tracked files that an ignore rule matches, or
	// that a sparse checkout leaves out, are not added to an empty one.
	if err := w.copyIndex(ctx, path, tmpIdxPath); err != nil {
		if isNotGitRepositoryError(err) {
			return "", errors.Errorf("gitworktree: stale worktree %q: %w", path, ports.ErrWorkspaceStale)
		}
		return "", errors.Errorf("gitworktree: copy index: %w", err)
	}
	list := aoprocess.CommandContext(ctx, w.binary, "-C", path, "ls-files", "-v", "-z")
	list.Env = append(os.Environ(), "GIT_INDEX_FILE="+tmpIdxPath)
	entries, err := list.Output()
	if err != nil {
		return "", errors.Errorf("gitworktree: list index flags: %w", err)
	}
	var assumed, skipped bytes.Buffer
	for entry := range bytes.SplitSeq(entries, []byte{0}) {
		if len(entry) <= 2 {
			continue
		}
		if entry[0] >= 'a' && entry[0] <= 'z' {
			assumed.Write(entry[2:])
			assumed.WriteByte(0)
		}
		if entry[0] == 'S' || entry[0] == 's' {
			if _, err := os.Lstat(filepath.Join(path, string(entry[2:]))); errors.Is(err, os.ErrNotExist) {
				continue
			} else if err != nil {
				return "", errors.Errorf("gitworktree: check skipped path: %w", err)
			}
			skipped.Write(entry[2:])
			skipped.WriteByte(0)
		}
	}
	for flag, paths := range map[string]*bytes.Buffer{"--no-assume-unchanged": &assumed, "--no-skip-worktree": &skipped} {
		if paths.Len() == 0 {
			continue
		}
		clearFlags := aoprocess.CommandContext(ctx, w.binary, "-C", path, "update-index", flag, "-z", "--stdin")
		clearFlags.Env, clearFlags.Stdin = list.Env, paths
		if err := clearFlags.Run(); err != nil {
			return "", errors.Errorf("gitworktree: clear index flags: %w", err)
		}
	}
	// Stage all tracked and non-ignored untracked files into the temp index.
	// GIT_INDEX_FILE overrides the index so the real index is never touched.
	addCmd := aoprocess.CommandContext(ctx, w.binary, addAllTempIndexArgs(path)...)
	addCmd.Env = append(os.Environ(), "GIT_INDEX_FILE="+tmpIdxPath)
	if out, err := addCmd.CombinedOutput(); err != nil {
		return "", commandError{args: append([]string{w.binary}, addAllTempIndexArgs(path)...), output: string(out), err: err}
	}

	// Write the staged tree to get a tree SHA.
	writeTreeCmd := aoprocess.CommandContext(ctx, w.binary, writeTreeArgs(path)...)
	writeTreeCmd.Env = append(os.Environ(), "GIT_INDEX_FILE="+tmpIdxPath)
	treeOut, err := writeTreeCmd.CombinedOutput()
	if err != nil {
		return "", commandError{args: append([]string{w.binary}, writeTreeArgs(path)...), output: string(treeOut), err: err}
	}
	treeSHA := strings.TrimSpace(string(treeOut))

	// Resolve HEAD. An unborn HEAD (no commits yet) means we omit the -p flag
	// from commit-tree so the preserve commit has no parent.
	headOut, headErr := w.run(ctx, w.binary, revParseHeadArgs(path)...)
	headSHA := ""
	if headErr == nil {
		headSHA = strings.TrimSpace(string(headOut))
	}
	// headErr != nil means unborn HEAD: headSHA stays empty, commit-tree gets no -p.

	// If the preserve tree SHA equals HEAD's tree SHA the working tree is
	// effectively clean from git's perspective (only ignored files differ).
	if headSHA != "" {
		headTreeOut, err := w.run(ctx, w.binary, "-C", path, "rev-parse", headSHA+"^{tree}")
		if err == nil {
			headTreeSHA := strings.TrimSpace(string(headTreeOut))
			if headTreeSHA == treeSHA {
				// Nothing to preserve beyond ignored files.
				return "", nil
			}
		}
	}

	// Create a commit object that wraps the preserve tree.
	msg := "ao preserved " + string(info.SessionID)
	commitOut, err := w.run(ctx, w.binary, commitTreeArgs(path, treeSHA, headSHA, msg)...)
	if err != nil {
		return "", errors.Errorf("gitworktree: commit-tree: %w", err)
	}
	commitSHA := strings.TrimSpace(string(commitOut))

	// Point the preserve ref at the commit.
	ref := "refs/ao/preserved/" + string(info.SessionID)
	if _, err := w.run(ctx, w.binary, updateRefArgs(path, ref, commitSHA)...); err != nil {
		return "", errors.Errorf("gitworktree: update-ref %q: %w", ref, err)
	}
	return ref, nil
}

// copyIndex copies the worktree's index to dst. A worktree without one copies nothing.
func (w *Workspace) copyIndex(ctx context.Context, path, dst string) error {
	gitDir, err := w.run(ctx, w.binary, "-C", path, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(gitDir)), "index"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o600)
}

func isNotGitRepositoryError(err error) bool {
	return strings.Contains(err.Error(), "not a git repository")
}

// countIgnoredPaths returns the number of entries listed by
// "git status --ignored --porcelain" that start with "!!" (ignored).
func (w *Workspace) countIgnoredPaths(ctx context.Context, worktree string) (int, error) {
	out, err := w.run(ctx, w.binary, ignoredCountArgs(worktree)...)
	if err != nil {
		return 0, errors.Errorf("gitworktree: count ignored: %w", err)
	}
	count := 0
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "!! ") {
			count++
		}
	}
	return count, nil
}

// ApplyPreserved replays the capture created by StashUncommitted onto the
// (freshly re-added) worktree using a true three-way merge (cherry-pick --no-commit).
// On clean success, the preserve ref is deleted.
// On conflict, the ref is kept, conflict markers are left in the affected files,
// and ErrPreservedConflict (wrapped) is returned so the caller can surface it.
//
// NEVER deletes the preserve ref on a failed or conflicted apply.
func (w *Workspace) ApplyPreserved(ctx context.Context, info ports.WorkspaceInfo, ref string) error {
	if info.Path == "" {
		return errors.Errorf("%w: empty path", ErrUnsafePath)
	}
	if ref == "" {
		return errors.New("gitworktree: ApplyPreserved: ref must not be empty")
	}

	// Resolve the ref to its commit SHA.
	resolveOut, err := w.run(ctx, w.binary, revParseVerifyArgs(info.Path, ref)...)
	if err != nil {
		return errors.Errorf("gitworktree: ApplyPreserved resolve ref %q: %w", ref, err)
	}
	commitSHA := strings.TrimSpace(string(resolveOut))

	// Apply the preserve commit via "git cherry-pick --no-commit <sha>".
	// cherry-pick computes the diff between the preserve commit and its parent
	// (the HEAD at save time) and 3-way-merges it onto the current working tree.
	// On conflict it leaves textual conflict markers in the affected files and
	// exits non-zero WITHOUT committing or moving HEAD. Conflict detection uses
	// the exit code only (not output text) to stay locale-independent.
	applyErr := w.runCherryPickNoCommit(ctx, info.Path, commitSHA)
	if applyErr != nil {
		// Any non-zero exit from the merge step is a conflict: keep the ref,
		// leave conflict markers in place, and surface the sentinel.
		return errors.Errorf("%w: %w", ErrPreservedConflict, applyErr)
	}

	// Clean apply: remove the preserve ref so it is never replayed twice.
	if _, err := w.run(ctx, w.binary, deleteRefArgs(info.Path, ref)...); err != nil {
		// Log but do not fail: the work is already applied. A dangling preserve
		// ref is harmless; the next StashUncommitted will overwrite it.
		slog.WarnContext(ctx, "gitworktree: ApplyPreserved could not delete preserve ref",
			"ref", ref,
			"err", err,
		)
	}
	return nil
}

// AddExclude appends git ignore patterns to the worktree's local info/exclude so
// daemon-generated files never surface as untracked changes. The exclude file is
// resolved via `git rev-parse --git-common-dir`, not `--git-dir`: git reads
// info/exclude from $GIT_COMMON_DIR, and this adapter only ever creates linked
// worktrees, where --git-dir points into .git/worktrees/<name> (per-worktree)
// while --git-common-dir points at the shared main .git. Writing under --git-dir
// would land info/exclude in a directory git never consults, making the exclude a
// no-op. Idempotent: patterns already present are skipped.
func (w *Workspace) AddExclude(ctx context.Context, info ports.WorkspaceInfo, patterns ...string) error {
	if len(patterns) == 0 {
		return nil
	}
	path, err := w.validateManagedPath(info.Path)
	if err != nil {
		return err
	}
	out, err := w.run(ctx, w.binary, "-C", path, "rev-parse", "--git-common-dir")
	if err != nil {
		return errors.Errorf("gitworktree: AddExclude resolve git common dir: %w", err)
	}
	gitDir := strings.TrimSpace(string(out))
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(path, gitDir)
	}
	infoDir := filepath.Join(gitDir, "info")
	if err := os.MkdirAll(infoDir, 0o750); err != nil {
		return errors.Errorf("gitworktree: AddExclude create info dir: %w", err)
	}
	excludePath := filepath.Join(infoDir, "exclude")
	defer hookutil.LockExclude(excludePath)()
	existing, _ := os.ReadFile(excludePath)
	var toAdd []string
	for _, p := range patterns {
		if !strings.Contains(string(existing), p) {
			toAdd = append(toAdd, p)
		}
	}
	if len(toAdd) == 0 {
		return nil
	}
	f, err := os.OpenFile(excludePath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return errors.Errorf("gitworktree: AddExclude open exclude: %w", err)
	}
	defer func() { _ = f.Close() }()
	prefix := ""
	if len(existing) > 0 && !strings.HasSuffix(string(existing), "\n") {
		prefix = "\n"
	}
	if _, err := f.WriteString(prefix + strings.Join(toAdd, "\n") + "\n"); err != nil {
		return errors.Errorf("gitworktree: AddExclude write exclude: %w", err)
	}
	return nil
}

const (
	maxObservedWorkspaceChanges = 500
	maxObservedWorkspaceCommits = 20
)

// ObserveWorkspace returns a bounded, read-only Git snapshot for handoff and
// recovery. It deliberately lives in the workspace adapter so the session
// manager does not grow an out-of-band dependency on the git executable.
func (w *Workspace) ObserveWorkspace(ctx context.Context, info ports.WorkspaceInfo) (ports.WorkspaceObservation, error) {
	path := strings.TrimSpace(info.Path)
	if path == "" {
		return ports.WorkspaceObservation{}, errors.New("gitworktree: observe workspace path is required")
	}
	validated, err := w.validateManagedPath(path)
	if err != nil {
		return ports.WorkspaceObservation{}, err
	}
	path = validated

	head, err := w.run(ctx, w.binary, "-C", path, "rev-parse", "--verify", "HEAD")
	if err != nil {
		return ports.WorkspaceObservation{}, errors.Errorf("gitworktree: observe HEAD: %w", err)
	}
	branch := strings.TrimSpace(info.Branch)
	if out, branchErr := w.run(ctx, w.binary, "-C", path, "branch", "--show-current"); branchErr == nil {
		if current := strings.TrimSpace(string(out)); current != "" {
			branch = current
		}
	}
	statusOut, err := w.run(ctx, w.binary, "-C", path, "status", "--porcelain=v1", "--untracked-files=all")
	if err != nil {
		return ports.WorkspaceObservation{}, errors.Errorf("gitworktree: observe status: %w", err)
	}
	changes, staged, untracked := parseObservedWorkspaceChanges(string(statusOut), maxObservedWorkspaceChanges)

	// Unit and record separators avoid ambiguity from spaces in subjects. Git
	// subjects cannot contain a newline, and the bounded output is local-only.
	logFormat := "%H%x1f%s%x1f%aI%x1e"
	logOut, err := w.run(ctx, w.binary, "-C", path, "log", "--encoding=UTF-8", "-n", fmt.Sprintf("%d", maxObservedWorkspaceCommits), "--pretty=format:"+logFormat)
	if err != nil {
		return ports.WorkspaceObservation{}, errors.Errorf("gitworktree: observe log: %w", err)
	}
	return ports.WorkspaceObservation{
		Path:      path,
		Branch:    branch,
		HeadSHA:   strings.TrimSpace(string(head)),
		Dirty:     len(changes) > 0,
		Staged:    staged,
		Untracked: untracked,
		Changes:   changes,
		Commits:   parseObservedWorkspaceCommits(string(logOut)),
	}, nil
}

func parseObservedWorkspaceChanges(output string, limit int) ([]ports.WorkspaceChange, bool, bool) {
	lines := strings.Split(strings.ReplaceAll(output, "\r\n", "\n"), "\n")
	changes := make([]ports.WorkspaceChange, 0, min(len(lines), limit))
	var staged, untracked bool
	for _, line := range lines {
		if len(line) < 3 {
			continue
		}
		status := line[:2]
		path := strings.TrimSpace(line[3:])
		if path == "" {
			continue
		}
		if status == "??" {
			untracked = true
		} else if status[0] != ' ' && status[0] != '?' {
			staged = true
		}
		if len(changes) < limit {
			changes = append(changes, ports.WorkspaceChange{Path: path, Status: status})
		}
	}
	return changes, staged, untracked
}

func parseObservedWorkspaceCommits(output string) []ports.WorkspaceCommit {
	records := strings.Split(output, "\x1e")
	commits := make([]ports.WorkspaceCommit, 0, len(records))
	for _, record := range records {
		record = strings.TrimSpace(record)
		if record == "" {
			continue
		}
		fields := strings.SplitN(record, "\x1f", 3)
		if len(fields) != 3 {
			continue
		}
		commits = append(commits, ports.WorkspaceCommit{
			SHA:        strings.TrimSpace(fields[0]),
			Subject:    strings.TrimSpace(fields[1]),
			AuthoredAt: strings.TrimSpace(fields[2]),
		})
	}
	return commits
}

// runCherryPickNoCommit runs "git -C <worktree> cherry-pick --no-commit <sha>"
// and captures combined output so any conflict details are available in the
// returned commandError. Exit code detection happens in the caller.
func (w *Workspace) runCherryPickNoCommit(ctx context.Context, worktree, commitSHA string) error {
	args := cherryPickNoCommitArgs(worktree, commitSHA)
	cmd := aoprocess.CommandContext(ctx, w.binary, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return commandError{args: append([]string{w.binary}, args...), output: string(out), err: err}
	}
	return nil
}

// Restore re-attaches to an existing worktree for the session if one is still
// present, recreating the handle without disturbing its contents.
func (w *Workspace) Restore(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	if err := validateConfig(cfg); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	repo, err := w.repoPathForConfig(cfg)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	if err := w.enableWorktreeConfig(ctx, repo); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	path, err := w.restorePath(cfg)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	source := repo
	if root := box.Root(path); root != "" {
		repo = box.Repo(root)
	}
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	// recreateBranch is the branch used if we fall through to recreate the
	// worktree below. It defaults to cfg.Branch (the "no prior registration"
	// case) but is overridden to the stale registration's own branch when one
	// is found, so a session sitting on a child branch is not silently
	// recreated on cfg.Branch (typically the root branch) instead.
	recreateBranch := cfg.Branch
	if rec, ok := findWorktree(records, path); ok {
		missing, err := registeredWorktreeDirMissing(rec)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
		if !missing {
			branch := rec.Branch
			if branch == "" {
				branch = cfg.Branch
			}
			return ports.WorkspaceInfo{Path: path, Branch: branch, BaseRef: cfg.BaseRef, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID, RepoPath: source}, nil
		}
		// The registration outlived its directory (issue #2775: a session's git
		// worktree registration and DB row survived a deletion that removed only
		// the directory). Fall through to recreate the worktree at path below,
		// on the registration's own branch (not cfg.Branch), instead of
		// returning a handle to a directory that does not exist, which
		// previously made the launch exit instantly with no diagnostic.
		// addWorktree re-registers the stale path itself via
		// `worktree add --force`; the registration is left in place until then.
		if rec.Branch != "" {
			recreateBranch = rec.Branch
		}
	} else if cfg.LastBranch != "" && cfg.LastBranch != cfg.Branch {
		exists, err := w.refExists(ctx, repo, "refs/heads/"+cfg.LastBranch)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
		if _, elsewhere := findWorktreeByBranch(records, cfg.LastBranch); exists && !elsewhere {
			recreateBranch = cfg.LastBranch
		}
	}
	if nonEmpty, err := pathExistsNonEmpty(path); err != nil {
		return ports.WorkspaceInfo{}, err
	} else if nonEmpty {
		if cfg.Path == "" {
			return ports.WorkspaceInfo{}, errors.Errorf("gitworktree: refusing to restore %q: path exists and is not a registered worktree", path)
		}
		if _, err := moveStrayPathAside(path); err != nil {
			return ports.WorkspaceInfo{}, err
		}
	}
	next, fresh := w.startAfterMerge(ctx, repo, recreateBranch, cfg)
	if fresh {
		recreateBranch, cfg.BaseRef = next.Branch, next.BaseRef
	}
	if err := w.validateBranch(ctx, repo, recreateBranch); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	refs := worktreeRefs{baseRef: cfg.BaseRef, restoreUnborn: cfg.RestoreUnborn}
	baseRef, err := w.addWorktree(ctx, repo, path, recreateBranch, cfg.BaseBranch, refs, false, fresh)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	return ports.WorkspaceInfo{Path: path, Branch: recreateBranch, BaseRef: baseRef, BaseSHA: next.BaseSHA, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID, RepoPath: source}, nil
}

// startAfterMerge returns a new branch and the up-to-date base to start it from
// when a merged pull request already brought all of branch into that base.
func (w *Workspace) startAfterMerge(ctx context.Context, repo, branch string, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, bool) {
	contains := func(commit, in string) bool {
		_, err := w.run(ctx, w.binary, "-C", repo, "merge-base", "--is-ancestor", commit, in)
		return err == nil
	}
	for head, landed := range cfg.MergedHeads {
		if _, err := w.run(ctx, w.binary, "-C", repo, "cat-file", "-e", head+"^{commit}"); err != nil {
			fetchCtx, cancel := context.WithTimeout(ctx, defaultBranchResolutionBudget)
			_, _ = w.run(fetchCtx, w.binary, "-C", repo, "fetch", "--quiet", "origin", head)
			cancel()
		}
		if !contains("refs/heads/"+branch, head) {
			continue
		}
		// Resolved for the new name: an old branch on the remote stands in for a missing base.
		unused, err := w.unusedBranch(ctx, repo, cfg.Branch)
		if err != nil {
			continue
		}
		refs, err := w.resolveWorktreeRefsWithBudget(ctx, repo, unused, cfg.BaseBranch)
		if err != nil || !contains(landed, refs.baseRef) {
			continue
		}
		if sha, err := w.revParse(ctx, repo, refs.baseRef); err == nil {
			return ports.WorkspaceInfo{Branch: unused, BaseRef: refs.baseRef, BaseSHA: sha}, true
		}
	}
	return ports.WorkspaceInfo{}, false
}

func (w *Workspace) existingWorktree(ctx context.Context, repo, path string, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, bool, error) {
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return ports.WorkspaceInfo{}, false, err
	}
	if rec, ok := findWorktree(records, path); ok {
		missing, err := registeredWorktreeDirMissing(rec)
		if err != nil {
			return ports.WorkspaceInfo{}, false, err
		}
		if missing {
			// Report "no existing worktree" so Create falls through to
			// addWorktree, which re-registers this stale path in one step via
			// `worktree add --force`.
			//
			// Unlike Restore, Create deliberately recreates on cfg.Branch and
			// not on rec.Branch. Restore is re-attaching to a live session
			// whose branch may have moved on past what AO recorded, so the
			// registration is the better source of truth there; Create is
			// materializing a NEW session, where a registration at this path is
			// a leftover from a prior session of the same name and its branch
			// says nothing about what the caller asked for.
			return ports.WorkspaceInfo{}, false, nil
		}
		branch := rec.Branch
		if branch == "" {
			branch = cfg.Branch
		}
		return ports.WorkspaceInfo{Path: path, Branch: branch, SessionID: cfg.SessionID, ProjectID: cfg.ProjectID}, true, nil
	}
	return ports.WorkspaceInfo{}, false, nil
}

// registeredWorktreeDirMissing reports whether a git-registered worktree's
// directory no longer exists on disk. A worktree registration (and the
// session's DB row) can outlive its directory when something removes the path
// out of band of AO's own teardown (issue #2775: session agent-orchestrator-78
// kept its branches and worktree registration but its directory was gone, so
// handing that path straight to the runtime made the launch exit instantly with
// no diagnostic). When it reports true, the caller materializes a fresh worktree at the same path with
// `git worktree add --force` (see worktreeAddForce), which re-registers the
// path itself: nothing here removes or prunes a registration first.
//
// This is deliberately a pure observation. Recovering by first clearing the
// stale registration would mean either the repo-wide `git worktree prune`,
// which also drops the registration of every OTHER worktree of the repo whose
// directory git currently cannot see (verified against real git: two worktrees
// with their directories both deleted, one prune removes BOTH registrations,
// silently reintroducing the "recreated on the wrong branch" failure
// recreateBranch exists to prevent for a sibling session that never asked to be
// touched), or the target-specific `git worktree remove --force`, which is
// check-then-delete against this stat: if anything materializes the worktree
// between the two, the force-remove deletes a live worktree and any uncommitted
// agent work in it. `worktree add --force` has neither problem: it touches only
// this path's registration, and git refuses it outright when the directory
// exists and is non-empty, so a lost race fails loudly instead of destroying
// work.
//
// If rec is locked (`git worktree lock`), this returns ErrWorktreeLocked
// instead of reporting a recoverable registration. Verified against real git: a
// single `worktree add --force` refuses a missing-but-locked registration (it
// demands `-f -f`), and `git worktree prune` leaves such a registration in
// place too, so attempting recovery here would just relay an opaque git error
// downstream. Locking is an explicit operator signal not to touch a worktree,
// so recovering it automatically would be wrong even if git allowed it.
func registeredWorktreeDirMissing(rec worktreeRecord) (bool, error) {
	info, err := os.Stat(rec.Path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return false, errors.Errorf("gitworktree: stat registered worktree %q: %w", rec.Path, err)
		}
		if rec.Locked {
			return false, errors.Errorf(
				"%w: %q (branch %q) is registered but its directory is missing; unlock it (`git worktree unlock %s`) and retry, or remove the registration manually",
				ErrWorktreeLocked, rec.Path, rec.Branch, rec.Path,
			)
		}
		return true, nil
	}
	if !info.IsDir() {
		return false, errors.Errorf("gitworktree: registered worktree %q is not a directory", rec.Path)
	}
	return false, nil
}

func (w *Workspace) addWorktree(ctx context.Context, repo, path, branch, baseBranch string, refs worktreeRefs, resolveExistingBase, requireNewBranch bool) (string, error) {
	baseRef, seedRef := refs.baseRef, refs.seedRef
	unlock, err := repoTeardownLock(repo)
	if err != nil {
		return "", err
	}
	defer unlock()
	// Refuse early if the branch is already checked out in another worktree:
	// `git worktree add` will fail, but its stderr leaks through as an opaque
	// 500. A typed sentinel lets the HTTP layer surface a 409.
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return "", err
	}
	if conflict, ok := findWorktreeByBranch(records, branch); ok && filepath.Clean(conflict.Path) != filepath.Clean(path) {
		return "", errors.Errorf("%w: %q is checked out at %q", ErrBranchCheckedOutElsewhere, branch, conflict.Path)
	}
	// A registration at path whose directory is gone makes a plain add fail
	// ("is a missing but already registered worktree; use 'add -f' to
	// override"), so re-register it in the same add instead of clearing it
	// first. records is the freshly listed state, so this decision and the add
	// it feeds are as close together as git allows.
	force, err := staleRegistrationForPath(records, path)
	if err != nil {
		return "", err
	}
	// The opposite leftover: a folder at path that git no longer registers.
	// `git worktree add` refuses any non-empty path ("'<path>' already
	// exists"), which for a fixed path such as a project's orchestrator
	// worktree blocks every later add there (issue #7358).
	if err := w.clearOrphanedWorktreePath(ctx, repo, path, records); err != nil {
		return "", err
	}

	localBranch, err := w.refExists(ctx, repo, "refs/heads/"+branch)
	if err != nil {
		return "", err
	}
	if localBranch {
		if requireNewBranch {
			return "", errors.Errorf("%w: %q", ports.ErrWorkspaceBranchAlreadyExists, branch)
		}
		// Create needs a freshly resolved base for accurate initial diffs even
		// when the requested branch already exists. Restore already has durable
		// base metadata and only needs to reattach that branch; making it resolve
		// again can fail after remote metadata becomes unavailable.
		if resolveExistingBase {
			refs, err := w.resolveWorktreeRefsLocalWithBudget(ctx, repo, branch, baseBranch)
			if err != nil {
				if errors.Is(err, errNoBaseRef) {
					return "", errors.Errorf("%w: %q has no local head, no remote, and no tag — run `git fetch` then retry", ErrBranchNotFetched, branch)
				}
				return "", err
			}
			baseRef = refs.baseRef
		}
		if _, err := w.run(ctx, w.binary, worktreeAddBranchArgs(repo, path, branch, force)...); err != nil {
			return "", errors.Errorf("gitworktree: worktree add existing branch %q: %w", branch, err)
		}
		return baseRef, nil
	}
	if refs.restoreUnborn {
		resolver := gitdefault.New(w.binary, gitdefault.Runner(w.run))
		if _, requested, exists, err := resolver.FindCachedRemoteBranch(ctx, repo, branch); err != nil {
			return "", err
		} else if exists {
			return "", w.addNewBranchWorktree(ctx, repo, branch, path, requested, force)
		}
	}
	if refs.restoreUnborn || refs.unbornBranch != "" {
		if !refs.restoreUnborn && gitdefault.New(w.binary, gitdefault.Runner(w.run)).UnbornCloneBranch(ctx, repo) != refs.unbornBranch {
			return "", errors.New("gitworktree: empty repository changed before worktree creation")
		}
		args := []string{"-C", repo, "worktree", "add", "--orphan", "-b", branch}
		if force {
			args = append(args, worktreeAddForce)
		}
		_, err := w.run(ctx, w.binary, append(args, path)...)
		return "", err
	}
	if baseRef != "" && seedRef == "" {
		// A restore's recorded base is gone once its remote or branch is, so resolve a fresh one.
		exists, err := w.refExists(ctx, repo, baseRef)
		if err != nil {
			return "", err
		}
		if !exists {
			baseRef = ""
		}
	}
	if baseRef == "" {
		refs, resolveErr := w.resolveWorktreeRefsWithBudget(ctx, repo, branch, baseBranch)
		err = resolveErr
		if err != nil {
			if errors.Is(err, errNoBaseRef) {
				return "", errors.Errorf("%w: %q has no local head, no remote, and no tag — run `git fetch` then retry", ErrBranchNotFetched, branch)
			}
			return "", err
		}
		baseRef = refs.baseRef
		if err := w.addNewBranchWorktree(ctx, repo, branch, path, refs.seedRef, force); err != nil {
			return "", errors.Errorf("gitworktree: worktree add branch %q from %q: %w", branch, refs.seedRef, err)
		}
		return baseRef, nil
	}
	if seedRef == "" {
		seedRef = baseRef
		requestedRef := "origin/" + branch
		if exists, err := w.refExists(ctx, repo, requestedRef); err != nil {
			return "", err
		} else if exists {
			seedRef = requestedRef
		}
	}

	// Restore reaches this path when its local branch is gone but its durable
	// comparison ref remains. Fresh creation returns above after resolving its
	// seed and comparison refs independently.
	if err := w.addNewBranchWorktree(ctx, repo, branch, path, seedRef, force); err != nil {
		return "", errors.Errorf("gitworktree: worktree add branch %q from %q: %w", branch, seedRef, err)
	}
	return baseRef, nil
}

// staleRegistrationForPath reports whether records carries a registration for
// path whose directory is gone, i.e. whether an add at path needs git's
// `--force` override to re-register it. No registration at all is not stale.
func staleRegistrationForPath(records []worktreeRecord, path string) (bool, error) {
	rec, ok := findWorktree(records, path)
	if !ok {
		return false, nil
	}
	return registeredWorktreeDirMissing(rec)
}

// clearOrphanedWorktreePath makes an unregistered, non-empty path usable for
// `git worktree add` when it is provably an orphaned worktree of repo: its
// `.git` file points into repo's `<common-dir>/worktrees/` at an admin entry
// that no longer exists, so git has forgotten it (pruned, or its admin dir was
// removed) while the folder stayed behind. Such a folder is moved aside to a
// sibling `<name>.orphaned-<UTC timestamp>` and never deleted: it can still
// hold uncommitted work, and its files stay readable there.
//
// Anything else at path fails with ErrPathOccupied and is left untouched: a
// regular file or symlink, a plain folder, a full clone, or a worktree of a
// different repository. A registered path (live or stale) is not this
// function's business (existingWorktree and staleRegistrationForPath handle
// it), and an empty directory is left alone because git adds into one.
//
// It is generic over every add path (Create, Restore, workspace projects);
// in practice it matters for paths that are reused across sessions, such as
// the per-project orchestrator worktree.
func (w *Workspace) clearOrphanedWorktreePath(ctx context.Context, repo, path string, records []worktreeRecord) error {
	if _, ok := findWorktree(records, path); ok {
		return nil
	}
	fi, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return errors.Errorf("gitworktree: inspect worktree path %q: %w", path, err)
	}
	if !fi.IsDir() {
		return errors.Errorf("%w: %q exists and is not a directory; move or delete it and retry", ErrPathOccupied, path)
	}
	nonEmpty, err := pathExistsNonEmpty(path)
	if err != nil || !nonEmpty {
		return err
	}
	orphaned, err := w.isOrphanedWorktreeOf(ctx, repo, path)
	if err != nil {
		return err
	}
	if !orphaned {
		return errors.Errorf("%w: %q already exists and is not a git worktree of %q; move or delete it and retry", ErrPathOccupied, path, repo)
	}
	aside, err := movePathAside(path, ".orphaned-"+time.Now().UTC().Format("20060102T150405Z"))
	if err != nil {
		return err
	}
	w.logf("gitworktree: moved orphaned worktree folder %q aside to %q (git no longer tracked it); its files are kept there", path, aside)
	return nil
}

// isOrphanedWorktreeOf reports whether path is a linked worktree of repo
// whose registration git has dropped: path/.git is a `gitdir: <dir>` file,
// <dir> sits directly under repo's `<common-dir>/worktrees`, and <dir> is gone.
// A relative gitdir (written with worktree.useRelativePaths) is resolved
// against path, as git does.
func (w *Workspace) isOrphanedWorktreeOf(ctx context.Context, repo, path string) (bool, error) {
	gitFile := filepath.Join(path, ".git")
	fi, err := os.Lstat(gitFile)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("gitworktree: inspect %q: %w", gitFile, err)
	}
	if !fi.Mode().IsRegular() {
		// A directory (a full clone) or a symlink: not a linked worktree.
		return false, nil
	}
	data, err := os.ReadFile(gitFile)
	if err != nil {
		return false, errors.Errorf("gitworktree: read %q: %w", gitFile, err)
	}
	line, _, _ := strings.Cut(string(data), "\n")
	gitdir, ok := strings.CutPrefix(strings.TrimSpace(line), "gitdir:")
	gitdir = strings.TrimSpace(gitdir)
	if !ok || gitdir == "" {
		return false, nil
	}
	if !filepath.IsAbs(gitdir) {
		gitdir = filepath.Join(path, gitdir)
	}
	if _, err := os.Lstat(gitdir); err == nil {
		// The admin entry still exists, so git did not forget this worktree;
		// whatever made it unlisted here is not ours to repair.
		return false, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, errors.Errorf("gitworktree: inspect worktree admin dir %q: %w", gitdir, err)
	}
	out, err := w.run(ctx, w.binary, "-C", repo, "rev-parse", "--git-common-dir")
	if err != nil {
		return false, errors.Errorf("gitworktree: resolve git common dir: %w", err)
	}
	commonDir := strings.TrimSpace(string(out))
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(repo, commonDir)
	}
	adminRoot, err := physicalAbs(filepath.Join(commonDir, "worktrees"))
	if err != nil {
		return false, errors.Errorf("gitworktree: resolve worktree admin root: %w", err)
	}
	adminDir, err := physicalAbs(gitdir)
	if err != nil {
		return false, errors.Errorf("gitworktree: resolve worktree admin dir %q: %w", gitdir, err)
	}
	return filepath.Dir(adminDir) == adminRoot, nil
}

// addNewBranchWorktree runs `git worktree add [--force] -b <branch> <path>
// <baseRef>` and recovers when git rejects path as a stale registration that
// the caller's own pre-check did not see (the directory vanished between that
// check and this add).
//
// The retry deliberately does NOT repeat the `-b` form. git creates
// refs/heads/<branch> BEFORE it validates the target path, so a `-b` attempt
// that fails on the stale registration still leaves the branch behind:
// verified against git 2.54, the failed add prints "Preparing worktree (new
// branch '<branch>')", exits 128, and `show-ref` then finds the branch. A
// `--force -b` retry therefore never recovers, it fails with "a branch named
// '<branch>' already exists" (exit 255), which is the bug this addresses.
// Retrying on the existing-branch form `worktree add --force <path> <branch>`
// checks out the branch the first attempt just created, at baseRef, which is
// exactly what the `-b` form would have produced.
//
// Both callers reach the `-b` form only after confirming refs/heads/<branch>
// did not exist (addWorktree via refExists, createWorkspaceProjectRepo via
// workspaceProjectBranchFree), so a branch present after the failed attempt is
// the one that attempt created, never a pre-existing branch this would hijack.
// The ref is re-read rather than assumed, so a future caller that skips that
// precondition still gets the correct form.
//
// A recovery that fails outright leaves the created branch ref behind. That is
// deliberate: the failure that matters here is "path exists and is non-empty",
// which means something else materialized the worktree at path first, possibly
// checked out on this very branch, and deleting the ref would then damage the
// worktree that won. The leftover ref is harmless and self-correcting: the next
// addWorktree for it takes the existing-branch path, and workspaceProjectBranch
// simply picks the next free candidate.
func (w *Workspace) addNewBranchWorktree(ctx context.Context, repo, branch, path, baseRef string, force bool) error {
	_, err := w.run(ctx, w.binary, worktreeAddNewBranchArgs(repo, branch, path, baseRef, force)...)
	if err == nil {
		return nil
	}
	// --force was already in play, so the stale registration is not what failed.
	if force || !isMissingRegisteredWorktreeError(err) {
		return err
	}
	// Report the recovery failure alongside the original: on its own, the
	// original ("is a missing but already registered worktree") names the
	// condition recovery was FOR, not the reason recovery failed, and the two
	// are routinely different. The interesting ones are "'<path>' already
	// exists" (another restore materialized the worktree first, so this one
	// lost the race and must not be read as a stale registration) and "missing
	// but locked" (a registration that acquired a lock after the caller's
	// pre-check). Joining keeps errors.Is working for both.
	created, refErr := w.refExists(ctx, repo, "refs/heads/"+branch)
	if refErr != nil {
		return errors.Join(err, refErr)
	}
	retryArgs := worktreeAddNewBranchArgs(repo, branch, path, baseRef, true)
	if created {
		retryArgs = worktreeAddBranchArgs(repo, path, branch, true)
	}
	if _, retryErr := w.run(ctx, w.binary, retryArgs...); retryErr != nil {
		return errors.Join(err, retryErr)
	}
	return nil
}

type workspaceProjectRepo struct {
	name         string
	relativePath string
	repoPath     string
	outputPath   string
	baseBranch   string
	seedRef      string
	baseRef      string
	unbornBranch string
}

func (w *Workspace) workspaceProjectBranch(ctx context.Context, repos []workspaceProjectRepo, requested string, fresh, requireNewBranch bool) (string, error) {
	branch := strings.TrimSpace(requested)
	if branch == "" {
		return "", errors.New("gitworktree: branch is required")
	}
	for i := 0; i < 100; i++ {
		candidate := branch
		if i > 0 {
			candidate = fmt.Sprintf("%s-%d", branch, i+1)
		}
		free, err := w.workspaceProjectBranchFree(ctx, repos, candidate, fresh)
		if err != nil {
			return "", err
		}
		if free {
			return candidate, nil
		}
		if requireNewBranch {
			return "", errors.Errorf("%w: %q", ports.ErrWorkspaceBranchAlreadyExists, requested)
		}
	}
	return "", errors.Errorf("gitworktree: could not find free workspace branch for %q", branch)
}

func (w *Workspace) workspaceProjectBranchFree(ctx context.Context, repos []workspaceProjectRepo, branch string, fresh bool) (bool, error) {
	for _, repo := range repos {
		if err := w.validateBranch(ctx, repo.repoPath, branch); err != nil {
			return false, err
		}
		exists, err := w.branchNameTaken(ctx, repo.repoPath, branch, fresh)
		if err != nil {
			return false, err
		}
		if exists {
			return false, nil
		}
		records, err := w.listRecords(ctx, repo.repoPath)
		if err != nil {
			return false, err
		}
		if conflict, ok := findWorktreeByBranch(records, branch); ok && filepath.Clean(conflict.Path) != filepath.Clean(repo.outputPath) {
			return false, nil
		}
	}
	return true, nil
}

func (w *Workspace) unusedBranch(ctx context.Context, repo, requested string) (string, error) {
	branch := requested
	for suffix := 2; ; suffix++ {
		taken, err := w.branchNameTaken(ctx, repo, branch, true)
		if err != nil || !taken {
			return branch, err
		}
		if suffix > 100 {
			return "", errors.Errorf("gitworktree: no unused branch for %q", requested)
		}
		branch = fmt.Sprintf("%s-%d", requested, suffix)
	}
}

func (w *Workspace) branchNameTaken(ctx context.Context, repo, branch string, includeRemotes bool) (bool, error) {
	exists, err := w.refExists(ctx, repo, "refs/heads/"+branch)
	if err != nil || exists || !includeRemotes {
		return exists, err
	}
	out, err := w.run(ctx, w.binary, "-C", repo, "for-each-ref", "--format=%(refname)", "refs/remotes")
	if err != nil {
		return false, errors.Errorf("gitworktree: list remote branches: %w", err)
	}
	for _, ref := range strings.Fields(string(out)) {
		if strings.HasSuffix(ref, "/"+branch) {
			return true, nil
		}
	}
	return false, nil
}

func (w *Workspace) createWorkspaceProjectRepo(ctx context.Context, repo workspaceProjectRepo, branch string, requireNewBranch bool) (string, error) {
	if repo.unbornBranch != "" {
		return w.addWorktree(ctx, repo.repoPath, repo.outputPath, branch, "", worktreeRefs{unbornBranch: repo.unbornBranch}, false, requireNewBranch)
	}
	baseRef := strings.TrimSpace(repo.baseRef)
	if baseRef == "" {
		return "", errors.New("gitworktree: workspace repository base was not resolved before creation")
	}
	seedRef := firstNonEmpty(strings.TrimSpace(repo.seedRef), baseRef)
	baseSHA, err := w.revParse(ctx, repo.repoPath, baseRef)
	if err != nil {
		return "", err
	}
	// addWorktree handles both the ordinary new-branch path and a preparation
	// recovered after a daemon crash left this branch or registration behind.
	if _, err := w.addWorktree(ctx, repo.repoPath, repo.outputPath, branch, repo.baseBranch, worktreeRefs{baseRef: baseRef, seedRef: seedRef}, false, requireNewBranch); err != nil {
		return "", errors.Errorf("gitworktree: workspace repo %q worktree add branch %q from %q: %w", repo.name, branch, seedRef, err)
	}
	return baseSHA, nil
}

func (w *Workspace) forceDestroyPath(ctx context.Context, repo, path string) error {
	unlock, err := repoTeardownLock(repo)
	if err != nil {
		return errors.Errorf("gitworktree: repo path: %w", err)
	}
	defer unlock()
	if err := w.requireReachableRepo(repo); err != nil {
		return err
	}
	// Force teardown has no refusal to honour, so the move is unconditional:
	// rename the directory out of the way, drop the registration, unlink in the
	// background.
	if discarded, ok := w.discard(path); ok {
		if err := w.pruneWorktrees(ctx, repo); err != nil {
			w.undiscard(discarded, path)
			return err
		}
		w.removeInBackground(discarded)
		return nil
	}
	_, _ = w.run(ctx, w.binary, worktreeForceRemoveArgs(repo, path)...)
	if err := w.pruneWorktrees(ctx, repo); err != nil {
		return err
	}
	if err := removeAllWithRetry(ctx, path); err != nil {
		return errors.Errorf("gitworktree: force remove path %q: %w", path, err)
	}
	return nil
}

func (w *Workspace) pruneWorktrees(ctx context.Context, repo string) error {
	if _, err := w.run(ctx, w.binary, worktreePruneArgs(repo)...); err != nil {
		return errors.Errorf("gitworktree: worktree prune: %w", err)
	}
	return nil
}

func isMissingRegisteredWorktreeError(err error) bool {
	return strings.Contains(err.Error(), "is a missing but already registered worktree")
}

// gitAddLockReason is the lock git itself writes while `git worktree add`
// checks the tree out, and removes once it finishes.
const gitAddLockReason = "initializing"

// liftStaleAddLock unlocks a registration still carrying git's own add-time
// lock. Destroy only runs on a workspace AO has retired, so no add is still in
// flight there: the lock outlived a `git worktree add` that died midway, and it
// would otherwise block every later removal. Only the lock is lifted; removal
// stays the ordinary non-forced one, so uncommitted work is still refused. A
// lock with any other reason is someone's deliberate "keep" and is left alone.
// Reports whether the lock was lifted; when it was not, removal reports the
// lock as before.
func (w *Workspace) liftStaleAddLock(ctx context.Context, repo, path string) bool {
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return false
	}
	rec, ok := findWorktree(records, path)
	if !ok || !rec.Locked || rec.LockReason != gitAddLockReason {
		return false
	}
	_, err = w.run(ctx, w.binary, "-C", repo, "worktree", "unlock", path)
	return err == nil
}

func isLockedWorktreeRemoveError(err error) bool {
	return strings.Contains(err.Error(), "cannot remove a locked working tree")
}

func (w *Workspace) revParse(ctx context.Context, repo, ref string) (string, error) {
	out, err := w.run(ctx, w.binary, "-C", repo, "rev-parse", "--verify", ref)
	if err != nil {
		return "", errors.Errorf("gitworktree: rev-parse %q: %w", ref, err)
	}
	return strings.TrimSpace(string(out)), nil
}

func (w *Workspace) validateBranch(ctx context.Context, repo, branch string) error {
	_, err := w.run(ctx, w.binary, checkRefFormatBranchArgs(repo, branch)...)
	if err == nil {
		return nil
	}
	// A probe git never finished (killed by a signal, or cut off by the
	// caller's context) says nothing about the name (#5043).
	var exitErr *exec.ExitError
	if ctx.Err() != nil || (errors.As(err, &exitErr) && exitErr.ExitCode() == -1) {
		return errors.Errorf("gitworktree: branch name check for %q did not finish: %w", branch, errors.Join(err, ctx.Err()))
	}
	return errors.Errorf("%w: %q (%w)", ErrBranchInvalid, branch, err)
}

// errNoBaseRef is an internal sentinel: every candidate base ref is missing.
// addWorktree translates it into ErrBranchNotFetched.
var errNoBaseRef = errors.New("gitworktree: no base ref found")

// worktreeRefs keeps the ref used to seed a session branch separate from the
// repository-default ref used for diffs. A fetched session branch may be ahead
// of the default; returning it as the diff base would hide all of those commits.
type worktreeRefs struct {
	restoreUnborn bool
	unbornBranch  string
	seedRef       string
	baseRef       string
}

func (w *Workspace) resolveWorktreeRefs(ctx, remoteCtx context.Context, repo, branch, baseBranch string, fetchBase bool) (worktreeRefs, error) {
	if strings.TrimSpace(baseBranch) != "" {
		if fetchBase {
			w.fetchConfiguredBaseBestEffort(remoteCtx, repo, baseBranch)
		}
		return w.resolveWorktreeRefsFromDefault(ctx, repo, branch, baseBranch)
	}
	resolver := gitdefault.New(w.binary, gitdefault.Runner(w.run))
	remote, requestedRef, requestedExists, requestedErr := resolver.FindCachedRemoteBranch(ctx, repo, branch)
	if requestedErr != nil && !errors.Is(requestedErr, gitdefault.ErrUnresolved) {
		return worktreeRefs{}, errors.Errorf("gitworktree: inspect requested branch for %q: %w", repo, requestedErr)
	}
	resolution, fetched, err := w.resolveAutomaticDefault(ctx, remoteCtx, repo, false)
	if err != nil {
		if errors.Is(err, gitdefault.ErrUnresolved) {
			// A fetched requested branch remains a valid seed when the remote
			// exposes no default metadata. There is no authoritative comparison
			// ref in this case, so preserve the legacy fallback to that branch.
			if requestedExists {
				return worktreeRefs{seedRef: requestedRef, baseRef: requestedRef}, nil
			}
			return worktreeRefs{}, errors.Errorf(
				"%w: %s; %s and retry",
				ErrDefaultBranchUnresolved, strings.TrimPrefix(err.Error(), gitdefault.ErrUnresolved.Error()+": "),
				w.defaultBranchRemedy(ctx, repo),
			)
		}
		return worktreeRefs{}, errors.Errorf("gitworktree: resolve repository default for %q: %w", repo, err)
	}
	if fetchBase && !fetched && resolution.Remote != "" && resolution.Branch != "" {
		w.fetchBranchBestEffort(remoteCtx, repo, resolution.Remote, resolution.Branch)
	}
	slog.Debug("gitworktree: resolved automatic default branch",
		"repo", repo,
		"remote", resolution.Remote,
		"branch", resolution.Branch,
		"source", resolution.Source,
	)

	if exists, err := w.refExists(ctx, repo, resolution.Ref); err != nil {
		return worktreeRefs{}, err
	} else if exists {
		seedRef := resolution.Ref
		if requestedExists {
			slog.Debug("gitworktree: resolved requested remote branch",
				"repo", repo,
				"remote", remote,
				"branch", branch,
			)
			seedRef = requestedRef
		}
		return worktreeRefs{seedRef: seedRef, baseRef: resolution.Ref}, nil
	}
	return worktreeRefs{}, errors.Errorf("%w: resolved default branch %q from %q, but ref %q is unavailable", errNoBaseRef, resolution.Branch, resolution.Source, resolution.Ref)
}

// resolveAutomaticDefault resolves a repository's automatic default branch.
// Within automaticDefaultRecheck of the last live lookup it answers from the
// remote HEAD Git cached, with no network. Past it, background (the refresh a
// spawn runs first) still answers from the cache at once and repeats the
// lookup in the background for later starts; otherwise (worktree creation
// with no refresh before it) the caller waits for the lookup as before. A
// repository with no usable cached HEAD always waits; that lookup also
// fetches the branch, and fetched reports it.
//
// A spawn resolves the same repository twice, once to refresh the base and
// again while creating the worktree; without this every start asked the remote
// and fetched more than once before the agent could begin.
func (w *Workspace) resolveAutomaticDefault(ctx, remoteCtx context.Context, repo string, background bool) (resolution gitdefault.Resolution, fetched bool, err error) {
	resolver := gitdefault.New(w.binary, gitdefault.Runner(w.run))
	current := w.liveDefaultCurrent(repo)
	if current || background {
		if cached, inspectErr := resolver.Inspect(ctx, repo); inspectErr == nil {
			if !current {
				w.refreshRemoteHeadInBackground(repo)
			}
			return cached, false, nil
		}
	}
	resolution, err = resolver.Resolve(ctx, remoteCtx, repo)
	// Record the attempt even when the remote was unreachable, so an offline
	// machine does not start another lookup for every start in the window.
	w.recordLiveDefault(repo)
	if err != nil {
		return gitdefault.Resolution{}, false, err
	}
	return resolution, resolution.Source == gitdefault.SourceLiveRemoteHead, nil
}

// refreshRemoteHeadInBackground asks the remote for its HEAD off the caller's
// path. The first caller to claim the recheck window launches it; concurrent
// starts that also found the window expired launch nothing.
func (w *Workspace) refreshRemoteHeadInBackground(repo string) {
	if !w.claimLiveDefault(repo) {
		return
	}
	w.headRefreshes.Add(1)
	go func() {
		defer w.headRefreshes.Done()
		ctx, cancel := context.WithTimeout(context.Background(), defaultBranchResolutionBudget)
		defer cancel()
		resolver := gitdefault.New(w.binary, gitdefault.Runner(w.run))
		if err := resolver.RefreshRemoteHead(ctx, ctx, repo); err != nil {
			w.logf("gitworktree: background remote HEAD lookup for %q failed; keeping the cached default: %v", repo, err)
		}
	}()
}

// waitForHeadRefreshes blocks until every background remote HEAD lookup has
// finished. Test-only: production callers deliberately do not wait.
func (w *Workspace) waitForHeadRefreshes() {
	w.headRefreshes.Wait()
}

func (w *Workspace) clock() time.Time {
	if w.now != nil {
		return w.now()
	}
	return time.Now()
}

func (w *Workspace) liveDefaultCurrent(repo string) bool {
	w.liveDefaultMu.Lock()
	defer w.liveDefaultMu.Unlock()
	at, ok := w.liveDefaultAt[filepath.Clean(repo)]
	return ok && w.clock().Sub(at) < automaticDefaultRecheck
}

// claimLiveDefault records a live lookup attempt for repo unless one inside
// automaticDefaultRecheck is already recorded, reporting whether it did. The
// check and the record share one lock, so only one caller wins a window.
func (w *Workspace) claimLiveDefault(repo string) bool {
	w.liveDefaultMu.Lock()
	defer w.liveDefaultMu.Unlock()
	key := filepath.Clean(repo)
	now := w.clock()
	if at, ok := w.liveDefaultAt[key]; ok && now.Sub(at) < automaticDefaultRecheck {
		return false
	}
	if w.liveDefaultAt == nil {
		w.liveDefaultAt = make(map[string]time.Time)
	}
	w.liveDefaultAt[key] = now
	return true
}

func (w *Workspace) recordLiveDefault(repo string) {
	w.liveDefaultMu.Lock()
	defer w.liveDefaultMu.Unlock()
	if w.liveDefaultAt == nil {
		w.liveDefaultAt = make(map[string]time.Time)
	}
	w.liveDefaultAt[filepath.Clean(repo)] = w.clock()
}

// defaultBranchRemedy names a fix that applies to repo. A repository with no
// remote has no remote HEAD to configure, and a workspace child has no default
// branch setting of its own.
func (w *Workspace) defaultBranchRemedy(ctx context.Context, repo string) string {
	if out, err := w.run(ctx, w.binary, "-C", repo, "remote"); err == nil && strings.TrimSpace(string(out)) == "" {
		return "add a remote, or for a single-repository project set the project's default branch,"
	}
	return fmt.Sprintf("set the project's default branch in Project Settings, or configure this repository's primary remote and cached HEAD (for example, `git -C %q remote set-head <remote> <branch>`)", repo)
}

func (w *Workspace) resolveWorktreeRefsWithBudget(ctx context.Context, repo, branch, baseBranch string) (worktreeRefs, error) {
	remoteCtx, cancelRemote := context.WithTimeout(ctx, defaultBranchResolutionBudget)
	defer cancelRemote()
	return w.resolveWorktreeRefs(ctx, remoteCtx, repo, branch, baseBranch, true)
}

func (w *Workspace) resolveWorktreeRefsLocalWithBudget(ctx context.Context, repo, branch, baseBranch string) (worktreeRefs, error) {
	remoteCtx, cancelRemote := context.WithTimeout(ctx, defaultBranchResolutionBudget)
	defer cancelRemote()
	return w.resolveWorktreeRefs(ctx, remoteCtx, repo, branch, baseBranch, false)
}

func (w *Workspace) resolveConfiguredRemoteBranch(ctx context.Context, repo, configuredBranch string) (remote, branch string, qualifiedRemote bool, err error) {
	branch = strings.TrimSpace(configuredBranch)
	remote = "origin"
	if candidateRemote, candidateBranch, ok := strings.Cut(branch, "/"); ok && candidateRemote != "" && candidateBranch != "" {
		exists, err := w.remoteExists(ctx, repo, candidateRemote)
		if err != nil {
			return "", "", false, err
		}
		if exists {
			return candidateRemote, candidateBranch, true, nil
		}
	}
	return remote, branch, false, nil
}

func (w *Workspace) fetchConfiguredBaseBestEffort(ctx context.Context, repo, defaultBranch string) {
	branch := strings.TrimSpace(defaultBranch)
	if branch == "" || strings.HasPrefix(branch, "refs/") {
		return
	}
	remote, branch, qualifiedRemote, err := w.resolveConfiguredRemoteBranch(ctx, repo, branch)
	if err != nil {
		return
	}
	if err := w.validateBranch(ctx, repo, branch); err != nil {
		return
	}
	if !qualifiedRemote {
		exists, err := w.remoteExists(ctx, repo, remote)
		if err != nil || !exists {
			return
		}
	}
	w.fetchBranchBestEffort(ctx, repo, remote, branch)
}

func (w *Workspace) fetchBranchBestEffort(ctx context.Context, repo, remote, branch string) {
	if _, err := w.run(ctx, w.binary, fetchBranchArgs(repo, remote, branch)...); err != nil {
		if w.logger != nil {
			w.logger.Warn("gitworktree: best-effort base branch fetch failed; continuing with local refs",
				"repo", repo,
				"remote", remote,
				"branch", branch,
				"error", err,
			)
		}
	}
}

func (w *Workspace) resolveWorktreeRefsFromDefault(ctx context.Context, repo, branch, defaultBranch string) (worktreeRefs, error) {
	requestedRef := "origin/" + branch
	requestedExists, err := w.refExists(ctx, repo, requestedRef)
	if err != nil {
		return worktreeRefs{}, err
	}
	var baseCandidates []string
	if trimmed := strings.TrimSpace(defaultBranch); strings.HasPrefix(trimmed, "refs/") {
		baseCandidates = []string{trimmed}
	} else if _, resolvedBranch, qualifiedRemote, err := w.resolveConfiguredRemoteBranch(ctx, repo, trimmed); err != nil {
		baseCandidates = configuredBaseRefCandidates(trimmed)
	} else if qualifiedRemote {
		baseCandidates = []string{trimmed}
	} else {
		baseCandidates = []string{"origin/" + resolvedBranch, "refs/heads/" + resolvedBranch}
	}
	for _, ref := range baseCandidates {
		exists, err := w.refExists(ctx, repo, ref)
		if err != nil {
			return worktreeRefs{}, err
		}
		if exists {
			seedRef := ref
			if requestedExists {
				seedRef = requestedRef
			}
			return worktreeRefs{seedRef: seedRef, baseRef: ref}, nil
		}
	}

	// Preserve the adapter's fallback when the configured default is missing:
	// an already-fetched session branch or same-named tag can still be resumed,
	// but is used as the comparison ref only because no default ref is available.
	if requestedExists {
		return worktreeRefs{seedRef: requestedRef, baseRef: requestedRef}, nil
	}
	// Also probe a same-named tag so requests like `--branch v1.2.3` can
	// auto-track when the tag is fetched but no branch ref exists.
	tagRef := "refs/tags/" + branch
	fallbackCandidates := []string{branch, tagRef}
	for _, ref := range fallbackCandidates {
		exists, err := w.refExists(ctx, repo, ref)
		if err != nil {
			return worktreeRefs{}, err
		}
		if exists {
			return worktreeRefs{seedRef: ref, baseRef: ref}, nil
		}
	}
	allCandidates := append([]string{requestedRef}, baseCandidates...)
	allCandidates = append(allCandidates, fallbackCandidates...)
	return worktreeRefs{}, errors.Errorf("%w for branch %q (tried %s)", errNoBaseRef, branch, strings.Join(allCandidates, ", "))
}

func (w *Workspace) refExists(ctx context.Context, repo, ref string) (bool, error) {
	_, err := w.run(ctx, w.binary, revParseVerifyArgs(repo, ref)...)
	if err == nil {
		return true, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
		return false, nil
	}
	return false, errors.Errorf("gitworktree: verify ref %q: %w", ref, err)
}

// isDirty reports whether the worktree at path has uncommitted changes or
// untracked files — the same check `git worktree remove` performs before
// refusing without --force.
func (w *Workspace) isDirty(ctx context.Context, path string) (bool, error) {
	return w.isDirtyWithArgs(ctx, path, statusPorcelainArgs(path))
}

func (w *Workspace) isDirtyWithSubmodules(ctx context.Context, path string) (bool, error) {
	return w.isDirtyWithArgs(ctx, path, statusPorcelainWithSubmodulesArgs(path))
}

func (w *Workspace) isDirtyWithArgs(ctx context.Context, path string, args []string) (bool, error) {
	out, err := w.run(ctx, w.binary, args...)
	if err != nil {
		return false, errors.Errorf("gitworktree: status %q: %w", path, err)
	}
	return strings.TrimSpace(string(out)) != "", nil
}

func (w *Workspace) listRecords(ctx context.Context, repo string) ([]worktreeRecord, error) {
	out, err := w.run(ctx, w.binary, worktreeListPorcelainArgs(repo)...)
	if err != nil {
		// repo is always a registered project repository, so a missing .git
		// here is the project's, not a session worktree's (#8905).
		return nil, errors.Errorf("gitworktree: worktree list: %w", notARepoAt(repo, err))
	}
	records, err := parseWorktreePorcelain(string(out))
	if err != nil {
		return nil, errors.Errorf("gitworktree: parse worktree list: %w", err)
	}
	return records, nil
}

func (w *Workspace) repoPath(project domain.ProjectID) (string, error) {
	repo, err := w.repos.RepoPath(project)
	if err != nil {
		return "", err
	}
	if repo == "" {
		return "", errors.Errorf("gitworktree: no repo configured for project %q", project)
	}
	abs, err := physicalAbs(repo)
	if err != nil {
		return "", errors.Errorf("gitworktree: repo path: %w", err)
	}
	return abs, nil
}

func (w *Workspace) repoPathForInfo(info ports.WorkspaceInfo) (string, error) {
	if root := box.Root(info.Path); root != "" {
		return box.Repo(root), nil
	}
	if info.RepoPath != "" {
		repo, err := physicalAbs(info.RepoPath)
		if err != nil {
			return "", errors.Errorf("gitworktree: repo path: %w", err)
		}
		return repo, nil
	}
	if info.ProjectID == "" {
		return "", errors.New("gitworktree: project id is required")
	}
	return w.repoPath(info.ProjectID)
}

// requireReachableRepo reports the project repo as unavailable when it is no
// longer on disk. Teardown is the only caller: every git command it runs is
// `git -C <repo> ...`, so a deleted project directory turns each one into an
// opaque exit 128, and the session it belongs to can never be deleted. Create
// and Restore deliberately do not use this: there, a missing repo must fail.
func (w *Workspace) requireReachableRepo(repo string) error {
	if info, err := os.Stat(repo); err == nil && info.IsDir() {
		return nil
	}
	return errors.Errorf("gitworktree: repository %q is no longer on disk: %w", repo, ports.ErrWorkspaceRepoUnavailable)
}

func (w *Workspace) repoPathForConfig(cfg ports.WorkspaceConfig) (string, error) {
	if cfg.RepoPath != "" {
		repo, err := physicalAbs(cfg.RepoPath)
		if err != nil {
			return "", errors.Errorf("gitworktree: repo path: %w", err)
		}
		return repo, nil
	}
	return w.repoPath(cfg.ProjectID)
}

// enableWorktreeConfig opts linked worktrees into Git's per-worktree config
// file. Without this extension, every worktree uses the shared .git/config,
// so a worker's `git config` write can alter the human checkout as well. The
// worker prompt separately prohibits remote mutations and directs agents to
// use `git config --worktree`: Git's remote commands (and explicit
// `git config --local`) remain repository-scoped even when this extension is
// enabled.
//
// Repositories registered with AO are standalone checkouts. The .git check
// avoids turning unit-test fakes and non-git paths into a new error before the
// normal worktree commands report their more useful failure.
func (w *Workspace) enableWorktreeConfig(ctx context.Context, repo string) error {
	if _, err := os.Stat(filepath.Join(repo, ".git")); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return errors.Errorf("gitworktree: inspect repository metadata: %w", err)
	}
	args := []string{"-C", repo, "config", "extensions.worktreeConfig", "true"}
	cmd := aoprocess.CommandContext(ctx, w.binary, args...)
	if out, err := cmd.CombinedOutput(); err != nil {
		return errors.Errorf("gitworktree: enable per-worktree config: %w", commandError{
			args: append([]string{w.binary}, args...), output: string(out), err: err,
		})
	}
	return nil
}

func physicalAbs(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	abs = filepath.Clean(abs)
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved), nil
	}
	parent := filepath.Dir(abs)
	base := filepath.Base(abs)
	for parent != "." && parent != string(os.PathSeparator) {
		if resolved, err := filepath.EvalSymlinks(parent); err == nil {
			return filepath.Join(resolved, base), nil
		}
		base = filepath.Join(filepath.Base(parent), base)
		parent = filepath.Dir(parent)
	}
	if resolved, err := filepath.EvalSymlinks(parent); err == nil {
		return filepath.Join(resolved, base), nil
	}
	return abs, nil
}

func validateConfig(cfg ports.WorkspaceConfig) error {
	if cfg.ProjectID == "" {
		return errors.New("gitworktree: project id is required")
	}
	if err := validatePathComponent("project id", string(cfg.ProjectID)); err != nil {
		return err
	}
	if cfg.Kind == domain.KindOrchestrator {
		prefix := resolvedSessionPrefix(cfg)
		if err := validatePathComponent("session prefix", prefix); err != nil {
			return err
		}
	} else {
		if cfg.SessionID == "" {
			return errors.New("gitworktree: session id is required")
		}
		if err := validatePathComponent("session id", string(cfg.SessionID)); err != nil {
			return err
		}
	}
	if cfg.Branch == "" {
		return errors.New("gitworktree: branch is required")
	}
	return nil
}

func validateWorkspaceProjectConfig(cfg ports.WorkspaceProjectConfig) error {
	if err := validateConfig(ports.WorkspaceConfig{
		ProjectID:     cfg.ProjectID,
		SessionID:     cfg.SessionID,
		Kind:          cfg.Kind,
		SessionPrefix: cfg.SessionPrefix,
		Branch:        firstNonEmpty(cfg.Branch, defaultSessionBranchName(cfg.SessionID)),
		BaseBranch:    cfg.BaseBranch,
	}); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.RootRepoPath) == "" {
		return errors.New("gitworktree: root repo path is required")
	}
	for _, repo := range cfg.Repos {
		if strings.TrimSpace(repo.Name) == "" {
			return errors.New("gitworktree: child repo name is required")
		}
		if err := validatePathComponent("child repo name", repo.Name); err != nil {
			return err
		}
		if strings.TrimSpace(repo.RepoPath) == "" {
			return errors.Errorf("gitworktree: child repo %q path is required", repo.Name)
		}
		if _, err := cleanRelativePath(repo.RelativePath); err != nil {
			return errors.Errorf("gitworktree: child repo %q: %w", repo.Name, err)
		}
	}
	return nil
}

// validatePathComponent rejects id values that could escape the managed root
// once joined into a path. filepath.Join cleans `..` before validateManagedPath
// runs, so a session id of "../other" would otherwise resolve back inside
// managedRoot while breaking per-project isolation. Reject any path separator
// or the special `.`/`..` components at the source.
func validatePathComponent(name, value string) error {
	if strings.ContainsAny(value, `/\`) {
		return errors.Errorf("%w: %s %q must not contain path separators", ErrUnsafePath, name, value)
	}
	if value == "." || value == ".." {
		return errors.Errorf("%w: %s %q must not be a path-traversal component", ErrUnsafePath, name, value)
	}
	return nil
}

func (w *Workspace) managedPath(cfg ports.WorkspaceConfig) (string, error) {
	var path string
	if cfg.Kind == domain.KindOrchestrator {
		prefix := resolvedSessionPrefix(cfg)
		path = filepath.Join(w.managedRoot, string(cfg.ProjectID), "orchestrator", prefix+"-orchestrator")
	} else {
		path = filepath.Join(w.managedRoot, string(cfg.ProjectID), string(cfg.SessionID))
	}
	return w.validateManagedPath(path)
}

func (w *Workspace) restorePath(cfg ports.WorkspaceConfig) (string, error) {
	if cfg.Path != "" {
		return w.validateManagedPath(cfg.Path)
	}
	return w.managedPath(cfg)
}

// resolvedSessionPrefix returns cfg.SessionPrefix when set, otherwise the first
// 12 characters of the project ID (matching the display-prefix convention).
func resolvedSessionPrefix(cfg ports.WorkspaceConfig) string {
	if p := strings.TrimSpace(cfg.SessionPrefix); p != "" {
		return p
	}
	id := string(cfg.ProjectID)
	if len(id) <= 12 {
		return id
	}
	return id[:12]
}

func defaultSessionBranchName(id domain.SessionID) string {
	return domain.SessionBranchPrefix + "/" + string(id)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func cleanRelativePath(path string) (string, error) {
	rel := filepath.ToSlash(strings.TrimSpace(path))
	if rel == "" {
		return "", errors.New("relative path is required")
	}
	if strings.HasPrefix(rel, "/") {
		return "", errors.Errorf("%w: relative path %q must not be absolute", ErrUnsafePath, path)
	}
	clean := filepath.ToSlash(filepath.Clean(filepath.FromSlash(rel)))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", errors.Errorf("%w: relative path %q escapes the workspace root", ErrUnsafePath, path)
	}
	return clean, nil
}

func (w *Workspace) validateManagedPath(path string) (string, error) {
	if path == "" {
		return "", errors.Errorf("%w: empty path", ErrUnsafePath)
	}
	if !filepath.IsAbs(path) {
		return "", errors.Errorf("%w: %q is not absolute", ErrUnsafePath, path)
	}
	clean := filepath.Clean(path)
	if clean != path {
		return "", errors.Errorf("%w: %q is not clean", ErrUnsafePath, path)
	}
	physical, err := physicalAbs(clean)
	if err != nil {
		return "", errors.Errorf("gitworktree: resolve path %q: %w", path, err)
	}
	clean = physical
	inside, err := pathWithin(w.managedRoot, clean)
	if err != nil {
		return "", err
	}
	if !inside || clean == w.managedRoot {
		return "", errors.Errorf("%w: %q is outside managed root %q", ErrUnsafePath, clean, w.managedRoot)
	}
	return clean, nil
}

func pathWithin(root, path string) (bool, error) {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false, errors.Errorf("gitworktree: compare paths: %w", err)
	}
	return rel == "." || (rel != "" && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))), nil
}

func findWorktree(records []worktreeRecord, path string) (worktreeRecord, bool) {
	clean := filepath.Clean(path)
	for _, rec := range records {
		if filepath.Clean(rec.Path) == clean {
			return rec, true
		}
	}
	return worktreeRecord{}, false
}

func findWorktreeByBranch(records []worktreeRecord, branch string) (worktreeRecord, bool) {
	for _, rec := range records {
		if rec.Branch == branch {
			return rec, true
		}
	}
	return worktreeRecord{}, false
}

func pathExistsNonEmpty(path string) (bool, error) {
	entries, err := os.ReadDir(path)
	if err == nil {
		return len(entries) > 0, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, errors.Errorf("gitworktree: inspect path %q: %w", path, err)
}

func moveStrayPathAside(path string) (string, error) {
	return movePathAside(path, ".stray")
}

// movePathAside renames path to the first free sibling path+suffix,
// path+suffix-2, ... so nothing at path is ever deleted or overwritten.
func movePathAside(path, suffix string) (string, error) {
	for i := 0; i < 100; i++ {
		candidate := path + suffix
		if i > 0 {
			candidate = fmt.Sprintf("%s%s-%d", path, suffix, i+1)
		}
		if _, err := os.Lstat(candidate); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", errors.Errorf("gitworktree: inspect move-aside destination %q: %w", candidate, err)
		}
		if err := os.Rename(path, candidate); err != nil {
			return "", errors.Errorf("gitworktree: move path %q aside to %q: %w", path, candidate, err)
		}
		return candidate, nil
	}
	return "", errors.Errorf("gitworktree: move path %q aside: no available destination", path)
}

func runCommand(ctx context.Context, binary string, args ...string) ([]byte, error) {
	cmd := aoprocess.CommandContext(ctx, binary, args...)
	cmd.Env = os.Environ()
	if readsGitMessages(args) {
		cmd.Env = untranslatedGitEnv(cmd.Env)
	}
	cmd.Env = append(cmd.Env, "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never")
	if path, ok := worktreeAddPath(args); ok {
		out, err := runWorktreeAdd(ctx, cmd, path)
		if err != nil {
			return out, commandError{args: append([]string{binary}, args...), output: string(out), err: err}
		}
		return out, nil
	}
	subcommand := gitSubcommand(args)
	usesNetwork := subcommand == "fetch" || subcommand == "ls-remote"
	if usesNetwork {
		// Network helpers (git-remote-https, ssh) inherit git's output pipe and would keep Wait blocked past ctx.
		aoprocess.ConfigureTreeCancellation(cmd)
		cmd.WaitDelay = gitPipeDrainDelay
	}
	out, err := cmd.CombinedOutput()
	if usesNetwork && cmd.ProcessState != nil && cmd.ProcessState.Success() {
		// git finished; a process it left behind (an ssh master, a hook's child) still held the pipe.
		err = nil
	}
	if err != nil {
		return out, commandError{args: append([]string{binary}, args...), output: string(out), err: err}
	}
	return out, nil
}

// readsGitMessages reports a git command whose messages this adapter reads as
// text, so it runs untranslated: `git worktree` (remove's and add's errors,
// and the "initializing" lock reason add writes) and `git status` (the "not a
// git repository" probe). Every other command, and any hook it runs, keeps the
// user's locale.
func readsGitMessages(args []string) bool {
	subcommand := gitSubcommand(args)
	return subcommand == "worktree" || subcommand == "status"
}

func gitSubcommand(args []string) string {
	for i := 0; i < len(args); i++ {
		if args[i] == "-C" || args[i] == "-c" {
			i++
			continue
		}
		return args[i]
	}
	return ""
}

// untranslatedGitEnv switches only the message language to English, so
// sorting, dates and character type stay the user's, also for the
// post-checkout hook `git worktree add` runs. With LC_MESSAGES=C gettext
// ignores LANGUAGE. LC_ALL would override it, so its value moves to LANG,
// where it still sets every other category; the LC_* values it overrode go
// with it.
func untranslatedGitEnv(environ []string) []string {
	all := ""
	for _, kv := range environ {
		if val, ok := strings.CutPrefix(kv, "LC_ALL="); ok {
			all = val
		}
	}
	out := make([]string, 0, len(environ)+2)
	for _, kv := range environ {
		key, _, _ := strings.Cut(kv, "=")
		switch {
		case key == "LC_ALL" || key == "LC_MESSAGES":
		case all != "" && (key == "LANG" || strings.HasPrefix(key, "LC_")):
		default:
			out = append(out, kv)
		}
	}
	if all != "" {
		out = append(out, "LANG="+all)
	}
	return append(out, "LC_MESSAGES=C")
}

type commandError struct {
	args   []string
	output string
	err    error
}

func (e commandError) Error() string {
	if strings.TrimSpace(e.output) == "" {
		return fmt.Sprintf("%s: %v", strings.Join(e.args, " "), e.err)
	}
	return fmt.Sprintf("%s: %v: %s", strings.Join(e.args, " "), e.err, strings.TrimSpace(e.output))
}

func (e commandError) Unwrap() error { return e.err }
