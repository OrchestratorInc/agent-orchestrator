package project

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"maps"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitrun"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

var scpStyleGitURL = regexp.MustCompile(`^[^/@:\s]+@[^/:\s]+:(.+)$`)

var allowedCloneSchemes = map[string]struct{}{
	"file":  {},
	"git":   {},
	"http":  {},
	"https": {},
	"ssh":   {},
}

const clonePreparationMarker = ".ao-clone-prepared"

const workspaceClonesAtOnce = 4

// workspaceClone is what earlier failed tries to clone a workspace into one folder left there.
type workspaceClone struct {
	sync.Mutex
	createdRoot bool
	kept        []ClonePreparationResult
}

// normalizeCloneURL only rewrites public GitHub repository roots. Other Git
// transports and self-hosted URL shapes retain their original meaning.
func normalizeCloneURL(raw string) string {
	value := strings.TrimSpace(raw)
	u, err := url.Parse(value)
	if err != nil || u.User != nil || u.Host != "github.com" || (u.Scheme != "https" && u.Scheme != "http") {
		return value
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" || u.RawQuery != "" {
		return value
	}
	u.Path = "/" + parts[0] + "/" + strings.TrimSuffix(parts[1], ".git") + ".git"
	u.RawPath = ""
	u.Fragment = ""
	return u.String()
}

// CheckCloneDestination inspects local clone readiness without contacting the remote.
func (m *Service) CheckCloneDestination(ctx context.Context, in CloneInput) (CloneDestination, error) {
	remoteURL := normalizeCloneURL(in.RemoteURL)
	name, err := cloneRepositoryName(remoteURL)
	if err != nil {
		return CloneDestination{}, err
	}
	parent, err := normalizePath(in.DestinationParent)
	if err != nil {
		return CloneDestination{}, err
	}
	target := filepath.Join(parent, name)
	if err := validateRepositorySetupPathSafety(target); err != nil {
		return CloneDestination{}, err
	}
	result := CloneDestination{RemoteURL: remoteURL, Path: target}
	info, err := os.Lstat(target)
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return result, apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "Orchestrator could not inspect this destination. Choose another folder.", nil)
	}
	result.Exists = true
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return result, nil
	}
	// Only offer reuse for a repository root with the requested origin. This
	// does not change branches, fetch, reset, or remove any local files.
	if _, err := os.Stat(filepath.Join(target, ".git")); err != nil {
		return result, nil //nolint:nilerr // Unusable Git metadata leaves a normal destination conflict.
	}
	origin, err := aoprocess.CommandContext(ctx, "git", "-C", target, "config", "--local", "--get", "remote.origin.url").Output()
	if err != nil || normalizeCloneURL(string(origin)) != remoteURL {
		return result, nil //nolint:nilerr // Reuse is optional and requires a readable, matching origin.
	}
	result.CanUseExisting = true
	return result, nil
}

// Clone checks out one remote repository into a user-selected parent folder,
// then registers it through the same Add boundary as an existing local repo.
// The checkout is staged in a unique sibling directory so a failed or cancelled
// clone can never leave a half-populated destination behind.
func (m *Service) Clone(ctx context.Context, in CloneInput) (Project, error) {
	return m.clone(ctx, in, nil)
}

// CloneForMove is Clone that ends when the remote goes quiet and returns the project an earlier request made.
// Repositories are cloned side by side, so onProgress must be safe for concurrent use.
func (m *Service) CloneForMove(ctx context.Context, in CloneInput, onProgress func(repository int, progress CloneProgress)) (Project, error) {
	if project, found, err := m.clonedEarlier(ctx, in); err != nil || found {
		return project, err
	}
	project, err := m.clone(ctx, in, onProgress)
	if err != nil {
		if finished, found, _ := m.clonedEarlier(ctx, in); found {
			return finished, nil
		}
	}
	return project, err
}

// RemoveAbandonedClones removes the partly cloned folders of moves that were
// running when the daemon last stopped. It has listed them when it returns, so
// it never touches a clone that starts later.
func (m *Service) RemoveAbandonedClones(ctx context.Context) {
	folders, err := m.store.ListMoveCloneFolders(ctx)
	if err != nil {
		m.logger.Warn("project: list the clone folders of moves", "error", err)
		return
	}
	go func() {
		for _, folder := range folders {
			if strings.HasPrefix(filepath.Base(folder), ".ao-clone-") {
				if err := os.RemoveAll(folder); err != nil {
					m.logger.Warn("project: remove an abandoned clone", "path", folder, "error", err)
					continue
				}
			}
			_ = m.store.RemoveMoveCloneFolder(ctx, folder)
		}
	}()
}

func (m *Service) clonedEarlier(ctx context.Context, in CloneInput) (Project, bool, error) {
	parent, err := normalizePath(in.DestinationParent)
	if err != nil {
		return Project{}, false, err
	}
	name, err := cloneRepositoryName(normalizeCloneURL(in.RemoteURL))
	if err != nil {
		return Project{}, false, err
	}
	if len(in.WorkspaceRemoteURLs) > 0 && in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	projects, err := m.store.ListProjects(ctx)
	if err != nil {
		return Project{}, false, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	row, found, err := m.registeredProject(ctx, filepath.Join(parent, name), projects)
	if err != nil || !found {
		return Project{}, false, err
	}
	have := []string{domain.RepositoryKey(row.RepoOriginURL)}
	folders := []string{row.Path}
	if row.Kind.WithDefault() == domain.ProjectKindWorkspace {
		repos, err := m.store.ListWorkspaceRepos(ctx, row.ID)
		if err != nil {
			return Project{}, false, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
		}
		have = nil
		for _, repo := range repos {
			have = append(have, domain.RepositoryKey(repo.RepoOriginURL))
			folders = append(folders, repo.SourcePathUnder(row.Path))
		}
	}
	want := []string{domain.RepositoryKey(in.RemoteURL)}
	for _, remoteURL := range in.WorkspaceRemoteURLs {
		want = append(want, domain.RepositoryKey(remoteURL))
	}
	slices.Sort(have)
	slices.Sort(want)
	if want[0] == "" || !slices.Equal(have, want) {
		return Project{}, false, nil
	}
	for _, folder := range folders {
		if _, err := os.Stat(filepath.Join(folder, ".git")); err != nil {
			return Project{}, false, apierr.Conflict("PROJECT_PATH_MISSING", folder+" belongs to a project here, but the folder or its Git data is missing. Restore it or remove the project, then try again.", map[string]any{"path": folder})
		}
	}
	return m.projectFromRow(ctx, row), true, nil
}

func (m *Service) clone(ctx context.Context, in CloneInput, onProgress func(repository int, progress CloneProgress)) (Project, error) {
	if len(in.WorkspaceRemoteURLs) > 0 {
		return m.cloneWorkspace(ctx, in, onProgress)
	}
	prepared, err := m.prepareClone(ctx, in, cloneOptionsFor(0, onProgress))
	if err != nil {
		return Project{}, err
	}
	if !repoHasCommit(ctx, prepared.Path) {
		m.cleanupPreparedCloneAfterFailure(ctx, prepared)
		return Project{}, errCloneEmptyRepository()
	}

	project, err := m.Add(ctx, AddInput{
		Path:               prepared.Path,
		ProjectID:          in.ProjectID,
		Name:               in.Name,
		Config:             in.Config,
		ClonePreparationID: prepared.PreparationID,
	})
	if err != nil {
		m.cleanupPreparedCloneAfterFailure(ctx, prepared)
		return Project{}, err
	}
	return project, nil
}

func (m *Service) cloneWorkspace(ctx context.Context, in CloneInput, onProgress func(repository int, progress CloneProgress)) (_ Project, retErr error) {
	name := ""
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\<>:"|?*`) {
		return Project{}, apierr.Invalid("INVALID_WORKSPACE_NAME", "The workspace needs a name that can be a folder's.", nil)
	}
	parent, err := normalizePath(in.DestinationParent)
	if err != nil {
		return Project{}, err
	}
	root := filepath.Join(parent, name)
	if err := validateRepositorySetupPathSafety(root); err != nil {
		return Project{}, err
	}
	// A concurrent request that reuses these checkouts must not lose them to this one's rollback.
	value, _ := m.workspaceClones.LoadOrStore(strings.ToLower(comparablePath(root)), &workspaceClone{})
	cloning, _ := value.(*workspaceClone)
	cloning.Lock()
	defer cloning.Unlock()
	projects, err := m.store.ListProjects(ctx)
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if err := m.refuseRegisteredPath(ctx, root, defaultProjectID(root), projects); err != nil {
		return Project{}, err
	}
	remoteURLs := append([]string{in.RemoteURL}, in.WorkspaceRemoteURLs...)
	var unwanted []ClonePreparationResult
	cloning.kept = slices.DeleteFunc(cloning.kept, func(clone ClonePreparationResult) bool {
		wanted := slices.ContainsFunc(remoteURLs, func(remoteURL string) bool { return normalizeCloneURL(remoteURL) == clone.RemoteURL })
		if !wanted {
			unwanted = append(unwanted, clone)
		}
		return !wanted
	})
	m.rollBackWorkspaceClone(ctx, root, unwanted)
	expected := map[string]bool{".git": true, ".gitignore": true}
	destinations := make([]CloneDestination, 0, len(remoteURLs))
	for _, remoteURL := range remoteURLs {
		destination, err := m.CheckCloneDestination(ctx, CloneInput{RemoteURL: remoteURL, DestinationParent: root})
		if err != nil {
			return Project{}, err
		}
		folder := filepath.Base(destination.Path)
		if expected[folder] {
			return Project{}, apierr.Conflict("CLONE_DUPLICATE_NAME", "Two of the repositories are named "+folder+", so they cannot share a folder.", nil)
		}
		if destination.Exists && !destination.CanUseExisting {
			return Project{}, apierr.Conflict("CLONE_DESTINATION_EXISTS", "Another folder is already at "+destination.Path+".", map[string]any{"path": destination.Path})
		}
		if destination.CanUseExisting && !repoHasCommit(ctx, destination.Path) {
			return Project{}, nameCloneError(destination, errCloneEmptyRepository())
		}
		expected[folder] = true
		destinations = append(destinations, destination)
	}
	entries, err := os.ReadDir(root)
	cloning.createdRoot = cloning.createdRoot || errors.Is(err, os.ErrNotExist)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return Project{}, apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "The clone destination could not be inspected.", map[string]any{"path": root})
	}
	for _, entry := range entries {
		if !expected[entry.Name()] {
			return Project{}, apierr.Conflict("CLONE_DESTINATION_EXISTS", "The folder "+root+" already holds other files.", map[string]any{"path": root})
		}
	}

	// A failure keeps the finished clones for the next try; only a cancel takes them back.
	defer func() {
		if retErr == nil {
			cloning.kept, cloning.createdRoot = nil, false
			return
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			m.rollBackWorkspaceClone(context.WithoutCancel(ctx), root, cloning.kept)
			cloning.kept = nil
		}
		if cloning.createdRoot {
			_ = os.Remove(root)
		}
		cloning.createdRoot = cloning.createdRoot && len(cloning.kept) > 0
	}()
	prepared := make([]*ClonePreparationResult, len(destinations))
	failures := make([]error, len(destinations))
	var clones errgroup.Group
	clones.SetLimit(workspaceClonesAtOnce)
	for i, destination := range destinations {
		clones.Go(func() error {
			if !destination.CanUseExisting {
				prepared[i], failures[i] = m.cloneWorkspaceRepository(ctx, destination, cloneOptionsFor(i, onProgress))
			}
			if onProgress != nil {
				onProgress(i, CloneProgress{Done: true})
			}
			return nil
		})
	}
	_ = clones.Wait()
	for _, clone := range prepared {
		if clone != nil {
			cloning.kept = append(cloning.kept, *clone)
		}
	}
	for _, failure := range failures {
		if failure != nil {
			return Project{}, failure
		}
	}
	return m.Add(ctx, AddInput{Path: root, ProjectID: in.ProjectID, Name: &name, Config: in.Config, AsWorkspace: true})
}

func (m *Service) cloneWorkspaceRepository(ctx context.Context, destination CloneDestination, options cloneOptions) (*ClonePreparationResult, error) {
	clone, err := m.prepareClone(ctx, CloneInput{RemoteURL: destination.RemoteURL, DestinationParent: filepath.Dir(destination.Path)}, options)
	if err != nil {
		return nil, nameCloneError(destination, err)
	}
	if !repoHasCommit(ctx, clone.Path) && ctx.Err() == nil {
		m.cleanupPreparedCloneAfterFailure(ctx, clone)
		return nil, nameCloneError(destination, errCloneEmptyRepository())
	}
	return &clone, nil
}

// rollBackWorkspaceClone keeps every folder when another request registered root meanwhile, and one that is or holds a
// registered project or holds somebody's work.
func (m *Service) rollBackWorkspaceClone(ctx context.Context, root string, prepared []ClonePreparationResult) {
	if len(prepared) == 0 {
		return
	}
	m.addMu.Lock()
	defer m.addMu.Unlock()
	projects, err := m.store.ListProjects(ctx)
	if err != nil {
		m.logger.Warn("project: kept the clones of a failed workspace", "path", root, "error", err)
		return
	}
	if slices.ContainsFunc(projects, func(p domain.ProjectRecord) bool {
		return samePath(comparablePath(p.Path), comparablePath(root))
	}) {
		for _, clone := range prepared {
			removeClonePreparationMarker(clone.Path)
		}
		return
	}
	for _, clone := range prepared {
		if slices.ContainsFunc(projects, func(p domain.ProjectRecord) bool {
			registered, cloned := comparablePath(p.Path), comparablePath(clone.Path)
			return samePath(registered, cloned) || isDescendantPath(registered, cloned)
		}) || hasLocalWork(ctx, clone.Path) {
			removeClonePreparationMarker(clone.Path)
			continue
		}
		if err := m.cleanupPreparedCloneLocked(ctx, clone.Path, ClonePreparationCleanupInput{PreparationID: clone.PreparationID}); err != nil {
			m.logger.Warn("project: failed to clean up prepared clone", "path", clone.Path, "error", err)
		}
	}
}

func hasLocalWork(ctx context.Context, clone string) bool {
	files, err := gitOutput(ctx, clone, "status", "--porcelain", "--ignored")
	if err != nil || files != "" {
		return true
	}
	commits, err := gitOutput(ctx, clone, "rev-list", "-n", "1", "--all", "--not", "--remotes", "--tags")
	return err != nil || commits != ""
}

func errCloneEmptyRepository() error {
	return apierr.Invalid("CLONE_EMPTY_REPOSITORY", "Orchestrator needs a repository with at least one commit.", nil)
}

func nameCloneError(destination CloneDestination, err error) error {
	var refusal *apierr.Error
	if !errors.As(err, &refusal) {
		return err
	}
	named := *refusal
	named.Message = filepath.Base(destination.Path) + ": " + refusal.Message
	named.Details = map[string]any{"repository": domain.RepositoryKey(destination.RemoteURL)}
	maps.Copy(named.Details, refusal.Details)
	return &named
}

// PrepareClone checks out a repository without registering it as a project.
func (m *Service) PrepareClone(ctx context.Context, in CloneInput) (ClonePreparationResult, error) {
	return m.prepareClone(ctx, in, cloneOptions{})
}

// PrepareCloneWithProgress is PrepareClone that reports each git step through
// onProgress as the clone reaches it.
func (m *Service) PrepareCloneWithProgress(ctx context.Context, in CloneInput, onProgress func(CloneProgress)) (ClonePreparationResult, error) {
	return m.prepareClone(ctx, in, cloneOptions{onProgress: onProgress})
}

// CleanupPreparedClone removes an unregistered checkout created by PrepareClone,
// or releases AO's cleanup ownership when the user chooses to keep it.
func (m *Service) CleanupPreparedClone(ctx context.Context, in ClonePreparationCleanupInput) error {
	path, err := normalizePath(in.Path)
	if err != nil {
		return err
	}
	if err := validateRepositorySetupPathSafety(path); err != nil {
		return err
	}
	m.addMu.Lock()
	defer m.addMu.Unlock()
	return m.cleanupPreparedCloneLocked(ctx, path, in)
}

func (m *Service) cleanupPreparedCloneLocked(ctx context.Context, path string, in ClonePreparationCleanupInput) error {
	markerID, exists, err := readClonePreparationID(path)
	if !exists && err == nil {
		return nil
	} else if err != nil {
		return apierr.Invalid("CLONE_CLEANUP_FAILED", "The prepared clone could not be inspected.", map[string]any{"path": path})
	}
	if !sameClonePreparationID(markerID, in.PreparationID) {
		return apierr.Conflict("CLONE_PREPARATION_MISMATCH", "This checkout belongs to a different clone preparation.", map[string]any{"path": path})
	}
	if _, registered, err := m.store.FindProjectByPath(ctx, path); err != nil {
		return apierr.Invalid("CLONE_CLEANUP_FAILED", "The prepared clone registration state could not be inspected.", map[string]any{"path": path})
	} else if registered {
		removeClonePreparationMarker(path)
		return nil
	}
	if in.KeepCheckout {
		if err := os.Remove(filepath.Join(path, ".git", clonePreparationMarker)); err != nil {
			return apierr.Invalid("CLONE_CLEANUP_FAILED", "Orchestrator could not release this checkout. Retry before leaving this flow.", nil)
		}
		return nil
	}
	if err := os.RemoveAll(path); err != nil {
		return apierr.Invalid("CLONE_CLEANUP_FAILED", "The abandoned prepared clone could not be removed.", map[string]any{"path": path})
	}
	return nil
}

func (m *Service) cleanupPreparedCloneAfterFailure(ctx context.Context, prepared ClonePreparationResult) {
	if err := m.CleanupPreparedClone(context.WithoutCancel(ctx), ClonePreparationCleanupInput{
		Path: prepared.Path, PreparationID: prepared.PreparationID,
	}); err != nil {
		m.logger.Warn("project: failed to clean up prepared clone", "path", prepared.Path, "error", err)
	}
}

type cloneOptions struct {
	onProgress func(CloneProgress)
	forMove    bool
}

func cloneOptionsFor(repository int, onMoveProgress func(repository int, progress CloneProgress)) cloneOptions {
	if onMoveProgress == nil {
		return cloneOptions{}
	}
	return cloneOptions{forMove: true, onProgress: func(progress CloneProgress) { onMoveProgress(repository, progress) }}
}

func (m *Service) prepareClone(ctx context.Context, in CloneInput, options cloneOptions) (ClonePreparationResult, error) {
	onProgress := options.onProgress
	remoteURL := normalizeCloneURL(in.RemoteURL)
	repositoryName, err := cloneRepositoryName(remoteURL)
	if err != nil {
		return ClonePreparationResult{}, err
	}
	parent, err := normalizePath(in.DestinationParent)
	if err != nil {
		return ClonePreparationResult{}, err
	}
	if in.Config != nil {
		if err := in.Config.Validate(); err != nil {
			return ClonePreparationResult{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
		}
	}
	if in.ProjectID != nil {
		if err := validateProjectID(domain.ProjectID(strings.TrimSpace(*in.ProjectID))); err != nil {
			return ClonePreparationResult{}, err
		}
	}

	target := filepath.Join(parent, repositoryName)
	if err := validateRepositorySetupPathSafety(target); err != nil {
		return ClonePreparationResult{}, err
	}
	if _, err := os.Lstat(target); err == nil {
		// A stale marker cannot grant a new request cleanup ownership. The
		// original caller keeps its token; later flows must explicitly reuse.
		return ClonePreparationResult{}, apierr.Conflict("CLONE_DESTINATION_EXISTS", "A folder with this repository name already exists in the selected destination.", map[string]any{"path": target})
	} else if !errors.Is(err, os.ErrNotExist) {
		return ClonePreparationResult{}, apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "The clone destination could not be inspected.", map[string]any{"path": target})
	}

	if err := os.MkdirAll(parent, 0o750); err != nil {
		return ClonePreparationResult{}, apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "Orchestrator could not create the destination folder.", nil)
	}
	temporaryPath, err := os.MkdirTemp(parent, ".ao-clone-")
	if err != nil {
		return ClonePreparationResult{}, apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "Orchestrator could not prepare the selected clone destination.", nil)
	}
	if options.forMove {
		if err := m.store.AddMoveCloneFolder(ctx, temporaryPath, time.Now()); err != nil {
			m.logger.Warn("project: record a move's clone folder", "path", temporaryPath, "error", err)
		}
	}
	cleanupPath := temporaryPath
	defer func() {
		if cleanupPath != "" {
			if err := os.RemoveAll(cleanupPath); err != nil {
				m.logger.Warn("project: remove an unfinished clone", "path", cleanupPath, "error", err)
				return
			}
		}
		if options.forMove {
			_ = m.store.RemoveMoveCloneFolder(context.WithoutCancel(ctx), temporaryPath)
		}
	}()

	for attempt := 0; ; attempt++ {
		command := gitrun.Command{Args: []string{"clone", "--origin", "origin"}, EndSilent: options.forMove, Sizes: options.forMove, Folder: temporaryPath}
		answered := false
		if onProgress != nil {
			// Git only prints progress to a terminal unless asked.
			command.Args = append(command.Args, "--progress")
			command.OnProgress = func(progress gitrun.Progress) {
				answered = true
				onProgress(CloneProgress{Phase: progress.Phase, Attempt: attempt + 1, Percent: progress.Percent, Bytes: progress.Bytes})
			}
		}
		command.Args = append(command.Args, "--", remoteURL, temporaryPath)
		_, stderr, err := gitrun.Run(ctx, command)
		if err == nil {
			break
		}
		var executableError *exec.Error
		if errors.As(err, &executableError) {
			return ClonePreparationResult{}, apierr.Invalid("GIT_NOT_FOUND", "Git is required to clone a repository.", nil)
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return ClonePreparationResult{}, apierr.Invalid("GIT_CLONE_TIMED_OUT", "Cloning this repository took too long and was stopped.", nil)
		}
		if ctx.Err() != nil {
			return ClonePreparationResult{}, apierr.Invalid("GIT_CLONE_CANCELLED", "Repository cloning was cancelled.", nil)
		}
		stalled := errors.Is(err, gitrun.ErrStalled)
		if stalled || transientCloneFailure(stderr) {
			// A server that never answered already had gitrun.SettleLimit to do it.
			if stalled && (attempt == 2 || !answered) {
				return ClonePreparationResult{}, apierr.Unavailable("GIT_CLONE_STALLED", "The Git server stopped answering. Check your connection, and look for a window asking for a password or SSH key, then try again.")
			}
			if attempt == 2 {
				return ClonePreparationResult{}, apierr.Unavailable("GIT_CLONE_NETWORK_FAILED", "The connection failed after three attempts. Check your connection, then retry. Your URL and destination have been kept.")
			}
			// Only discard this attempt's private staging folder, never target.
			if err := os.RemoveAll(temporaryPath); err != nil {
				return ClonePreparationResult{}, apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "Orchestrator could not reset the temporary clone. Choose another destination.", nil)
			}
			if onProgress != nil {
				onProgress(CloneProgress{Phase: ClonePhaseRetrying, Attempt: attempt + 2})
			}
			timer := time.NewTimer(time.Duration(attempt+1) * time.Second)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ClonePreparationResult{}, apierr.Invalid("GIT_CLONE_CANCELLED", "Repository cloning was cancelled.", nil)
			case <-timer.C:
			}
			continue
		}
		return ClonePreparationResult{}, apierr.Invalid("GIT_CLONE_FAILED", "Could not clone this repository. Check the URL, your Git credentials, and your network connection.", nil)
	}
	if ctx.Err() != nil {
		return ClonePreparationResult{}, apierr.Invalid("GIT_CLONE_CANCELLED", "Repository cloning was cancelled.", nil)
	}
	preparationID, err := newClonePreparationID()
	if err != nil {
		return ClonePreparationResult{}, apierr.Internal("CLONE_PREPARATION_FAILED", "Orchestrator could not identify the prepared clone")
	}
	if err := os.WriteFile(filepath.Join(temporaryPath, ".git", clonePreparationMarker), []byte(preparationID+"\n"), 0o600); err != nil {
		return ClonePreparationResult{}, apierr.Invalid("CLONE_PREPARATION_FAILED", "Orchestrator could not mark the prepared clone for cleanup.", nil)
	}
	if err := publishPreparedClone(ctx, temporaryPath, target); err != nil {
		if ctx.Err() != nil {
			return ClonePreparationResult{}, apierr.Invalid("GIT_CLONE_CANCELLED", "Repository cloning was cancelled.", nil)
		}
		return ClonePreparationResult{}, publishCloneError(err, target)
	}
	cleanupPath = target
	cleanupPath = ""
	return ClonePreparationResult{Path: target, RemoteURL: remoteURL, PreparationID: preparationID}, nil
}

// transientCloneFailure reads git's output, which may hold secrets: never return or log it.
func transientCloneFailure(output string) bool {
	output = strings.ToLower(output)
	for _, permanent := range []string{"authentication failed", "permission denied", "repository not found", "could not read username", "host key verification failed", "access denied"} {
		if strings.Contains(output, permanent) {
			return false
		}
	}
	for _, transient := range []string{"could not resolve host", "could not resolve hostname", "failed to connect", "connection timed out", "connection reset", "connection refused", "remote end hung up", "early eof", "http 502", "http 503", "http 504", "returned error: 502", "returned error: 503", "returned error: 504", "operation timed out", "tls connection was non-properly terminated"} {
		if strings.Contains(output, transient) {
			return true
		}
	}
	return false
}

var (
	renameClone                    = os.Rename
	statClone                      = os.Lstat
	cloneRenameRetryable           = isCloneRenameRetryable
	cloneRenameAttempts            = 8
	cloneRenameBackoff             = 25 * time.Millisecond
	cloneRenameBackoffCap          = 200 * time.Millisecond
	errCloneDestinationOccupied    = errors.New("clone destination occupied")
	errCloneDestinationUnavailable = errors.New("clone destination unavailable")
	errClonePublishBusy            = errors.New("clone publish busy")
)

// publishPreparedClone moves a finished clone into place. A Windows sharing
// or lock error is retried inside a short cancellable window. Access denied
// and any other error are returned at once. A destination that exists is
// not replaced.
func publishPreparedClone(ctx context.Context, from, to string) error {
	backoff := cloneRenameBackoff
	var last error
	for attempt := 0; attempt < cloneRenameAttempts; attempt++ {
		if attempt > 0 {
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				if !timer.Stop() {
					<-timer.C
				}
				return ctx.Err()
			case <-timer.C:
			}
			if backoff *= 2; backoff > cloneRenameBackoffCap {
				backoff = cloneRenameBackoffCap
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := statClone(to); err == nil {
			return errCloneDestinationOccupied
		} else if !errors.Is(err, os.ErrNotExist) {
			return errors.Join(errCloneDestinationUnavailable, err)
		}
		err := renameClone(from, to)
		if err == nil {
			return nil
		}
		last = err
		if !cloneRenameRetryable(err) {
			return err
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return errors.Join(errClonePublishBusy, last)
}

func publishCloneError(err error, path string) error {
	details := map[string]any{"path": path}
	if errors.Is(err, errClonePublishBusy) {
		return apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "Orchestrator could not move the finished clone into place. Try again.", details)
	}
	if errors.Is(err, errCloneDestinationUnavailable) {
		return apierr.Invalid("CLONE_DESTINATION_UNAVAILABLE", "The clone destination could not be inspected.", details)
	}
	return apierr.Conflict("CLONE_DESTINATION_EXISTS", "The clone destination became unavailable before the repository could be created.", details)
}

func newClonePreparationID() (string, error) {
	value := make([]byte, 32)
	if _, err := rand.Read(value); err != nil {
		return "", err
	}
	return hex.EncodeToString(value), nil
}

func readClonePreparationID(path string) (string, bool, error) {
	marker := filepath.Join(path, ".git", clonePreparationMarker)
	info, err := os.Lstat(marker)
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if !info.Mode().IsRegular() {
		return "", false, errors.New("clone preparation marker is not a regular file")
	}
	value, err := os.ReadFile(marker)
	if err != nil {
		return "", false, err
	}
	id := strings.TrimSpace(string(value))
	decoded, err := hex.DecodeString(id)
	if err != nil || len(decoded) != 32 {
		return "", false, errors.New("invalid clone preparation marker")
	}
	return id, true, nil
}

func sameClonePreparationID(actual, requested string) bool {
	actualBytes := []byte(actual)
	requestedBytes := []byte(strings.TrimSpace(requested))
	return len(actualBytes) == len(requestedBytes) && subtle.ConstantTimeCompare(actualBytes, requestedBytes) == 1
}

func removeClonePreparationMarker(path string) {
	_ = os.Remove(filepath.Join(path, ".git", clonePreparationMarker))
}

func cloneRepositoryName(raw string) (string, error) {
	if raw == "" || strings.ContainsAny(raw, "\r\n\t ") || strings.HasPrefix(raw, "-") {
		return "", invalidCloneURL()
	}

	var remotePath string
	if match := scpStyleGitURL.FindStringSubmatch(raw); len(match) == 2 {
		remotePath = match[1]
	} else {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Scheme == "" {
			return "", invalidCloneURL()
		}
		if _, ok := allowedCloneSchemes[strings.ToLower(parsed.Scheme)]; !ok {
			return "", invalidCloneURL()
		}
		scheme := strings.ToLower(parsed.Scheme)
		hasPassword := false
		if parsed.User != nil {
			_, hasPassword = parsed.User.Password()
		}
		if ((scheme == "http" || scheme == "https") && (parsed.User != nil || parsed.RawQuery != "")) || hasPassword {
			return "", apierr.Invalid("GIT_URL_CONTAINS_CREDENTIALS", "Use your configured Git credentials or an SSH URL instead of putting credentials in the repository URL.", nil)
		}
		remotePath = parsed.Path
	}

	remotePath = strings.TrimRight(remotePath, "/\\")
	name := strings.TrimSuffix(filepath.Base(remotePath), ".git")
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\\<>:"|?*`) {
		return "", invalidCloneURL()
	}
	return name, nil
}

func invalidCloneURL() error {
	return apierr.Invalid("INVALID_GIT_URL", "Enter a valid HTTPS, SSH, Git, or file repository URL.", nil)
}
