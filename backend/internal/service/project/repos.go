package project

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// AddRepoInput is the body shape for POST /api/v1/projects/{id}/repos.
type AddRepoInput struct {
	Path  string                     `json:"path" minLength:"1"`
	Name  string                     `json:"name,omitempty"`
	Setup *domain.WorkspaceRepoSetup `json:"setup,omitempty"`

	defaultBranch string
	registered    bool
}

// UpdateRepoInput is the body shape for PATCH /api/v1/projects/{id}/repos/{name}.
type UpdateRepoInput struct {
	Setup domain.WorkspaceRepoSetup `json:"setup"`
}

// FilesWriter rewrites the files Orchestrator keeps in a project's live
// orchestrator folders (REPOS.md, OBJECTIVE.md) after the project changes.
type FilesWriter interface {
	WriteProjectFiles(ctx context.Context, projectID domain.ProjectID) error
}

const workspaceIgnoresCommitMessage = "chore: configure Orchestrator workspace ignores"

// reposFileIgnore keeps REPOS.md out of an owned root's history: it is
// rewritten on every change and must never dirty a session's root checkout.
var reposFileIgnore = "/" + domain.ProjectReposFileName

// ListRepos returns a project's repos. A single-repo project lists its own
// folder as its one repo.
func (m *Service) ListRepos(ctx context.Context, id domain.ProjectID) ([]WorkspaceRepo, error) {
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return nil, err
	}
	if row.Kind.WithDefault() != domain.ProjectKindWorkspace {
		if row.Kind.WithDefault() == domain.ProjectKindScratch {
			return []WorkspaceRepo{}, nil
		}
		return []WorkspaceRepo{{
			Name:         folderName(row.Path),
			RelativePath: ".",
			Repo:         domain.CloneURL(row.RepoOriginURL),
			GitStatus:    string(domain.GitStatusReady),
			SourcePath:   row.Path,
			Origin:       "project",
		}}, nil
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, row.ID)
	if err != nil {
		return nil, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load workspace repositories")
	}
	return workspaceReposFromRecords(row.Path, repos), nil
}

// AddRepo adds a repo from anywhere on disk to a project. The repo must pass
// the same checks as a workspace child. A project whose root Orchestrator
// does not own gets one first.
func (m *Service) AddRepo(ctx context.Context, id domain.ProjectID, in AddRepoInput) (Project, error) {
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	repo, err := m.prepareAddedRepo(ctx, row, in, time.Now())
	if err != nil {
		return Project{}, err
	}
	existing, err := m.store.ListWorkspaceRepos(ctx, row.ID)
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load workspace repositories")
	}
	if err := m.checkAddedRepoFits(ctx, row, existing, []domain.WorkspaceRepoRecord{repo}); err != nil {
		return Project{}, err
	}
	row, err = m.addRepos(ctx, row, existing, []domain.WorkspaceRepoRecord{repo})
	if err != nil {
		return Project{}, err
	}
	return m.projectWithRepos(ctx, row)
}

// UpdateRepo replaces one repo's own setup.
func (m *Service) UpdateRepo(ctx context.Context, id domain.ProjectID, name string, in UpdateRepoInput) (Project, error) {
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	if err := validateRepoSetup(in.Setup); err != nil {
		return Project{}, err
	}
	ok, err := m.store.UpdateWorkspaceRepoSetup(ctx, row.ID, name, in.Setup)
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_REPO_UPDATE_FAILED", "Failed to update the repo")
	}
	if !ok {
		return Project{}, apierr.NotFound("PROJECT_REPO_NOT_FOUND", "Unknown repo")
	}
	m.refreshProjectFiles(ctx, row)
	return m.projectWithRepos(ctx, row)
}

// RemoveRepo removes a repo added through the API. Scanned repos follow the
// root folder on disk and cannot be removed here. Live sessions keep their
// checkout until they end.
func (m *Service) RemoveRepo(ctx context.Context, id domain.ProjectID, name string) (Project, error) {
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, row.ID)
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load workspace repositories")
	}
	idx := slices.IndexFunc(repos, func(r domain.WorkspaceRepoRecord) bool { return r.Name == name })
	if idx < 0 {
		return Project{}, apierr.NotFound("PROJECT_REPO_NOT_FOUND", "Unknown repo")
	}
	repo := repos[idx]
	if repo.Origin.WithDefault() != domain.WorkspaceRepoOriginAdded {
		return Project{}, apierr.Conflict("PROJECT_REPO_SCANNED", "This repo was found in the project folder and follows that folder; remove it there instead", map[string]any{"name": name})
	}
	// A project that moved onto an owned root keeps its old root as a repo with
	// the old children under it. Removing that repo alone would strand them:
	// they stay checked out under it, and as scanned repos nothing removes them.
	prefix := filepath.ToSlash(repo.RelativePath) + "/"
	var nested []string
	for _, other := range repos {
		if strings.HasPrefix(filepath.ToSlash(other.RelativePath), prefix) {
			nested = append(nested, other.Name)
		}
	}
	if len(nested) > 0 {
		return Project{}, apierr.Conflict("PROJECT_REPO_HAS_NESTED_REPOS", "Other repos of this project sit inside this one, so it can't be removed on its own", map[string]any{
			"name":         name,
			"nested":       nested,
			"suggestedFix": "Keep this repo, or remove the project and add its repos again.",
		})
	}
	if row.RootManaged && !strings.Contains(repo.RelativePath, "/") {
		if err := m.commitRootIgnores(ctx, row.Path, nil, []string{domain.WorkspaceIgnorePattern(repo.RelativePath)}); err != nil {
			return Project{}, err
		}
	}
	if _, err := m.store.RemoveAddedWorkspaceRepo(ctx, row.ID, name); err != nil {
		return Project{}, apierr.Internal("PROJECT_REPO_REMOVE_FAILED", "Failed to remove the repo")
	}
	m.refreshProjectFiles(ctx, row)
	return m.projectWithRepos(ctx, row)
}

// addOwned is Add for a project with no folder of its own: Orchestrator makes
// its root. The name is required; the id derives from it unless given.
func (m *Service) addOwned(ctx context.Context, in AddInput) (Project, error) {
	name := ""
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	if name == "" {
		return Project{}, apierr.Invalid("PROJECT_NAME_REQUIRED", "A project made without a folder needs a name", nil)
	}
	if utf8.RuneCountInString(name) > maxDisplayNameLen {
		return Project{}, apierr.Invalid("DISPLAY_NAME_TOO_LONG", fmt.Sprintf("Display name must be %d characters or fewer", maxDisplayNameLen), nil)
	}
	m.addMu.Lock()
	defer m.addMu.Unlock()
	return m.addOwnedLocked(ctx, in, name)
}

// addSharedFolder makes a new orchestrator with the repos of a folder that
// existing already uses. A name taken from the folder gets a number when
// another orchestrator has it; a name the caller chose does not.
func (m *Service) addSharedFolder(ctx context.Context, in AddInput, path, name string, existing domain.ProjectRecord, activeProjects []domain.ProjectRecord) (Project, error) {
	var children []domain.WorkspaceRepoRecord
	if existing.Kind.WithDefault() == domain.ProjectKindWorkspace {
		var err error
		if children, err = m.store.ListWorkspaceRepos(ctx, existing.ID); err != nil {
			return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load workspace repositories")
		}
	}
	folderRepo := AddRepoInput{Path: path, Name: convertedRepoName(path, children), registered: true}
	if in.Config != nil && in.Config.DefaultBranch != "" {
		cfg := *in.Config
		folderRepo.defaultBranch, cfg.DefaultBranch = cfg.WorktreeBaseBranch(), ""
		in.Config = &cfg
	}
	in.Repos = []AddRepoInput{folderRepo}
	if existing.Kind.WithDefault() == domain.ProjectKindWorkspace {
		if resolveGitOriginURL(path) == "" {
			in.Repos = nil
		}
		for _, child := range children {
			in.Repos = append(in.Repos, AddRepoInput{Path: child.SourcePathUnder(existing.Path), Name: child.Name})
		}
	}
	if in.Name == nil {
		base := name
		for i := 2; orchestratorNameTaken(activeProjects, "", name) != nil; i++ {
			suffix := " " + strconv.Itoa(i)
			runes := []rune(base)
			name = string(runes[:min(len(runes), maxDisplayNameLen-len(suffix))]) + suffix
		}
	}
	return m.addOwnedLocked(ctx, in, name)
}

func (m *Service) addOwnedLocked(ctx context.Context, in AddInput, name string) (Project, error) {
	var id domain.ProjectID
	if in.ProjectID != nil {
		id = domain.ProjectID(strings.TrimSpace(*in.ProjectID))
		if err := validateProjectID(id); err != nil {
			return Project{}, err
		}
		if existing, ok, err := m.store.GetProject(ctx, string(id)); err != nil {
			return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
		} else if ok && existing.ArchivedAt.IsZero() {
			return Project{}, apierr.Conflict("ID_ALREADY_REGISTERED", "A project with this id is already registered", map[string]any{
				"existingProjectId":  existing.ID,
				"suggestedProjectId": string(m.suggestID(ctx, id)),
			})
		}
	} else {
		id = m.uniqueOwnedProjectID(ctx, name)
	}
	var cfg domain.ProjectConfig
	if in.Config != nil {
		if err := in.Config.Validate(); err != nil {
			return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
		}
		cfg = *in.Config
	}
	if err := m.routineIDsFree(ctx, string(id), cfg.Routines); err != nil {
		return Project{}, err
	}
	activeProjects, err := m.store.ListProjects(ctx)
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	// Only V2 makes a project without a folder, and its orchestrator goes by
	// the identity's name or else the project's: either way that name is
	// unique, as SetIdentity keeps it.
	orchestratorName := name
	if cfg.Identity != nil && strings.TrimSpace(cfg.Identity.Name) != "" {
		orchestratorName = strings.TrimSpace(cfg.Identity.Name)
	}
	if err := orchestratorNameTaken(activeProjects, string(id), orchestratorName); err != nil {
		return Project{}, err
	}
	allProjectsBefore, countErr := m.store.CountProjectsIncludingArchived(ctx)
	prior := priorProjects{none: countErr == nil && allProjectsBefore == 0, known: countErr == nil}
	if strings.TrimSpace(cfg.SessionPrefix) == "" {
		if prefix := uniqueSessionPrefix(string(id), append(slices.Clone(activeProjects), m.archivedProjects(ctx)...)); prefix != sessionPrefix(string(id)) {
			cfg.SessionPrefix = prefix
		}
	}
	p, err := m.createOwnedProject(ctx, in, id, name, cfg)
	if err != nil {
		return Project{}, err
	}
	if row, ok, err := m.store.GetProject(ctx, string(id)); err == nil && ok {
		m.emitProjectAdded(ctx, row, len(activeProjects) == 0, prior)
	}
	return p, nil
}

// createOwnedProject registers a project whose root Orchestrator creates under
// its data dir, with zero or more repos.
func (m *Service) createOwnedProject(ctx context.Context, in AddInput, id domain.ProjectID, name string, cfg domain.ProjectConfig) (Project, error) {
	if m.dataDir == "" {
		return Project{}, apierr.Internal("PROJECT_ROOT_UNAVAILABLE", "Orchestrator has no data folder to create the project root in")
	}
	now := time.Now()
	row := domain.ProjectRecord{
		ID:           string(id),
		DisplayName:  name,
		RegisteredAt: now,
		Kind:         domain.ProjectKindWorkspace,
		RootManaged:  true,
		Config:       cfg,
	}
	// Only V2 makes a project without a folder: its orchestrator has no V1
	// history, so its conversation needs no "V1 → V2" marker.
	identity := domain.OrchestratorIdentity{}
	if row.Config.Identity != nil {
		identity = *row.Config.Identity
	}
	identity.V2Marked = true
	if identity.ObjectiveTemplate != "" {
		rules, ok := domain.OrchestratorObjectiveTemplateRules(identity.ObjectiveTemplate)
		// A ready objective that does not come set up yet starts like one the user wrote.
		if !ok || strings.TrimSpace(identity.Objective) == "" {
			identity.ObjectiveTemplate = ""
		} else if identity.ObjectiveRules == "" {
			identity.ObjectiveRules = rules
			identity.PRWatch = domain.OrchestratorObjectiveTemplateNeedsPRWatch(identity.ObjectiveTemplate)
		}
	}
	if identity.SetUp {
		row.Config.SeedObjectiveRoutines(identity.ObjectiveTemplate, now)
	}
	row.Config.Identity = &identity
	repos := make([]domain.WorkspaceRepoRecord, 0, len(in.Repos))
	for _, input := range in.Repos {
		repo, err := m.prepareAddedRepo(ctx, row, input, now)
		if err != nil {
			return Project{}, err
		}
		if err := m.checkAddedRepoFits(ctx, row, repos, []domain.WorkspaceRepoRecord{repo}); err != nil {
			return Project{}, err
		}
		repos = append(repos, repo)
	}
	if len(repos) > 0 {
		row.RepoOriginURL = repos[0].RepoOriginURL
	}
	root, err := m.buildOwnedRoot(ctx, id, repos)
	if err != nil {
		return Project{}, err
	}
	row.Path = root
	if row.Config.MissingRoleAgent() {
		row.Config.FillRoleAgents(m.PreferredAgent(ctx))
	}
	if err := m.store.UpsertWorkspaceProject(ctx, row, repos); err != nil {
		_ = os.RemoveAll(root)
		return Project{}, configWriteError(err, "PROJECT_ADD_FAILED", "Failed to register project")
	}
	// Only V2 makes a project without a folder: its orchestrator's first use.
	m.ensureOrchestratorID(ctx, row.ID)
	m.writeRootReposFile(row, repos)
	return m.projectWithRepos(ctx, row)
}

// RepairOwnedRoot recreates an owned root that is missing on disk from the
// project's repo rows. It holds nothing else, so nothing is lost.
func (m *Service) RepairOwnedRoot(ctx context.Context, id domain.ProjectID) error {
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, err := m.activeProject(ctx, id)
	if err != nil {
		return err
	}
	if !row.RootManaged {
		return nil
	}
	if exists, err := folderExists(row.Path); err != nil || exists {
		return err
	}
	repos, err := m.store.ListWorkspaceRepos(ctx, row.ID)
	if err != nil {
		return apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load workspace repositories")
	}
	root, err := m.buildOwnedRootAt(ctx, row.Path, topLevelRepos(repos))
	if err != nil {
		return err
	}
	m.writeRootReposFile(domain.ProjectRecord{ID: row.ID, DisplayName: row.DisplayName, Path: root}, repos)
	return nil
}

func (m *Service) activeProject(ctx context.Context, id domain.ProjectID) (domain.ProjectRecord, error) {
	if err := validateProjectID(id); err != nil {
		return domain.ProjectRecord{}, err
	}
	row, ok, err := m.store.GetProject(ctx, string(id))
	if err != nil {
		return domain.ProjectRecord{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return domain.ProjectRecord{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	return row, nil
}

func (m *Service) projectWithRepos(ctx context.Context, row domain.ProjectRecord) (Project, error) {
	result, err := m.Get(ctx, domain.ProjectID(row.ID))
	if err != nil {
		return Project{}, err
	}
	if result.Project == nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	return *result.Project, nil
}

// prepareAddedRepo checks a repo the user asked to add on its own: V1's child
// checks, then its name.
func (m *Service) prepareAddedRepo(ctx context.Context, row domain.ProjectRecord, in AddRepoInput, at time.Time) (domain.WorkspaceRepoRecord, error) {
	if row.Kind.WithDefault() == domain.ProjectKindScratch {
		return domain.WorkspaceRepoRecord{}, apierr.Conflict("PROJECT_KIND_UNSUPPORTED", "Repos cannot be added to a scratch project", nil)
	}
	path, err := normalizePath(in.Path)
	if err != nil {
		return domain.WorkspaceRepoRecord{}, err
	}
	if exists, err := folderExists(path); err != nil || !exists {
		return domain.WorkspaceRepoRecord{}, apierr.Invalid("REPO_PATH_MISSING", "No folder exists at this path", map[string]any{"path": path})
	}
	if err := validateWorkspaceChild(ctx, path, true, in.registered && hasSeparateGitDir(ctx, path)); err != nil {
		return domain.WorkspaceRepoRecord{}, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = folderName(path)
	}
	if err := domain.ValidateWorkspaceRepoName(name); err != nil {
		return domain.WorkspaceRepoRecord{}, apierr.Invalid("INVALID_REPO_NAME", err.Error(), map[string]any{
			"name":         name,
			"suggestedFix": "Pass a name made of letters, digits, '.', '_' or '-'.",
		})
	}
	var setup domain.WorkspaceRepoSetup
	if in.Setup != nil {
		if err := validateRepoSetup(*in.Setup); err != nil {
			return domain.WorkspaceRepoRecord{}, err
		}
		setup = *in.Setup
	}
	defaultBranch := in.defaultBranch
	if defaultBranch == "" {
		defaultBranch = resolveWorkspaceChildDefaultBranch(ctx, path)
	}
	return domain.WorkspaceRepoRecord{
		ProjectID:     domain.ProjectID(row.ID),
		Name:          name,
		RelativePath:  name,
		SourcePath:    path,
		RepoOriginURL: resolveGitOriginURL(path),
		DefaultBranch: defaultBranch,
		RegisteredAt:  at,
		GitStatus:     domain.GitStatusReady,
		Setup:         setup,
		Origin:        domain.WorkspaceRepoOriginAdded,
	}, nil
}

func validateRepoSetup(setup domain.WorkspaceRepoSetup) error {
	cfg := domain.ProjectConfig{Env: setup.Env, Symlinks: setup.Symlinks, PostCreate: setup.PostCreate, PreRemove: setup.PreRemove}
	if err := cfg.Validate(); err != nil {
		return apierr.Invalid("INVALID_REPO_SETUP", err.Error(), nil)
	}
	return nil
}

// checkAddedRepoFits refuses a repo that clashes with the project's repos as
// they will be once its root is owned: by name, by folder or by origin.
func (m *Service) checkAddedRepoFits(ctx context.Context, row domain.ProjectRecord, existing, added []domain.WorkspaceRepoRecord) error {
	inPlace := ownsRootInPlace(row)
	current := existing
	if !row.RootManaged && !inPlace && row.Path != "" {
		current = convertedRepos(row, existing)
	}
	for _, repo := range added {
		for _, other := range current {
			if strings.EqualFold(other.Name, repo.Name) || strings.EqualFold(topLevelName(other.RelativePath), repo.Name) {
				return apierr.Conflict("PROJECT_REPO_NAME_TAKEN", "Another repo in this project already uses this name", map[string]any{
					"name":         repo.Name,
					"suggestedFix": "Pass a different name for the repo.",
				})
			}
			if samePath(other.SourcePathUnder(row.Path), repo.SourcePath) {
				return apierr.Conflict("PROJECT_REPO_ALREADY_ADDED", "This repo is already in the project", map[string]any{"name": other.Name})
			}
			if repo.RepoOriginURL != "" && sameOrigin(other.RepoOriginURL, repo.RepoOriginURL) {
				return apierr.Conflict("PROJECT_REPO_ORIGIN_TAKEN", "Another repo in this project has the same origin; pull requests could not tell them apart", map[string]any{"name": other.Name})
			}
		}
		if row.Path != "" && samePath(row.Path, repo.SourcePath) && row.RootManaged {
			return apierr.Conflict("PROJECT_REPO_ALREADY_ADDED", "This folder is the project's own root", nil)
		}
		if (row.RootManaged || inPlace) && row.Path != "" && rootTracks(ctx, row.Path, repo.Name) {
			return apierr.Conflict("PROJECT_REPO_NAME_TAKEN", "The project root already has a file or folder with this name", map[string]any{
				"name":         repo.Name,
				"suggestedFix": "Pass a different name for the repo.",
			})
		}
		current = append(current, repo)
	}
	return nil
}

// addRepos stores added repos, making the project's root an owned one first
// when it is not.
func (m *Service) addRepos(ctx context.Context, row domain.ProjectRecord, existing, added []domain.WorkspaceRepoRecord) (domain.ProjectRecord, error) {
	switch {
	case row.RootManaged:
		if err := m.ensureOwnedRootOnDisk(ctx, row, existing); err != nil {
			return row, err
		}
		if err := m.commitRootIgnores(ctx, row.Path, append(workspaceIgnoreEntries(repoNames(added)), reposFileIgnore), nil); err != nil {
			return row, err
		}
		for _, repo := range added {
			if err := m.store.AddWorkspaceRepo(ctx, row.ID, repo); err != nil {
				return row, apierr.Internal("PROJECT_REPO_ADD_FAILED", "Failed to add the repo")
			}
		}
	case ownsRootInPlace(row):
		// V1 git-inited this root itself, so Orchestrator owns it in place. A
		// REPOS.md already there is the user's, and owning the root would
		// overwrite it.
		if _, err := os.Lstat(filepath.Join(row.Path, domain.ProjectReposFileName)); err == nil {
			return row, apierr.Conflict("PROJECT_ROOT_FILE_TAKEN", "The project folder already has a "+domain.ProjectReposFileName+", which Orchestrator writes in a folder it owns", map[string]any{
				"path":         filepath.Join(row.Path, domain.ProjectReposFileName),
				"suggestedFix": "Rename or move that file, then add the repo again.",
			})
		}
		if err := m.commitRootIgnores(ctx, row.Path, append(workspaceIgnoreEntries(repoNames(added)), reposFileIgnore), nil); err != nil {
			return row, err
		}
		if err := m.store.OwnProjectRoot(ctx, domain.OwnedRootChange{
			ProjectID:   row.ID,
			Path:        row.Path,
			PriorLayout: domain.SessionWorkspaceLayoutNested,
			Repos:       append(slices.Clone(existing), added...),
		}); err != nil {
			m.logger.Warn("project: own root in place", "projectID", row.ID, "error", err)
			return row, apierr.Internal("PROJECT_REPO_ADD_FAILED", "Failed to add the repo")
		}
		row.RootManaged = true
	default:
		if exists, _ := folderExists(row.Path); !exists {
			return row, apierr.Invalid("PROJECT_PATH_MISSING", "The project folder is missing on disk", map[string]any{"path": row.Path})
		}
		converted := convertedRepos(row, existing)
		repos := slices.Concat(converted, added)
		root, err := m.buildOwnedRoot(ctx, domain.ProjectID(row.ID), repos)
		if err != nil {
			return row, err
		}
		if err := m.store.OwnProjectRoot(ctx, domain.OwnedRootChange{
			ProjectID:   row.ID,
			Path:        root,
			PriorLayout: row.Kind.WorkspaceLayout(),
			SetupRepo:   converted[0].Name,
			Repos:       repos,
		}); err != nil {
			m.logger.Warn("project: move onto owned root", "projectID", row.ID, "error", err)
			_ = os.RemoveAll(root)
			return row, configWriteError(err, "PROJECT_REPO_ADD_FAILED", "Failed to move the project onto its own root")
		}
		if fresh, err := m.activeProject(ctx, domain.ProjectID(row.ID)); err == nil {
			row = fresh
		} else {
			row.Path, row.Kind, row.RootManaged = root, domain.ProjectKindWorkspace, true
		}
	}
	m.refreshProjectFiles(ctx, row)
	return row, nil
}

// convertedRepos is the repo list a project has once its own folder becomes a
// child of an owned root: the old root as an added repo, which the setup that
// used to run in it moves onto, and its scanned children one level down.
func convertedRepos(row domain.ProjectRecord, existing []domain.WorkspaceRepoRecord) []domain.WorkspaceRepoRecord {
	rootName := convertedRepoName(row.Path, existing)
	// Setup and default branch are filled in by the store from the config
	// current when the change is written (OwnedRootChange.SetupRepo).
	original := domain.WorkspaceRepoRecord{
		ProjectID:     domain.ProjectID(row.ID),
		Name:          rootName,
		RelativePath:  rootName,
		SourcePath:    row.Path,
		RepoOriginURL: row.RepoOriginURL,
		RegisteredAt:  row.RegisteredAt,
		GitStatus:     domain.GitStatusReady,
		Origin:        domain.WorkspaceRepoOriginAdded,
	}
	repos := make([]domain.WorkspaceRepoRecord, 0, 1+len(existing))
	repos = append(repos, original)
	for _, child := range existing {
		child.SourcePath = child.SourcePathUnder(row.Path)
		child.RelativePath = rootName + "/" + child.RelativePath
		repos = append(repos, child)
	}
	return repos
}

// ownsRootInPlace reports a workspace whose root V1 git-inited itself (it has
// no remote), so Orchestrator can own it where it is.
func ownsRootInPlace(row domain.ProjectRecord) bool {
	return !row.RootManaged && row.Kind.WithDefault() == domain.ProjectKindWorkspace && isGitRepo(row.Path) && resolveGitOriginURL(row.Path) == ""
}

// convertedRepoName is the folder a project's own repo takes once it becomes
// a child of an owned root: its folder's name, made valid when that name is
// reserved (such as __root__) or has characters a repo name cannot, and
// suffixed when one of the project's repos already has it.
func convertedRepoName(path string, existing []domain.WorkspaceRepoRecord) string {
	name := folderName(path)
	if domain.ValidateWorkspaceRepoName(name) != nil {
		name = string(defaultProjectID(name))
		if domain.ValidateWorkspaceRepoName(name) != nil {
			name = "repo"
		}
	}
	taken := func(candidate string) bool {
		return slices.ContainsFunc(existing, func(repo domain.WorkspaceRepoRecord) bool { return strings.EqualFold(repo.Name, candidate) })
	}
	if !taken(name) {
		return name
	}
	for i := 2; ; i++ {
		if candidate := fmt.Sprintf("%s-%d", name, i); !taken(candidate) {
			return candidate
		}
	}
}

// buildOwnedRoot creates and git-inits a project's owned root in a temporary
// folder, then moves it into place, so a failure leaves nothing half made.
func (m *Service) buildOwnedRoot(ctx context.Context, id domain.ProjectID, repos []domain.WorkspaceRepoRecord) (string, error) {
	if m.dataDir == "" {
		return "", apierr.Internal("PROJECT_ROOT_UNAVAILABLE", "Orchestrator has no data folder to create the project root in")
	}
	return m.buildOwnedRootAt(ctx, domain.OwnedProjectRoot(m.dataDir, id), topLevelRepos(repos))
}

func (m *Service) buildOwnedRootAt(ctx context.Context, root string, names []string) (string, error) {
	parent := filepath.Dir(root)
	if err := os.MkdirAll(parent, 0o750); err != nil {
		return "", apierr.Internal("PROJECT_ROOT_CREATE_FAILED", "Failed to create the project root")
	}
	tmp, err := os.MkdirTemp(parent, "."+filepath.Base(root)+"-")
	if err != nil {
		return "", apierr.Internal("PROJECT_ROOT_CREATE_FAILED", "Failed to create the project root")
	}
	ignores := append(workspaceIgnoreEntries(names), reposFileIgnore)
	if err := initWorkspaceParent(ctx, tmp, append(ignores, workspaceRootIgnoreDenylist...)); err != nil {
		_ = os.RemoveAll(tmp)
		return "", err
	}
	// Only a folder an earlier attempt or an archived project left, holding
	// nothing but Orchestrator's own files, is replaced. Anything else there,
	// such as another project's checkout, is refused untouched.
	if err := m.clearLeftoverOwnedRoot(ctx, root); err != nil {
		_ = os.RemoveAll(tmp)
		return "", err
	}
	// Rename never replaces a folder with something in it, so one that appears
	// after the check above makes this fail instead of being overwritten.
	if err := os.Rename(tmp, root); err != nil {
		_ = os.RemoveAll(tmp)
		if exists, _ := folderExists(root); exists {
			return "", ownedRootTaken(root)
		}
		return "", apierr.Internal("PROJECT_ROOT_CREATE_FAILED", "Failed to create the project root")
	}
	return root, nil
}

// ownedRootFiles are the only entries Orchestrator puts in an owned root.
var ownedRootFiles = map[string]bool{
	".git": true, ".gitignore": true,
	domain.ProjectReposFileName: true, domain.ProjectObjectiveFileName: true,
}

// clearLeftoverOwnedRoot removes root when it is a leftover owned root: no
// active project uses it and it holds only Orchestrator's own files. It
// refuses any other folder there.
func (m *Service) clearLeftoverOwnedRoot(ctx context.Context, root string) error {
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return apierr.Internal("PROJECT_ROOT_CREATE_FAILED", "Failed to inspect the project root's folder")
	}
	for _, entry := range entries {
		if !ownedRootFiles[entry.Name()] {
			return ownedRootTaken(root)
		}
	}
	projects, err := m.store.ListProjects(ctx)
	if err != nil {
		return apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load projects")
	}
	for _, project := range projects {
		if project.Path != "" && samePathOnDisk(project.Path, root) {
			return ownedRootTaken(root)
		}
	}
	if err := os.RemoveAll(root); err != nil {
		return apierr.Internal("PROJECT_ROOT_CREATE_FAILED", "Failed to replace the old project root")
	}
	return nil
}

func ownedRootTaken(root string) error {
	return apierr.Conflict("PROJECT_ROOT_TAKEN", "Something else is already in the folder this project's root would use", map[string]any{
		"path":         root,
		"suggestedFix": "Choose another project id, or move that folder.",
	})
}

func samePathOnDisk(a, b string) bool {
	clean := func(p string) string {
		if resolved, err := filepath.EvalSymlinks(p); err == nil {
			return filepath.Clean(resolved)
		}
		return filepath.Clean(p)
	}
	return clean(a) == clean(b)
}

func (m *Service) ensureOwnedRootOnDisk(ctx context.Context, row domain.ProjectRecord, repos []domain.WorkspaceRepoRecord) error {
	exists, err := folderExists(row.Path)
	if err != nil || exists {
		return err
	}
	_, err = m.buildOwnedRootAt(ctx, row.Path, topLevelRepos(repos))
	return err
}

// commitRootIgnores adds and removes .gitignore entries in an owned root and
// commits the result. An owned root never has a remote, so new sessions branch
// from this commit.
func (m *Service) commitRootIgnores(ctx context.Context, root string, add, remove []string) error {
	if resolveGitOriginURL(root) != "" {
		return apierr.Conflict("PROJECT_ROOT_HAS_REMOTE", "The project root has a remote, so Orchestrator will not commit to it", map[string]any{
			"path":         root,
			"suggestedFix": "Remove the remote from the project root folder.",
		})
	}
	changed, err := ensureWorkspaceGitignore(root, add)
	if err != nil {
		return apierr.Invalid("WORKSPACE_PARENT_GITIGNORE_FAILED", "Failed to update workspace parent .gitignore", map[string]any{"error": err.Error()})
	}
	removed, err := removeWorkspaceGitignore(root, remove)
	if err != nil {
		return apierr.Invalid("WORKSPACE_PARENT_GITIGNORE_FAILED", "Failed to update workspace parent .gitignore", map[string]any{"error": err.Error()})
	}
	if !changed && !removed {
		// The file may already say what is asked because an earlier attempt
		// wrote it and then failed to commit; finish that commit. A file that
		// matches HEAD needs nothing.
		pending, err := gitOutput(ctx, root, "status", "--porcelain", "--", ".gitignore")
		if err != nil {
			return apierr.Invalid("WORKSPACE_PARENT_GITIGNORE_FAILED", "Failed to read workspace parent .gitignore status", map[string]any{"error": err.Error()})
		}
		if strings.TrimSpace(pending) == "" {
			return nil
		}
	}
	if _, err := gitOutput(ctx, root, "add", ".gitignore"); err != nil {
		return apierr.Invalid("WORKSPACE_PARENT_GITIGNORE_FAILED", "Failed to stage workspace parent .gitignore", map[string]any{"error": err.Error()})
	}
	if _, err := gitOutput(ctx, root, commitArgs(ctx, root, gitOutput, "-m", workspaceIgnoresCommitMessage, "--", ".gitignore")...); err != nil {
		return apierr.Invalid("WORKSPACE_PARENT_COMMIT_FAILED", "Failed to commit workspace parent .gitignore", map[string]any{"error": err.Error()})
	}
	return nil
}

// removeWorkspaceGitignore drops each entry from the parent's .gitignore.
func removeWorkspaceGitignore(parent string, entries []string) (bool, error) {
	if len(entries) == 0 {
		return false, nil
	}
	path := filepath.Join(parent, ".gitignore")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	drop := map[string]bool{}
	for _, entry := range entries {
		drop[entry] = true
	}
	var kept []string
	changed := false
	for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		if drop[strings.TrimSpace(line)] {
			changed = true
			continue
		}
		kept = append(kept, line)
	}
	if !changed {
		return false, nil
	}
	content := strings.Join(kept, "\n")
	if content != "" {
		content += "\n"
	}
	return true, os.WriteFile(path, []byte(content), 0o600)
}

func rootTracks(ctx context.Context, root, name string) bool {
	out, err := gitOutput(ctx, root, "ls-files", "--", name)
	return err == nil && strings.TrimSpace(out) != ""
}

// refreshProjectFiles rewrites REPOS.md in an owned root and asks the session
// side to rewrite it in live orchestrator folders.
func (m *Service) refreshProjectFiles(ctx context.Context, row domain.ProjectRecord) {
	if row.RootManaged {
		excludeReposFile(ctx, row.Path)
		repos, err := m.store.ListWorkspaceRepos(ctx, row.ID)
		if err == nil {
			m.writeRootReposFile(row, repos)
		}
	}
	if m.projectFiles != nil {
		if err := m.projectFiles.WriteProjectFiles(ctx, domain.ProjectID(row.ID)); err != nil {
			m.logger.Warn("project: rewrite orchestrator files", "projectID", row.ID, "error", err)
		}
	}
}

// excludeReposFile lists REPOS.md in the owned root's shared info/exclude.
// The root's .gitignore lists it too, but only from the commit that made the
// root owned on: a session checked out before that, on a branch without it,
// would show the file Orchestrator writes there as untracked. Every worktree
// of the root reads the one info/exclude, whatever its branch.
func excludeReposFile(ctx context.Context, root string) {
	common, err := gitOutput(ctx, root, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return
	}
	info := filepath.Join(strings.TrimSpace(common), "info")
	path := filepath.Join(info, "exclude")
	existing, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return
	}
	for _, line := range strings.Split(string(existing), "\n") {
		if strings.TrimSpace(line) == reposFileIgnore {
			return
		}
	}
	if err := os.MkdirAll(info, 0o750); err != nil {
		return
	}
	text := string(existing)
	if text != "" && !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	_ = os.WriteFile(path, []byte(text+reposFileIgnore+"\n"), 0o600)
}

func (m *Service) writeRootReposFile(row domain.ProjectRecord, repos []domain.WorkspaceRepoRecord) {
	text := domain.ProjectReposFileText(projectDisplayName(row), repos)
	if err := os.WriteFile(filepath.Join(row.Path, domain.ProjectReposFileName), []byte(text), 0o600); err != nil {
		m.logger.Warn("project: write REPOS.md", "projectID", row.ID, "error", err)
	}
}

func topLevelRepos(repos []domain.WorkspaceRepoRecord) []string {
	var names []string
	for _, repo := range repos {
		name := topLevelName(repo.RelativePath)
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	return names
}

func topLevelName(rel string) string {
	first, _, _ := strings.Cut(filepath.ToSlash(rel), "/")
	return first
}

func repoNames(repos []domain.WorkspaceRepoRecord) []string {
	names := make([]string, 0, len(repos))
	for _, repo := range repos {
		names = append(names, repo.Name)
	}
	return names
}

func folderName(path string) string {
	return filepath.Base(filepath.Clean(path))
}

// sameOrigin compares two remote URLs ignoring a trailing ".git", a trailing
// slash and case.
func sameOrigin(a, b string) bool {
	norm := func(s string) string {
		s = strings.TrimSuffix(strings.TrimSuffix(strings.TrimSpace(s), "/"), ".git")
		return strings.ToLower(s)
	}
	return a != "" && b != "" && norm(a) == norm(b)
}

// uniqueOwnedProjectID picks an id for a project made from a name alone.
func (m *Service) uniqueOwnedProjectID(ctx context.Context, name string) domain.ProjectID {
	base := defaultProjectID(name)
	if validateProjectID(base) != nil {
		base = "project"
	}
	if _, ok, _ := m.store.GetProject(ctx, string(base)); !ok {
		return base
	}
	for i := 2; ; i++ {
		candidate := domain.ProjectID(fmt.Sprintf("%s-%s", base, strconv.Itoa(i)))
		if _, ok, _ := m.store.GetProject(ctx, string(candidate)); !ok {
			return candidate
		}
	}
}
