package project

import (
	"cmp"
	"context"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"golang.org/x/text/unicode/norm"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitdefault"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/reqid"
)

// Manager is the controller-facing contract for the /api/v1/projects surface.
type Manager interface {
	// List returns every registered project, including degraded entries
	// (those whose config failed to load but whose registry entry survives).
	List(ctx context.Context) ([]Summary, error)

	// Get returns one project, discriminating ok vs degraded via GetResult.
	Get(ctx context.Context, id domain.ProjectID) (GetResult, error)

	// DefaultAgents returns what the project's next worker, orchestrator and
	// review run on, with inherited values filled in.
	DefaultAgents(ctx context.Context, id domain.ProjectID) (domain.DefaultAgents, error)

	// Add registers a new project from a git repository path.
	Add(ctx context.Context, in AddInput) (Project, error)

	// Clone checks out a remote git repository and registers the resulting
	// local repository as a project.
	Clone(ctx context.Context, in CloneInput) (Project, error)
	PrepareClone(ctx context.Context, in CloneInput) (ClonePreparationResult, error)
	// PrepareCloneWithProgress is PrepareClone that reports each git step
	// through onProgress as the clone reaches it.
	PrepareCloneWithProgress(ctx context.Context, in CloneInput, onProgress func(CloneProgress)) (ClonePreparationResult, error)
	CheckCloneDestination(ctx context.Context, in CloneInput) (CloneDestination, error)
	CleanupPreparedClone(ctx context.Context, in ClonePreparationCleanupInput) error

	// InitializeRepository prepares a selected folder for project registration.
	InitializeRepository(ctx context.Context, in InitializeRepositoryInput) (InitializeRepositoryResult, error)

	// UpdateSettings atomically replaces a project's user-facing display name
	// and per-project config, returning the updated read-model.
	UpdateSettings(ctx context.Context, id domain.ProjectID, in UpdateSettingsInput) (Project, error)
	SetPermissions(ctx context.Context, id domain.ProjectID, in SetPermissionsInput) (Project, error)
	SetReviews(ctx context.Context, id domain.ProjectID, in SetReviewsInput) (Project, error)
	// ForgetPermissions clears the remembered policy, so new sessions use the agent's own default.
	ForgetPermissions(ctx context.Context, id domain.ProjectID) (Project, error)
	// SetInstructions atomically updates standing worker and/or orchestrator
	// instructions without modifying any other stored project config field.
	SetInstructions(ctx context.Context, id domain.ProjectID, in SetInstructionsInput) (Project, error)

	// SetConfig replaces a project's per-project config, returning the updated
	// read-model.
	SetConfig(ctx context.Context, id domain.ProjectID, in SetConfigInput) (Project, error)

	// Remove unregisters a project, stopping its sessions and reclaiming
	// managed workspaces.
	Remove(ctx context.Context, id domain.ProjectID) (RemoveResult, error)
	// ListRepos, AddRepo, UpdateRepo and RemoveRepo manage the repos of a
	// project in either Orchestrator mode.
	ListRepos(ctx context.Context, id domain.ProjectID) ([]WorkspaceRepo, error)
	AddRepo(ctx context.Context, id domain.ProjectID, in AddRepoInput) (Project, error)
	UpdateRepo(ctx context.Context, id domain.ProjectID, name string, in UpdateRepoInput) (Project, error)
	RemoveRepo(ctx context.Context, id domain.ProjectID, name string) (Project, error)
	// SetBot edits a project's V2 identity: name, color, objective and
	// whether the user has seen the "Name your bot" card.
	SetIdentity(ctx context.Context, id domain.ProjectID, in SetIdentityInput) (Project, error)
}

// SessionTeardowner is the narrow session-service surface project removal
// needs: stop live project sessions and reclaim managed terminal workspaces.
type SessionTeardowner interface {
	TeardownProject(ctx context.Context, project domain.ProjectID) error
}

// autoSpawnPauser is the session service's view of paused automatic starts.
// Optional, so focused fakes need not implement it.
type autoSpawnPauser interface {
	AutoSpawnPauses(ctx context.Context, project domain.ProjectRecord) []domain.AutoSpawnPause
}

// Service implements project registration and lookup use-cases for controllers.
type Service struct {
	store          Store
	sessions       SessionTeardowner
	clock          func() time.Time
	telemetry      ports.EventSink
	milestones     ports.InstallMilestones
	defaultHarness domain.AgentHarness
	preferredAgent func(context.Context) domain.AgentHarness
	logger         *slog.Logger
	githubRepos    ports.GitHubRepositoryResolver
	dataDir        string
	projectFiles   FilesWriter
	greeter        OrchestratorGreeter
	// objectiveChanged has the health loop look for orchestrators to tell of a new objective.
	objectiveChanged atomic.Pointer[func()]
	supportsChat     func(domain.AgentHarness) bool
	mode             func(context.Context) (domain.OrchestratorMode, error)
	defaultAgents    DefaultAgentsResolver
	session          func(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	// addMu serialises the whole body of Add. Workspace registration performs
	// filesystem mutations (git init, .gitignore writes, commits) that are not
	// covered by the store's own writeMu, so path/id conflict checks plus the
	// subsequent mutation must be atomic from the perspective of concurrent callers.
	addMu           sync.Mutex
	workspaceClones sync.Map // *workspaceClone by folder
}

const maxDisplayNameLen = 100

var _ Manager = (*Service)(nil)

// OrchestratorGreeter has a running orchestrator open its chat.
type OrchestratorGreeter interface {
	GreetSetUpOrchestrator(ctx context.Context, id domain.ProjectID)
}

// Deps captures optional collaborators for project use-cases.
type Deps struct {
	// DefaultHarness is the daemon's configured default agent (AO_AGENT).
	// When empty, the service falls back to config.DefaultAgent.
	DefaultHarness domain.AgentHarness
	// PreferredAgent ranks this machine's agents the way the desktop does
	// (installed and signed in first, then AO's priority) and returns the top
	// one, or "" when AO has found no launchable agent installed. A new project
	// gets it for any role it names no agent for; when it returns "", those
	// roles stay empty so session start can fill them once an agent is
	// installed. Left nil, DefaultHarness is used.
	PreferredAgent func(context.Context) domain.AgentHarness
	Store          Store
	Sessions       SessionTeardowner
	Clock          func() time.Time
	Telemetry      ports.EventSink
	// Milestones durably records the install's first added project, so
	// ao.projects.created carries first_for_install. Left nil, it is omitted.
	Milestones ports.InstallMilestones
	// Logger receives structured logs. Left nil, the service falls back to
	// slog.Default, keeping service-focused tests logger-free.
	Logger *slog.Logger
	// GitHubRepos resolves a github.com origin to its current owner/name so
	// Get can report CanonicalRepo after a rename. Left nil, it is omitted.
	GitHubRepos ports.GitHubRepositoryResolver
	// DataDir is where Orchestrator creates the roots it owns
	// (<DataDir>/projects/<id>). Left empty, owned roots cannot be made.
	DataDir string
	// ProjectFiles rewrites REPOS.md and OBJECTIVE.md in a project's live
	// orchestrator folders. Left nil, only the owned root's copy is written.
	ProjectFiles FilesWriter
	// Greeter greets for an orchestrator once its first-open setup is done. Left nil, none does.
	Greeter OrchestratorGreeter
	// SupportsChat reports whether an agent has a Chat driver, so a project
	// whose orchestrator agent has none is not shown as an Orchestrator V2
	// orchestrator. Left nil, every agent counts as supported.
	SupportsChat func(domain.AgentHarness) bool
	// OrchestratorMode is the V1/V2 setting; left nil, it is V1.
	OrchestratorMode func(context.Context) (domain.OrchestratorMode, error)
	// DefaultAgents resolves and checks what a project's roles run on. Left
	// nil, nothing is checked and DefaultAgents is unavailable.
	DefaultAgents DefaultAgentsResolver
	// Session reads a calling session, so only a project's own orchestrator
	// changes its default agents. Left nil, any session may.
	Session func(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
}

// New returns a project service backed by the given durable store.
func New(store Store) *Service {
	return NewWithDeps(Deps{Store: store})
}

// NewWithDeps returns a project service with optional teardown dependencies.
func NewWithDeps(d Deps) *Service {
	defaultHarness := d.DefaultHarness
	if defaultHarness == "" {
		defaultHarness = domain.AgentHarness(config.DefaultAgent)
	}
	s := &Service{
		store:          d.Store,
		sessions:       d.Sessions,
		clock:          d.Clock,
		telemetry:      d.Telemetry,
		milestones:     d.Milestones,
		defaultHarness: defaultHarness,
		preferredAgent: d.PreferredAgent,
		logger:         d.Logger,
		githubRepos:    d.GitHubRepos,
		dataDir:        d.DataDir,
		supportsChat:   d.SupportsChat,
		projectFiles:   d.ProjectFiles,
		greeter:        d.Greeter,
		mode:           d.OrchestratorMode,
		defaultAgents:  d.DefaultAgents,
		session:        d.Session,
	}
	if s.clock == nil {
		s.clock = time.Now
	}
	if s.logger == nil {
		s.logger = slog.Default()
	}
	return s
}

// List returns every active registered project.
func (m *Service) List(ctx context.Context) ([]Summary, error) {
	projects, err := m.store.ListProjects(ctx)
	if err != nil {
		return nil, apierr.Internal("PROJECTS_LIST_FAILED", "Failed to load projects")
	}
	out := make([]Summary, 0, len(projects))
	views := m.identities(projects)
	renames, _ := m.store.ListRepositoryRenames(ctx)
	for _, row := range projects {
		folderMissing := false
		exists, err := folderExists(row.Path)
		if err != nil {
			m.logger.Warn("project: stat failed", "path", row.Path, "error", err)
		} else {
			folderMissing = !exists
		}
		key := summaryRepoKey(row)
		out = append(out, Summary{
			ID:                domain.ProjectID(row.ID),
			Name:              projectDisplayName(row),
			Path:              row.Path,
			Kind:              row.Kind.WithDefault(),
			SessionPrefix:     resolveSessionPrefix(row),
			OrchestratorAgent: row.Config.Orchestrator.Harness,
			FolderMissing:     folderMissing,
			Repo:              domain.CloneURL(row.RepoOriginURL),
			RepoKey:           key,
			CurrentRepoKey:    domain.CurrentRepoKey(key, renames),
			IntakeMovePending: row.Config.TrackerIntake.MoveHostID != "" && !row.Config.TrackerIntake.Enabled,
			RootManaged:       row.RootManaged,
		})
		if view, ok := views[row.ID]; ok {
			out[len(out)-1].Identity = &view
		}
		if pauser, ok := m.sessions.(autoSpawnPauser); ok {
			out[len(out)-1].AutoSpawnPauses = pauser.AutoSpawnPauses(ctx, row)
		}
	}
	return out, nil
}

func summaryRepoKey(row domain.ProjectRecord) string {
	if row.Kind.WithDefault() != domain.ProjectKindSingleRepo || row.RepoOriginURL == "" {
		return ""
	}
	return domain.TransferRepoKey(row.RepoOriginURL)
}

// Get returns one active project by id.
func (m *Service) Get(ctx context.Context, id domain.ProjectID) (GetResult, error) {
	if err := validateProjectID(id); err != nil {
		return GetResult{}, err
	}
	row, ok, err := m.store.GetProject(ctx, string(id))
	if err != nil {
		return GetResult{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return GetResult{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	p := m.projectFromRow(ctx, row)
	if row.Kind.WithDefault() == domain.ProjectKindWorkspace {
		repos, err := m.store.ListWorkspaceRepos(ctx, row.ID)
		if err != nil {
			return GetResult{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load workspace repositories")
		}
		p.WorkspaceRepos = workspaceReposFromRecords(row.Path, repos)
	}
	if projects, err := m.store.ListProjects(ctx); err == nil {
		if view, ok := m.identities(projects)[row.ID]; ok {
			p.Identity = &view
		}
	}
	canonical := m.canonicalGitHubRepo(ctx, p.Repo)
	p.CanonicalRepo, p.CanonicalRepoID, p.CanonicalOwnerAvatarURL = canonical.FullName, canonical.ID, canonical.OwnerAvatarURL
	return GetResult{Status: "ok", Project: &p}, nil
}

// WarmCanonicalRepos resolves every github.com project origin so the first
// project read after startup already has CanonicalRepo. Run it in the
// background: it makes one GitHub request per uncached origin.
func (m *Service) WarmCanonicalRepos(ctx context.Context) {
	if m.githubRepos == nil {
		return
	}
	rows, err := m.store.ListProjects(ctx)
	if err != nil {
		return
	}
	for _, row := range rows {
		if ctx.Err() != nil {
			return
		}
		if id, err := domain.ParseRepositoryIdentity(row.RepoOriginURL); err == nil && id.Host == "github.com" {
			_, _ = m.githubRepos.ResolveGitHubRepository(ctx, id.Namespace, id.Name)
		}
	}
}

// canonicalRepoWait bounds how long Get waits for GitHub on a cold cache. A
// slower lookup keeps running and fills the cache for the next read.
const canonicalRepoWait = 2 * time.Second

// canonicalGitHubRepo returns GitHub's current identity for a github.com
// origin, or the zero value when the origin is on any other host or the
// lookup fails.
// Only github.com origins are looked up: sending a self-hosted remote's host
// or owner to a third party would leak internal names.
func (m *Service) canonicalGitHubRepo(ctx context.Context, origin string) ports.GitHubRepository {
	if m.githubRepos == nil || origin == "" {
		return ports.GitHubRepository{}
	}
	id, err := domain.ParseRepositoryIdentity(origin)
	if err != nil || id.Host != "github.com" {
		return ports.GitHubRepository{}
	}
	waitCtx, cancel := context.WithTimeout(ctx, canonicalRepoWait)
	defer cancel()
	repo, err := m.githubRepos.ResolveGitHubRepository(waitCtx, id.Namespace, id.Name)
	if err != nil {
		return ports.GitHubRepository{}
	}
	return repo
}

// Add registers a local git repository as a project.
//
// The whole method body is serialised by addMu because workspace registration
// mutates the filesystem (git init, .gitignore, commits) between the conflict
// check and the store write — two concurrent calls for the same path would both
// pass FindProjectByPath and then race on those mutations.
func (m *Service) Add(ctx context.Context, in AddInput) (Project, error) {
	if strings.TrimSpace(in.Path) == "" && (in.Name != nil || in.Repos != nil) {
		return m.addOwned(ctx, in)
	}
	path, err := normalizePath(in.Path)
	if err != nil {
		return Project{}, err
	}
	id := defaultProjectID(path)
	if in.ProjectID != nil {
		id = domain.ProjectID(strings.TrimSpace(*in.ProjectID))
	}
	if err := validateProjectID(id); err != nil {
		return Project{}, err
	}

	m.addMu.Lock()
	defer m.addMu.Unlock()

	activeProjects, err := m.store.ListProjects(ctx)
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}

	projectCountBefore := len(activeProjects)
	// first_for_install must also see archived rows: Remove archives, so an
	// install upgraded after removing its projects is not on its first project.
	// A failed count only omits the durable flag; it never fails the add.
	allProjectsBefore, countErr := m.store.CountProjectsIncludingArchived(ctx)
	prior := priorProjects{none: countErr == nil && allProjectsBefore == 0, known: countErr == nil}

	// Show the folder as the user named it ("Q3 plan (v2)", "日本語"), not the
	// slug its id is made from; runs of whitespace (a tab, trailing spaces)
	// become one space. A name with nothing left falls back to the id.
	name := folderDisplayName(path)
	if name == "" {
		name = string(id)
	}
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if utf8.RuneCountInString(name) > maxDisplayNameLen {
			return Project{}, apierr.Invalid("DISPLAY_NAME_TOO_LONG", fmt.Sprintf("Display name must be %d characters or fewer", maxDisplayNameLen), nil)
		}
	}
	if name == "" {
		name = string(id)
	}
	if utf8.RuneCountInString(name) > maxDisplayNameLen {
		runes := []rune(name)
		name = string(runes[:maxDisplayNameLen])
	}

	if err := m.refuseRegisteredPath(ctx, path, id, activeProjects); err != nil {
		return Project{}, err
	}

	if in.ClonePreparationID != "" {
		markerID, exists, markerErr := readClonePreparationID(path)
		if markerErr != nil {
			return Project{}, apierr.Invalid("CLONE_PREPARATION_FAILED", "The prepared clone could not be inspected.", map[string]any{"path": path})
		}
		if !exists || !sameClonePreparationID(markerID, in.ClonePreparationID) {
			return Project{}, apierr.Conflict("CLONE_PREPARATION_MISMATCH", "This checkout belongs to a different clone preparation.", map[string]any{"path": path})
		}
	}

	if existing, ok, err := m.store.GetProject(ctx, string(id)); err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	} else if ok && existing.ArchivedAt.IsZero() && existing.Path != path {
		if in.ProjectID != nil {
			return Project{}, apierr.Conflict("ID_ALREADY_REGISTERED", "A project with this id is already registered for a different path", map[string]any{
				"existingProjectId":  existing.ID,
				"suggestedProjectId": string(m.suggestID(ctx, id)),
			})
		}
		// A caller that omitted projectId asked the service to derive one from
		// the basename. Resolve that derived collision here; explicit IDs retain
		// their conflict semantics so user intent is never silently rewritten.
		id = m.suggestID(ctx, id)
	}

	var projectConfig domain.ProjectConfig
	if in.Config != nil {
		if err := in.Config.Validate(); err != nil {
			return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
		}
		projectConfig = *in.Config
	}
	if err := m.routineIDsFree(ctx, string(id), projectConfig.Routines); err != nil {
		return Project{}, err
	}
	// A name given to the project's orchestrator is unique, as SetIdentity
	// keeps it. Without one the orchestrator goes by the project's name, which
	// V1 has never kept unique, so that is left alone.
	if projectConfig.Identity != nil {
		if name := strings.TrimSpace(projectConfig.Identity.Name); name != "" {
			if err := orchestratorNameTaken(activeProjects, string(id), name); err != nil {
				return Project{}, err
			}
		}
	}
	// Two project IDs that share their first 12 characters (orch-setup-test,
	// orch-setup-test2) would otherwise display the same derived prefix. Only a
	// new project is given an explicit prefix, so existing projects keep the
	// prefix their orchestrator branch and worktree were named after.
	// Re-registering a known id (an archived project coming back) keeps the
	// prefix it already had, which its branches and worktrees still carry.
	if strings.TrimSpace(projectConfig.SessionPrefix) == "" {
		if prior, known, err := m.store.GetProject(ctx, string(id)); err == nil && known {
			if p := strings.TrimSpace(prior.Config.SessionPrefix); p != "" {
				projectConfig.SessionPrefix = p
			}
		} else if prefix := uniqueSessionPrefix(string(id), append(slices.Clone(activeProjects), m.archivedProjects(ctx)...)); prefix != sessionPrefix(string(id)) {
			projectConfig.SessionPrefix = prefix
		}
	}

	registeredAt := time.Now()
	row := domain.ProjectRecord{
		ID:           string(id),
		Path:         path,
		DisplayName:  name,
		RegisteredAt: registeredAt,
		Kind:         domain.ProjectKindSingleRepo,
		Config:       projectConfig,
	}
	if in.AsWorkspace {
		repos, err := prepareWorkspaceProject(ctx, path, domain.ProjectID(row.ID), registeredAt)
		if err != nil {
			return Project{}, err
		}
		row.Kind = domain.ProjectKindWorkspace
		row.RepoOriginURL = resolveGitOriginURL(path)
		if err := row.Config.ValidateCanonicalRepository(row.RepoOriginURL); err != nil {
			return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
		}
		// Fill empty roles only after path and config validation succeed so
		// rejected adds never wait on readiness checks.
		if row.Config.MissingRoleAgent() {
			row.Config.FillRoleAgents(m.PreferredAgent(ctx))
		}
		if err := m.store.UpsertWorkspaceProject(ctx, row, repos); err != nil {
			return Project{}, configWriteError(err, "PROJECT_ADD_FAILED", "Failed to register workspace project")
		}
		// Under addMu, so cancelling an unfinished clone cannot remove a repository registered here.
		for _, repo := range repos {
			removeClonePreparationMarker(filepath.Join(path, repo.RelativePath))
		}
		if in.ClonePreparationID != "" {
			removeClonePreparationMarker(path)
		}
		m.emitProjectAdded(ctx, row, projectCountBefore == 0, prior)
		p := m.projectFromRow(ctx, row)
		p.WorkspaceRepos = workspaceReposFromRecords(row.Path, repos)
		return p, nil
	}
	// The three repository probes are independent git subprocesses; run them
	// concurrently so registration pays one wave instead of three serial
	// spawns. Error precedence stays sequential below (not-a-repo wins over
	// unborn), preserving the existing error contract.
	var (
		isRepo    bool
		hasCommit bool
		originURL string
	)
	var probes sync.WaitGroup
	probes.Add(3)
	go func() {
		defer probes.Done()
		isRepo = isGitRepo(path)
	}()
	go func() {
		defer probes.Done()
		hasCommit = repoHasCommit(ctx, path)
	}()
	go func() {
		defer probes.Done()
		originURL = resolveGitOriginURL(path)
	}()
	probes.Wait()
	if !isRepo {
		return Project{}, apierr.Invalid("NOT_A_GIT_REPO", "Orchestrator needs a Git repository with an initial commit before it can create agent workspaces.", nil)
	}
	if !hasCommit {
		return Project{}, apierr.Invalid("PROJECT_UNBORN", "Orchestrator needs a Git repository with an initial commit before it can create agent workspaces.", map[string]any{
			"path":         path,
			"suggestedFix": "Run `git commit --allow-empty -m \"initial commit\"` in this folder, then try again.",
		})
	}
	row.RepoOriginURL = originURL
	if err := row.Config.ValidateCanonicalRepository(row.RepoOriginURL); err != nil {
		return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
	}
	// Fill empty roles only after repository and config validation succeed so
	// rejected adds never wait on readiness checks.
	if row.Config.MissingRoleAgent() {
		row.Config.FillRoleAgents(m.PreferredAgent(ctx))
	}
	if err := m.store.UpsertProject(ctx, row); err != nil {
		return Project{}, configWriteError(err, "PROJECT_ADD_FAILED", "Failed to register project")
	}
	if in.ClonePreparationID != "" {
		removeClonePreparationMarker(path)
	}
	m.emitProjectAdded(ctx, row, projectCountBefore == 0, prior)
	return m.projectFromRow(ctx, row), nil
}

type repositorySetupTarget int

const (
	repositorySetupPlainFolder repositorySetupTarget = iota
	repositorySetupUnbornRepo
)

// InitializeRepository prepares a selected folder for project registration by ensuring it has an initial Git commit.
func (m *Service) InitializeRepository(ctx context.Context, in InitializeRepositoryInput) (result InitializeRepositoryResult, retErr error) {
	path, err := normalizePath(in.Path)
	if err != nil {
		return InitializeRepositoryResult{}, err
	}

	// Before anything is made: a create the check refuses must leave no folders,
	// and MkdirAll would otherwise make the path's missing parents first.
	if err := validateRepositorySetupPathSafety(path); err != nil {
		return InitializeRepositoryResult{}, err
	}

	m.addMu.Lock()
	defer m.addMu.Unlock()

	recordCreateID := false
	if in.Create {
		if in.CreateID != "" && !projectCreateIDPattern.MatchString(in.CreateID) {
			return InitializeRepositoryResult{}, apierr.Invalid("INVALID_CREATE_ID", "createId must be 1-64 letters, digits, or hyphens, starting with a letter or digit.", nil)
		}
		if in.CreateID != "" && createdByRequest(ctx, path, in.CreateID) {
			// A retry of a create whose response was lost: the folder is this
			// request's own. Done if it got its first commit; otherwise go on.
			if repoHasCommit(ctx, path) {
				return InitializeRepositoryResult{Path: path}, nil
			}
		} else {
			if err := createProjectFolder(path); err != nil {
				return InitializeRepositoryResult{}, err
			}
			defer func() {
				if retErr != nil {
					_ = os.RemoveAll(path)
				}
			}()
			recordCreateID = in.CreateID != ""
		}
	}
	if err := ensureDirectoryPath(path); err != nil {
		return InitializeRepositoryResult{}, err
	}

	target, err := classifyRepositorySetupTarget(ctx, path)
	if err != nil {
		return InitializeRepositoryResult{}, err
	}

	if err := rejectNestedGitRepositories(path); err != nil {
		return InitializeRepositoryResult{}, err
	}

	if target == repositorySetupPlainFolder {
		rollback := snapshotPlainFolderRepositorySetup(path)
		defer func() {
			if retErr != nil {
				rollback()
			}
		}()
		if _, err := gitOutput(ctx, path, "init", "-b", domain.DefaultBranchName); err != nil {
			return InitializeRepositoryResult{}, apierr.Invalid("GIT_INIT_FAILED", "Could not initialize a Git repository in this folder.", map[string]any{"error": err.Error()})
		}
	}
	if recordCreateID {
		if _, err := gitOutput(ctx, path, "config", "--local", projectCreateIDConfigKey, in.CreateID); err != nil {
			return InitializeRepositoryResult{}, apierr.Invalid("GIT_INIT_FAILED", "Could not record the new project in its repository.", map[string]any{"error": err.Error()})
		}
	}
	if err := gitdefault.New("git", nil).RecordInitialBranch(ctx, path); err != nil {
		return InitializeRepositoryResult{}, apierr.Invalid("GIT_INIT_FAILED", "Could not record the default branch for this repository.", map[string]any{"error": err.Error()})
	}

	if _, err := gitOutput(ctx, path, "add", "-A"); err != nil {
		return InitializeRepositoryResult{}, apierr.Invalid("GIT_ADD_FAILED", "Could not stage files for the initial commit.", map[string]any{"error": err.Error()})
	}
	if _, err := gitOutput(ctx, path, "-c", "user.name=Agent Orchestrator", "-c", "user.email=ao@example.com", "commit", "--allow-empty", "-m", "initial commit"); err != nil {
		return InitializeRepositoryResult{}, apierr.Invalid("INITIAL_COMMIT_FAILED", "Could not create the initial commit.", map[string]any{"error": err.Error()})
	}
	return InitializeRepositoryResult{Path: path}, nil
}

func classifyRepositorySetupTarget(ctx context.Context, path string) (repositorySetupTarget, error) {
	if isBareGitRepository(ctx, path) {
		return repositorySetupPlainFolder, apierr.Invalid("PROJECT_BARE_REPOSITORY", "Selected folder must be a non-bare Git repository or a plain folder.", map[string]any{
			"path":         path,
			"suggestedFix": "Use a normal checkout, or select a plain folder for Orchestrator to initialize.",
		})
	}

	if isGitRepo(path) {
		if repoHasCommit(ctx, path) {
			return repositorySetupUnbornRepo, apierr.Conflict("PROJECT_ALREADY_INITIALIZED", "This repository already has commits.", map[string]any{"path": path})
		}
		return repositorySetupUnbornRepo, nil
	}

	if hasGitMetadata(path) {
		return repositorySetupPlainFolder, apierr.Invalid("UNSUPPORTED_GIT_REPO", "Selected folder contains Git metadata that Orchestrator could not inspect.", map[string]any{
			"path":         path,
			"suggestedFix": "Repair the Git repository or select a plain folder.",
		})
	}

	return repositorySetupPlainFolder, nil
}

func validateRepositorySetupPathSafety(path string) error {
	clean := comparablePath(path)
	if isFilesystemRoot(clean) {
		return unsafeRepositorySetupPathError(path, "filesystem root")
	}

	home, _ := os.UserHomeDir()
	if strings.TrimSpace(home) == "" {
		return nil
	}
	home = comparablePath(home)
	if samePath(clean, home) {
		return unsafeRepositorySetupPathError(path, "home directory")
	}

	for _, broadName := range []string{"Desktop", "Documents", "Downloads"} {
		if samePath(clean, comparablePath(filepath.Join(home, broadName))) {
			return unsafeRepositorySetupPathError(path, strings.ToLower(broadName)+" directory")
		}
	}

	aoState := comparablePath(filepath.Join(home, ".ao"))
	if samePath(clean, aoState) || isDescendantPath(clean, aoState) {
		return unsafeRepositorySetupPathError(path, "Orchestrator state directory")
	}
	return nil
}

func unsafeRepositorySetupPathError(path, reason string) error {
	return apierr.Invalid("PROJECT_SETUP_PATH_UNSAFE", "Selected folder is too broad for automatic Git setup.", map[string]any{
		"path":         path,
		"reason":       reason,
		"suggestedFix": "Select a specific project folder instead.",
	})
}

func isFilesystemRoot(path string) bool {
	clean := filepath.Clean(path)
	return filepath.Dir(clean) == clean
}

func isDescendantPath(path, parent string) bool {
	rel, err := filepath.Rel(parent, path)
	if err != nil || rel == "." || rel == "" || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

func snapshotPlainFolderRepositorySetup(path string) func() {
	gitignorePath := filepath.Join(path, ".gitignore")
	originalGitignore, readErr := os.ReadFile(gitignorePath)
	gitignoreExisted := readErr == nil
	gitignoreMissing := errors.Is(readErr, os.ErrNotExist)
	gitignoreMode := fs.FileMode(0o600)
	if gitignoreExisted {
		if info, err := os.Stat(gitignorePath); err == nil {
			gitignoreMode = info.Mode().Perm()
		}
	}

	return func() {
		_ = os.RemoveAll(filepath.Join(path, ".git"))
		if gitignoreExisted {
			_ = os.WriteFile(gitignorePath, originalGitignore, gitignoreMode)
		} else if gitignoreMissing {
			_ = os.Remove(gitignorePath)
		}
	}
}

func rejectNestedGitRepositories(path string) error {
	nested, err := nestedGitRepositoryPaths(path)
	if err != nil {
		return apierr.Invalid("PROJECT_NESTED_REPO_SCAN_FAILED", "Selected folder could not be inspected for nested Git repositories.", map[string]any{
			"path":  path,
			"error": err.Error(),
		})
	}
	if len(nested) == 0 {
		return nil
	}
	return apierr.Invalid("PROJECT_NESTED_GIT_REPOSITORY", "Selected folder contains nested Git repositories. Select the project repository directly or import the parent folder as a workspace.", map[string]any{
		"path":               path,
		"nestedRepositories": nested,
		"suggestedFix":       "Select one nested repository directly, or import the parent folder as a workspace.",
	})
}

func nestedGitRepositoryPaths(root string) ([]string, error) {
	root = filepath.Clean(root)
	rootGitPath := filepath.Join(root, ".git")
	var nested []string
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root || entry.Name() != ".git" {
			return nil
		}

		clean := filepath.Clean(path)
		if samePath(comparablePath(clean), comparablePath(rootGitPath)) {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}

		repoPath := filepath.Dir(clean)
		rel, err := filepath.Rel(root, repoPath)
		if err != nil {
			rel = repoPath
		}
		nested = append(nested, filepath.ToSlash(rel))
		if entry.IsDir() {
			return filepath.SkipDir
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return nested, nil
}

// priorProjects is whether any project row, archived included, existed before
// an add; known is false when that could not be read.
type priorProjects struct{ none, known bool }

// emitProjectAdded reports an add. firstProject (no active projects before)
// drives the deprecated first_project_added event; prior drives the durable
// first_for_install flag.
func (m *Service) emitProjectAdded(ctx context.Context, row domain.ProjectRecord, firstProject bool, prior priorProjects) {
	// Claimed even when telemetry is off: the marker describes the install. An
	// unreadable prior count leaves the marker unclaimed and the flag omitted.
	var firstForInstall, firstKnown bool
	if prior.known {
		firstForInstall, firstKnown = ports.FirstForInstall(m.milestones, "project_added", prior.none)
	}
	if m.telemetry == nil {
		return
	}
	projectID := domain.ProjectID(row.ID)
	at := m.clock().UTC()
	payload := map[string]any{
		"kind":           string(row.Kind.WithDefault()),
		"has_git_remote": row.RepoOriginURL != "",
	}
	// Classify the SCM provider (github / gitlab / bitbucket / other) so usage
	// can be counted per provider. Only the closed-vocabulary category is
	// derived, never the host, owner, or repo. Self-hosted instances resolve to
	// "other" because the host is not published.
	if provider := scmProvider(row.RepoOriginURL); provider != "" {
		payload["scm_provider"] = provider
	}
	// Tag the GitHub org so usage can be attributed/ranked by organisation. Only
	// the owner is derived — never the repo name or full URL.
	if owner := githubOwner(row.RepoOriginURL); owner != "" {
		payload["github_org"] = owner
	}
	// Only ao.projects.created allowlists first_for_install; the deprecated
	// first_project_added event below drops it at export.
	if firstKnown {
		payload["first_for_install"] = firstForInstall
	}
	m.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.projects.created",
		Source:     "project_service",
		OccurredAt: at,
		Level:      ports.TelemetryLevelInfo,
		ProjectID:  &projectID,
		RequestID:  reqid.FromContext(ctx),
		Payload:    payload,
	})
	// Deprecated: first_project_added fires whenever the projects table is
	// empty. Use ao.projects.created with first_for_install=true. Kept for
	// dashboard continuity.
	if !firstProject {
		return
	}
	m.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.projects.first_added",
		Source:     "project_service",
		OccurredAt: at,
		Level:      ports.TelemetryLevelInfo,
		ProjectID:  &projectID,
		RequestID:  reqid.FromContext(ctx),
		Payload:    payload,
	})
}

// githubOwner extracts the owner/org from a GitHub remote URL, or "" if the
// remote is empty or not a github.com remote. It returns only the org segment,
// never the repo name or full path, so telemetry can rank by organisation
// without shipping the repository identity.
func githubOwner(remote string) string {
	r := strings.TrimSpace(remote)
	if r == "" {
		return "" //nolint:nlreturn // guard clause; a leading blank line adds no clarity
	}
	if rest, ok := strings.CutPrefix(r, "git@github.com:"); ok {
		return firstSegment(rest)
	}
	for _, p := range []string{"https://github.com/", "http://github.com/", "ssh://git@github.com/", "git://github.com/"} {
		if rest, ok := strings.CutPrefix(r, p); ok {
			return firstSegment(rest)
		}
	}
	return ""
}

func firstSegment(s string) string {
	if i := strings.IndexByte(s, '/'); i > 0 {
		return s[:i]
	}
	return ""
}

// scmProvider classifies the SCM provider from a git remote URL into a closed
// vocabulary (github / gitlab / bitbucket / other), or "" when the remote is
// empty. Only the provider category is derived, never the host, owner, or repo,
// so telemetry can count provider usage without shipping repository identity. A
// remote whose host is not a known public provider — including any self-hosted
// instance — resolves to "other" rather than leaking its host.
func scmProvider(remote string) string {
	if strings.TrimSpace(remote) == "" {
		return "" //nolint:nlreturn // guard clause; a leading blank line adds no clarity
	}
	switch remoteHost(remote) {
	case "github.com":
		return "github"
	case "gitlab.com":
		return "gitlab"
	case "bitbucket.org":
		return "bitbucket"
	default:
		return "other"
	}
}

// remoteHost extracts the lower-cased host from a git remote URL, supporting the
// scp-like syntax (git@host:owner/repo) alongside https/http/ssh/git schemes,
// stripping any userinfo and port. It returns "" when no host can be identified.
// The host is used only to classify the provider; it is never emitted.
func remoteHost(remote string) string {
	r := strings.TrimSpace(remote)
	if r == "" {
		return "" //nolint:nlreturn // guard clause; a leading blank line adds no clarity
	}
	if idx := strings.Index(r, "://"); idx >= 0 {
		// scheme://[user@]host[:port]/path
		rest := r[idx+3:]
		if at := strings.IndexByte(rest, '@'); at >= 0 {
			rest = rest[at+1:]
		}
		if i := strings.IndexByte(rest, '/'); i >= 0 {
			rest = rest[:i]
		}
		if i := strings.IndexByte(rest, ':'); i >= 0 {
			rest = rest[:i]
		}
		return strings.ToLower(rest)
	}
	// scp-like: [user@]host:path
	if at := strings.IndexByte(r, '@'); at >= 0 {
		r = r[at+1:]
	}
	if i := strings.IndexAny(r, ":/"); i >= 0 {
		r = r[:i]
	}
	return strings.ToLower(r)
}

// UpdateSettings atomically replaces the project's stored display name and
// config. Both values are validated before a single database update.
func (m *Service) UpdateSettings(ctx context.Context, id domain.ProjectID, in UpdateSettingsInput) (Project, error) {
	if err := validateProjectID(id); err != nil {
		return Project{}, err
	}
	inDisplayName := strings.TrimSpace(in.DisplayName)
	if inDisplayName == "" {
		return Project{}, apierr.Invalid("DISPLAY_NAME_REQUIRED", "Display name is required", nil)
	}
	if err := in.Config.Validate(); err != nil {
		return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
	}
	// The same locked checks as SetConfig.
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, ok, err := m.store.GetProject(ctx, string(id))
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if utf8.RuneCountInString(inDisplayName) > maxDisplayNameLen && inDisplayName != strings.TrimSpace(projectDisplayName(row)) {
		return Project{}, apierr.Invalid("DISPLAY_NAME_TOO_LONG", fmt.Sprintf("Display name must be %d characters or fewer", maxDisplayNameLen), nil)
	}
	if row.Kind.WithDefault() == domain.ProjectKindScratch {
		if err := validateScratchProjectConfig(in.Config); err != nil {
			return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
		}
	}
	if err := in.Config.ValidateCanonicalRepository(row.RepoOriginURL); err != nil {
		return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
	}
	if err := m.routineIDsFree(ctx, string(id), in.Config.Routines); err != nil {
		return Project{}, err
	}
	if err := m.refuseAgentAccessChange(ctx, string(id), in.Config); err != nil {
		return Project{}, err
	}
	// The save keeps an active Chat's agent and model, so only the pair it leaves is judged.
	judged, next := row, in.Config
	for _, config := range []*domain.ProjectConfig{&judged.Config, &next} {
		if *config, err = m.store.WithChatOrchestratorSelection(ctx, row.ID, *config); err != nil {
			return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
		}
	}
	if err := m.checkDefaultAgents(ctx, judged, next); err != nil {
		return Project{}, err
	}
	updated, err := m.store.UpdateProjectSettingsAt(ctx, string(id), checkedRevision(ctx, row), inDisplayName, in.Config)
	if errors.Is(err, domain.ErrProjectConfigChanged) {
		return Project{}, errConfigChanged()
	}
	if err != nil {
		return Project{}, configWriteError(err, "PROJECT_SETTINGS_UPDATE_FAILED", "Failed to update project settings")
	}
	if !updated {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	// Storage retains the current Chat-owned orchestrator selection, which may
	// have advanced since this request was prepared. Return the stored config.
	row, ok, err = m.store.GetProject(ctx, string(id))
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	m.refreshProjectFiles(ctx, row)
	return m.projectFromRow(ctx, row), nil
}

// checkedRevision holds an agent's write to the config its access was checked
// against. A user's save has no such check and always lands.
func checkedRevision(ctx context.Context, row domain.ProjectRecord) string {
	if caller.From(ctx) == "" {
		return ""
	}
	return row.ConfigRevision
}

func errConfigChanged() error {
	return apierr.Conflict("PROJECT_CONFIG_CHANGED", "The config changed since it was read; read it again and retry", nil)
}

// SetConfig replaces the project's stored config. The typed config is validated
// here so a bad value is rejected when set rather than surfacing at spawn.
func (m *Service) SetConfig(ctx context.Context, id domain.ProjectID, in SetConfigInput) (Project, error) {
	if err := validateProjectID(id); err != nil {
		return Project{}, err
	}
	if err := in.Config.Validate(); err != nil {
		return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
	}
	// addMu keeps another save from landing between a check and the write: a routine id may
	// belong to one project only, and a change is judged against the config it replaces.
	m.addMu.Lock()
	defer m.addMu.Unlock()
	row, ok, err := m.store.GetProject(ctx, string(id))
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if in.BaseRevision != "" && in.BaseRevision != row.ConfigRevision {
		return Project{}, errConfigChanged()
	}
	if row.Kind.WithDefault() == domain.ProjectKindScratch {
		if err := validateScratchProjectConfig(in.Config); err != nil {
			return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
		}
	}
	if err := in.Config.ValidateCanonicalRepository(row.RepoOriginURL); err != nil {
		return Project{}, apierr.Invalid("INVALID_PROJECT_CONFIG", err.Error(), nil)
	}
	if err := m.routineIDsFree(ctx, row.ID, in.Config.Routines); err != nil {
		return Project{}, err
	}
	if err := m.refuseAgentAccessChange(ctx, row.ID, in.Config); err != nil {
		return Project{}, err
	}
	if err := m.checkDefaultAgents(ctx, row, in.Config); err != nil {
		return Project{}, err
	}
	updated, err := m.store.ReplaceProjectConfigAt(ctx, row.ID, cmp.Or(in.BaseRevision, checkedRevision(ctx, row)), in.Config)
	if errors.Is(err, domain.ErrProjectConfigChanged) {
		return Project{}, errConfigChanged()
	}
	if err != nil {
		return Project{}, configWriteError(err, "PROJECT_CONFIG_UPDATE_FAILED", "Failed to update project config")
	}
	if !updated {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	fresh, ok, err := m.store.GetProject(ctx, row.ID)
	if err != nil || !ok {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	m.refreshProjectFiles(ctx, fresh)
	m.tellObjective(fresh)
	return m.projectFromRow(ctx, fresh), nil
}

func (m *Service) routineIDsFree(ctx context.Context, id string, routines []domain.OrchestratorRoutine) error {
	if len(routines) == 0 {
		return nil
	}
	projects, err := m.store.ListProjects(ctx)
	if err != nil {
		return apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load projects")
	}
	taken := map[string]string{}
	for _, other := range projects {
		if other.ID == id || !other.ArchivedAt.IsZero() {
			continue
		}
		for _, r := range other.Config.Routines {
			taken[r.ID] = other.ID
		}
	}
	for _, r := range routines {
		if owner, ok := taken[r.ID]; ok {
			return apierr.Invalid("INVALID_PROJECT_CONFIG", fmt.Sprintf("routine id %s is already used by %s; give this routine a new id", r.ID, owner), nil)
		}
	}
	return nil
}

func validateScratchProjectConfig(cfg domain.ProjectConfig) error {
	if cfg.CanonicalRepoURL != "" {
		return errors.New("scratch projects do not support canonicalRepoURL")
	}
	if strings.TrimSpace(cfg.DefaultBranch) != "" {
		return errors.New("scratch projects do not support defaultBranch")
	}
	if cfg.TrackerIntake.Enabled {
		return errors.New("scratch projects do not support tracker intake")
	}
	if len(cfg.Reviewers) > 0 {
		return errors.New("scratch projects do not support reviewers")
	}
	return nil
}

// resolveGitOriginURL returns the project's `origin` remote URL via
// `git -C path remote get-url origin`. A missing remote, missing repo, or any
// other git error returns an empty string — `project add` must not fail just
// because no origin is configured (the SCM observer skips such projects).
func resolveGitOriginURL(path string) string {
	out, err := aoprocess.Command("git", "-C", path, "remote", "get-url", "origin").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// resolveDefaultBranch inspects only authoritative local metadata: a cached
// remote HEAD, or the branch AO recorded when it initialized a remoteless repo.
// It deliberately never consults the checked-out branch and never guesses
// main/master. Live remote lookup stays on the bounded workspace spawn path.
func resolveDefaultBranch(ctx context.Context, path string) string {
	resolution, err := gitdefault.New("git", nil).Inspect(ctx, path)
	if err != nil {
		return ""
	}
	return resolution.Branch
}

// Remove stops live project sessions, reclaims safe managed workspaces, then
// archives the project registration. The original repository path and durable
// session/history rows are preserved.
func (m *Service) Remove(ctx context.Context, id domain.ProjectID) (RemoveResult, error) {
	if err := validateProjectID(id); err != nil {
		return RemoveResult{}, err
	}
	row, ok, err := m.store.GetProject(ctx, string(id))
	if err != nil {
		return RemoveResult{}, apierr.Internal("PROJECT_REMOVE_FAILED", "Failed to remove project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return RemoveResult{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if m.sessions != nil {
		if err := m.sessions.TeardownProject(ctx, id); err != nil {
			return RemoveResult{}, err
		}
	}
	ok, err = m.store.ArchiveProject(ctx, string(id), time.Now())
	if err != nil {
		return RemoveResult{}, apierr.Internal("PROJECT_REMOVE_FAILED", "Failed to remove project")
	}
	if !ok {
		return RemoveResult{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	return RemoveResult{ProjectID: id, RemovedStorageDir: false}, nil
}

func (m *Service) refuseRegisteredPath(ctx context.Context, path string, id domain.ProjectID, activeProjects []domain.ProjectRecord) error {
	existing, registered, err := m.registeredProject(ctx, path, activeProjects)
	if err != nil || !registered {
		return err
	}
	return apierr.Conflict("PATH_ALREADY_REGISTERED", "A project at this path is already registered", map[string]any{
		"existingProjectId":  existing.ID,
		"suggestedProjectId": string(m.suggestID(ctx, id)),
	})
}

func (m *Service) registeredProject(ctx context.Context, path string, activeProjects []domain.ProjectRecord) (domain.ProjectRecord, bool, error) {
	existing, registered, err := m.store.FindProjectByPath(ctx, path)
	if err != nil {
		return domain.ProjectRecord{}, false, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !registered {
		// Existing records retain the user's chosen path. Compare directory
		// identity as well, so aliases (including macOS /tmp and /private/tmp)
		// cannot register the same repository under a second project ID.
		if selectedInfo, statErr := os.Stat(path); statErr == nil && selectedInfo.IsDir() {
			for _, candidate := range activeProjects {
				registeredInfo, statErr := os.Stat(candidate.Path)
				if statErr == nil && os.SameFile(selectedInfo, registeredInfo) {
					existing, registered = candidate, true
					break
				}
			}
		}
	}
	return existing, registered, nil
}

func (m *Service) suggestID(ctx context.Context, base domain.ProjectID) domain.ProjectID {
	for i := 1; ; i++ {
		candidate := domain.ProjectID(string(base) + strconv.Itoa(i))
		if _, ok, _ := m.store.GetProject(ctx, string(candidate)); !ok {
			return candidate
		}
	}
}

func (m *Service) projectFromRow(ctx context.Context, row domain.ProjectRecord) Project {
	kind := row.Kind.WithDefault()
	folderMissing := false
	exists, err := folderExists(row.Path)
	if err != nil {
		m.logger.Warn("project: stat failed", "path", row.Path, "error", err)
	} else {
		folderMissing = !exists
	}
	defaultBranch := ""
	if kind != domain.ProjectKindScratch {
		defaultBranch = row.Config.WorktreeBaseBranch()
		if defaultBranch == "" {
			if !folderMissing {
				defaultBranch = resolveDefaultBranch(ctx, row.Path)
			}
			if defaultBranch == "" {
				defaultBranch = domain.DefaultBranchAuto
			}
		}
	}
	p := Project{
		ID:            domain.ProjectID(row.ID),
		Name:          projectDisplayName(row),
		Kind:          kind,
		Path:          row.Path,
		Repo:          domain.CloneURL(row.RepoOriginURL),
		DefaultBranch: defaultBranch,
		Agent:         string(m.defaultHarness),
		FolderMissing: folderMissing,
		RootManaged:   row.RootManaged,
	}
	p.Config = projectConfigPtr(row.Config)
	p.ConfigRevision = row.ConfigRevision
	return p
}

func projectConfigPtr(projectConfig domain.ProjectConfig) *domain.ProjectConfig {
	if projectConfig.IsZero() {
		return nil
	}
	cfg := projectConfig
	return &cfg
}

// folderDisplayName is the last element of path with each run of whitespace
// (including control characters) made one space, as a project's default name.
func folderDisplayName(path string) string {
	base := filepath.Base(path)
	if base == "." || base == string(filepath.Separator) {
		return ""
	}
	base = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, base)
	return strings.Join(strings.Fields(base), " ")
}

func projectDisplayName(row domain.ProjectRecord) string {
	if strings.TrimSpace(row.DisplayName) != "" {
		return row.DisplayName
	}
	return row.ID
}

func normalizePath(raw string) (string, error) {
	// Keep a path that names an existing entry as given, since a folder's name
	// may start or end with whitespace; trim only one that does not.
	if _, err := os.Lstat(raw); err != nil || strings.TrimSpace(raw) == "" {
		raw = strings.TrimSpace(raw)
	}
	if raw == "" {
		return "", apierr.Invalid("PATH_REQUIRED", "Repository path is required", nil)
	}
	if strings.HasPrefix(raw, "~") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", apierr.Invalid("INVALID_PATH", "Repository path could not be expanded", nil)
		}
		if raw == "~" {
			raw = home
		} else if strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, `~\`) {
			raw = filepath.Join(home, raw[2:])
		}
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", apierr.Invalid("INVALID_PATH", "Repository path is invalid", nil)
	}
	return filepath.Clean(abs), nil
}

// folderExists reports whether path currently exists as a directory. Only
// os.ErrNotExist (or a path that is not a directory) means "missing". All other
// stat errors are surfaced so the caller can log them and avoid guessing.
func folderExists(path string) (bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if !info.IsDir() {
		return false, nil
	}
	return true, nil
}

// projectCreateIDConfigKey records, in a new project's repository, the create
// request that made it, so a retry of that request can resume it.
const projectCreateIDConfigKey = "ao.createId"

var projectCreateIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,63}$`)

// createdByRequest reports whether path is a repository a create request with
// id made: it exists and its local Git config carries the same id.
func createdByRequest(ctx context.Context, path, id string) bool {
	if info, err := os.Stat(path); err != nil || !info.IsDir() || !hasGitMetadata(path) {
		return false
	}
	out, err := gitOutput(ctx, path, "config", "--local", "--get", projectCreateIDConfigKey)
	return err == nil && strings.TrimSpace(out) == id
}

// createProjectFolder makes the folder for a new, empty project. It refuses a
// path that already exists, so a new project never takes over an existing
// folder; adding an existing folder is POST /projects.
func createProjectFolder(path string) error {
	failed := func(err error) error {
		return apierr.Invalid("PROJECT_FOLDER_CREATE_FAILED", "Orchestrator could not create the project folder.", map[string]any{"path": path, "error": err.Error()})
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return failed(err)
	}
	// Mkdir, not MkdirAll: it fails when the folder exists, even if it appeared
	// a moment ago, so the cleanup after a failed setup only removes ours.
	if err := os.Mkdir(path, 0o750); err != nil {
		if errors.Is(err, os.ErrExist) {
			return apierr.Conflict("PATH_EXISTS", "A folder with this name already exists.", map[string]any{"path": path})
		}
		return failed(err)
	}
	return nil
}

func ensureDirectoryPath(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return apierr.Invalid("INVALID_PATH", "Selected folder could not be read", map[string]any{"path": path})
	}
	if !info.IsDir() {
		return apierr.Invalid("INVALID_PATH", "Selected path must be a folder", map[string]any{"path": path})
	}
	return nil
}

func repoHasCommit(ctx context.Context, path string) bool {
	_, err := gitOutput(ctx, path, "rev-parse", "--verify", "HEAD")
	return err == nil
}

func isBareGitRepository(ctx context.Context, path string) bool {
	out, err := gitOutput(ctx, path, "rev-parse", "--is-bare-repository")
	return err == nil && strings.TrimSpace(out) == "true"
}

func hasGitMetadata(path string) bool {
	_, err := os.Lstat(filepath.Join(path, ".git"))
	return err == nil || !errors.Is(err, os.ErrNotExist)
}

func normalizeGitReportedPath(base, reported string) string {
	if reported == "" {
		return comparablePath(reported)
	}
	if !filepath.IsAbs(reported) {
		reported = filepath.Join(base, reported)
	}
	return comparablePath(reported)
}

func comparablePath(path string) string {
	clean := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return filepath.Clean(resolved)
	}
	// Not there yet (a folder a create is about to make): resolve the nearest
	// folder that is, so a path under a symlinked home still compares as under it.
	rest := []string{}
	for dir := clean; ; {
		parent := filepath.Dir(dir)
		if parent == dir {
			return clean
		}
		rest = append([]string{filepath.Base(dir)}, rest...)
		dir = parent
		if resolved, err := filepath.EvalSymlinks(dir); err == nil {
			return filepath.Join(append([]string{resolved}, rest...)...)
		}
	}
}

func samePath(a, b string) bool {
	if strings.EqualFold(a, b) {
		return true
	}
	return a == b
}

func isGitRepo(path string) bool {
	cmd := aoprocess.Command("git", "-C", path, "rev-parse", "--show-toplevel")
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	// Trim only git's one "\n": a folder name may end in whitespace.
	top := normalizeGitReportedPath(path, strings.TrimSuffix(string(out), "\n"))
	return samePath(top, comparablePath(path))
}

// defaultProjectID derives a valid project id from the folder name, so any
// folder can be added without typing an id: accents fold to plain letters
// ("café" -> "cafe"), every other run of characters the id alphabet rejects
// becomes one "-" ("app (v2)" -> "app-v2"), and a name with nothing usable
// left falls back to "project".
func defaultProjectID(path string) domain.ProjectID {
	name := norm.NFD.String(strings.ToLower(strings.TrimSpace(filepath.Base(path))))
	var b strings.Builder
	for _, r := range name {
		switch {
		case unicode.Is(unicode.Mn, r):
			// Combining accent split off by NFD.
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
			b.WriteRune(r)
		case !strings.HasSuffix(b.String(), "-"):
			b.WriteByte('-')
		}
	}
	id := b.String()
	for strings.Contains(id, "..") {
		id = strings.ReplaceAll(id, "..", ".")
	}
	id = strings.TrimLeftFunc(id, func(r rune) bool { return (r < 'a' || r > 'z') && (r < '0' || r > '9') })
	id = strings.TrimRight(id, "-")
	if id == "" {
		id = "project"
	}
	return domain.ProjectID(id)
}

var projectIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

func validateProjectID(id domain.ProjectID) error {
	raw := string(id)
	// Reject any "." run: a "." prefix fails the pattern, but an embedded ".."
	// (e.g. "a..b") passes it yet yields a branch like "ao/a..b-1" that git's
	// check-ref-format rejects — surfacing as an opaque 500 at spawn time.
	if raw == "" || raw == "." || strings.Contains(raw, "..") || strings.ContainsAny(raw, `/\`) || !projectIDPattern.MatchString(raw) {
		return apierr.Invalid("INVALID_PROJECT_ID", "Project id failed storage-path validation", nil)
	}
	return nil
}

// resolveSessionPrefix prefers an explicit per-project SessionPrefix and falls
// back to the id-derived prefix. (Display only; session-id generation is
// unchanged.)
func resolveSessionPrefix(row domain.ProjectRecord) string {
	if p := strings.TrimSpace(row.Config.SessionPrefix); p != "" {
		return p
	}
	return sessionPrefix(row.ID)
}

// archivedProjectLister is the optional store read behind archivedProjects.
type archivedProjectLister interface {
	ListArchivedProjects(ctx context.Context) ([]domain.ProjectRecord, error)
}

// archivedProjects returns the archived project rows, whose session prefixes a
// new project must not reuse: their branches and worktrees still carry them.
// A failed read only weakens that check, so it never fails an add.
func (m *Service) archivedProjects(ctx context.Context) []domain.ProjectRecord {
	lister, ok := m.store.(archivedProjectLister)
	if !ok {
		return nil
	}
	rows, err := lister.ListArchivedProjects(ctx)
	if err != nil {
		m.logger.Warn("project: list archived projects for the session prefix check", "error", err)
		return nil
	}
	return rows
}

// uniqueSessionPrefix returns the derived prefix for a new project id, or,
// when an existing project (active or archived) already uses that prefix, the full id (unique
// among project ids), suffixed with -2, -3, ... in the rare case an explicit
// prefix already took it.
func uniqueSessionPrefix(id string, existing []domain.ProjectRecord) string {
	taken := make(map[string]bool, len(existing))
	for _, row := range existing {
		if row.ID == id {
			continue
		}
		taken[resolveSessionPrefix(row)] = true
	}
	prefix := sessionPrefix(id)
	if !taken[prefix] {
		return prefix
	}
	if !taken[id] {
		return id
	}
	for i := 2; ; i++ {
		candidate := id + "-" + strconv.Itoa(i)
		if !taken[candidate] {
			return candidate
		}
	}
}

func sessionPrefix(id string) string {
	if id == "" {
		return "ao"
	}
	if len(id) <= 12 {
		return id
	}
	return id[:12]
}

// PreferredAgent is the agent a project gets for a role it names none for.
// When a ranker is wired, only an installed launchable agent is returned (""
// when none is found, so empty roles remain eligible for spawn-time filling
// once an agent is installed). When no ranker is wired, the daemon's default
// agent is returned.
func (m *Service) PreferredAgent(ctx context.Context) domain.AgentHarness {
	if m.preferredAgent != nil {
		return m.preferredAgent(ctx)
	}
	return m.defaultHarness
}

// SetPermissions remembers the approval policy for future sessions of either role.
func (m *Service) SetPermissions(ctx context.Context, id domain.ProjectID, in SetPermissionsInput) (Project, error) {
	if err := validateProjectID(id); err != nil {
		return Project{}, err
	}
	if in.Permissions == "" || !in.Permissions.Valid() {
		return Project{}, apierr.Invalid("INVALID_PERMISSIONS", "A valid permission mode is required", nil)
	}
	if in.SourceHarness != "" && !in.SourceHarness.IsKnown() {
		return Project{}, apierr.Invalid("INVALID_HARNESS", "Unknown source harness", nil)
	}
	// Codex default grants full access; remember its portable equivalent so
	// another harness does not interpret it as its own manual baseline.
	return m.storePermissions(ctx, id, domain.PortablePermissionMode(in.SourceHarness, in.Permissions))
}

// ForgetPermissions clears the remembered approval policy. Existing sessions keep theirs.
func (m *Service) ForgetPermissions(ctx context.Context, id domain.ProjectID) (Project, error) {
	if err := validateProjectID(id); err != nil {
		return Project{}, err
	}
	return m.storePermissions(ctx, id, "")
}

func (m *Service) storePermissions(ctx context.Context, id domain.ProjectID, permissions domain.PermissionMode) (Project, error) {
	row, ok, err := m.store.SetProjectPermissions(ctx, string(id), permissions)
	if err != nil {
		return Project{}, configWriteError(err, "PROJECT_PERMISSIONS_UPDATE_FAILED", "Failed to update project permissions")
	}
	if !ok {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	m.refreshProjectFiles(ctx, row)
	return m.projectFromRow(ctx, row), nil
}

// SetReviews has one reviewer review all of the project's pull requests, or turns the question about them on or off.
func (m *Service) SetReviews(ctx context.Context, id domain.ProjectID, in SetReviewsInput) (Project, error) {
	if err := validateProjectID(id); err != nil {
		return Project{}, err
	}
	if in.Reviewer != nil {
		if err := (domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{*in.Reviewer}}).Validate(); err != nil {
			return Project{}, apierr.Invalid("INVALID_REVIEWER", err.Error(), nil)
		}
	}
	ask := in.Ask || in.Reviewer != nil
	m.addMu.Lock()
	defer m.addMu.Unlock()
	current, _, err := m.store.GetProject(ctx, string(id))
	if err != nil {
		return Project{}, apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if err := m.refuseAgentAccessChange(ctx, string(id), current.Config.WithReviews(in.Reviewer, ask)); err != nil {
		return Project{}, err
	}
	if in.Reviewer != nil {
		if err := m.refuseAgentReviewerReplacement(ctx, id, in.PRURLs); err != nil {
			return Project{}, err
		}
	}
	row, ok, err := m.store.SetProjectReviews(ctx, string(id), in.Reviewer, ask, in.PRURLs, m.clock())
	if err != nil {
		return Project{}, configWriteError(err, "PROJECT_REVIEWS_UPDATE_FAILED", "Failed to update project reviews")
	}
	if !ok {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	m.refreshProjectFiles(ctx, row)
	return m.projectFromRow(ctx, row), nil
}

// SetInstructions atomically updates a project's standing worker and/or
// orchestrator instructions inside a single store write transaction.
func (m *Service) SetInstructions(ctx context.Context, id domain.ProjectID, in SetInstructionsInput) (Project, error) {
	if err := validateProjectID(id); err != nil {
		return Project{}, err
	}
	if in.AgentRules == nil && in.OrchestratorRules == nil {
		return Project{}, apierr.Invalid("INVALID_PROJECT_INSTRUCTIONS", "Provide agentRules and/or orchestratorRules", nil)
	}
	normalize := func(v *string) *string {
		if v == nil {
			return nil
		}
		if strings.TrimSpace(*v) == "" {
			empty := ""
			return &empty
		}
		s := *v
		return &s
	}
	row, ok, err := m.store.SetProjectInstructions(ctx, string(id), normalize(in.AgentRules), normalize(in.OrchestratorRules))
	if err != nil {
		return Project{}, configWriteError(err, "PROJECT_INSTRUCTIONS_UPDATE_FAILED", "Failed to update project instructions")
	}
	if !ok {
		return Project{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	m.refreshProjectFiles(ctx, row)
	return m.projectFromRow(ctx, row), nil
}

// TrackerIntake returns a project's issue intake settings.
func (m *Service) TrackerIntake(ctx context.Context, id domain.ProjectID) (domain.TrackerIntakeConfig, error) {
	got, err := m.Get(ctx, id)
	if err != nil || got.Project.Config == nil {
		return domain.TrackerIntakeConfig{}, err
	}
	return got.Project.Config.TrackerIntake, nil
}

// SetTrackerIntake replaces a project's issue intake settings and keeps its other settings.
func (m *Service) SetTrackerIntake(ctx context.Context, id domain.ProjectID, intake domain.TrackerIntakeConfig) error {
	got, err := m.Get(ctx, id)
	if err != nil {
		return err
	}
	var cfg domain.ProjectConfig
	if got.Project.Config != nil {
		cfg = *got.Project.Config
	}
	cfg.TrackerIntake = intake
	_, err = m.UpdateSettings(ctx, id, UpdateSettingsInput{DisplayName: got.Project.Name, Config: cfg})
	return err
}
