package domain

import (
	"path/filepath"
	"strings"
	"time"
)

const (
	// ProjectKindSingleRepo is the existing one-repository project shape.
	ProjectKindSingleRepo ProjectKind = "single_repo"
	// ProjectKindWorkspace is a parent root-as-repo plus child repositories.
	ProjectKindWorkspace ProjectKind = "workspace"
	// ProjectKindScratch is AO-managed plain-directory work for first-run use.
	ProjectKindScratch ProjectKind = "scratch"
	// RootWorkspaceRepoName is the reserved repo_name used for the parent root repo.
	RootWorkspaceRepoName = "__root__"
)

// ProjectKind describes how a registered project materialises session workspaces.
type ProjectKind string

// WithDefault returns ProjectKindSingleRepo when the stored value predates the kind column.
func (k ProjectKind) WithDefault() ProjectKind {
	if k == "" {
		return ProjectKindSingleRepo
	}
	return k
}

// ProjectRecord is the durable project registry row used by storage and services.
type ProjectRecord struct {
	ID            string
	Path          string
	RepoOriginURL string
	DisplayName   string
	RegisteredAt  time.Time
	ArchivedAt    time.Time
	Kind          ProjectKind
	// RootManaged is set when Path is a git root Orchestrator owns, so it may
	// commit to the root's .gitignore.
	RootManaged bool
	// OrchestratorID is the orchestrator's permanent id, a UUID set the first
	// time the project is used in Orchestrator V2 and never changed.
	OrchestratorID string
	// IdentityRevision counts changes to the orchestrator's name, objective and
	// repos, so an orchestrator can be told of them on its next turn.
	IdentityRevision int64
	// DefaultColor is the color the orchestrator shows while the user has chosen none, saved once so it never moves.
	DefaultColor string
	// Config holds the typed per-project configuration AO resolves at spawn. An
	// IsZero value means unset.
	Config ProjectConfig
	// ConfigRevision identifies the stored config, so a read-edit-write can refuse to overwrite a newer change.
	ConfigRevision string
}

// GitStatus tracks whether a workspace child is a usable git repository
// (ready) or still needs `git init` (needs_init).
type GitStatus string

const (
	// GitStatusReady marks a workspace child as a usable git repository.
	GitStatusReady GitStatus = "ready"
	// GitStatusNeedsInit marks a workspace child that still requires git init.
	GitStatusNeedsInit GitStatus = "needs_init"
)

// WithDefault returns GitStatusReady when the stored value is empty, so callers
// that construct WorkspaceRepoRecord without populating GitStatus (e.g. devimport)
// still satisfy the NOT NULL CHECK constraint on workspace_repos.git_status.
func (g GitStatus) WithDefault() GitStatus {
	if g == "" {
		return GitStatusReady
	}
	return g
}

// WorkspaceRepoRecord is a child repo registered under a workspace project.
// The root repo itself is represented by ProjectRecord and by session_worktrees
// rows using RootWorkspaceRepoName; workspace_repos contains direct children.
type WorkspaceRepoRecord struct {
	ProjectID     ProjectID
	Name          string
	RelativePath  string
	RepoOriginURL string
	DefaultBranch string
	RegisteredAt  time.Time
	GitStatus     GitStatus
	// SourcePath is the repo's absolute location when it lives outside the
	// project root. Empty means Path/RelativePath.
	SourcePath string
	Setup      WorkspaceRepoSetup
	Origin     WorkspaceRepoOrigin
}

// SourcePathUnder returns where the repo's source lives for a project rooted at
// root: SourcePath when set, otherwise root/RelativePath.
func (r WorkspaceRepoRecord) SourcePathUnder(root string) string {
	if r.SourcePath != "" {
		return r.SourcePath
	}
	return filepath.Join(root, filepath.FromSlash(r.RelativePath))
}

// WorkspaceRepoOrigin says who owns a workspace_repos row: a rescan of the root
// folder, or the add/remove repo API.
type WorkspaceRepoOrigin string

const (
	// WorkspaceRepoOriginScan rows are found by scanning the project root.
	WorkspaceRepoOriginScan WorkspaceRepoOrigin = "scan"
	// WorkspaceRepoOriginAdded rows are added through the repo API.
	WorkspaceRepoOriginAdded WorkspaceRepoOrigin = "added"
)

// WithDefault returns WorkspaceRepoOriginScan when the value is unset.
func (o WorkspaceRepoOrigin) WithDefault() WorkspaceRepoOrigin {
	if o == "" {
		return WorkspaceRepoOriginScan
	}
	return o
}

// WorkspaceRepoSetup is the per-repo setup applied inside the repo's checkout,
// after the project's own setup.
type WorkspaceRepoSetup struct {
	Env        map[string]string `json:"env,omitempty"`
	Symlinks   []string          `json:"symlinks,omitempty"`
	PostCreate []string          `json:"postCreate,omitempty"`
	PreRemove  []string          `json:"preRemove,omitempty"`
}

// IsZero reports a setup with nothing in it.
func (s WorkspaceRepoSetup) IsZero() bool {
	return len(s.Env) == 0 && len(s.Symlinks) == 0 && len(s.PostCreate) == 0 && len(s.PreRemove) == 0
}

// SessionWorkspaceLayout is the folder shape a session was created with. Empty
// means the session predates the column and follows its project's kind.
type SessionWorkspaceLayout string

const (
	// SessionWorkspaceLayoutSingle is one checkout of a single repo.
	SessionWorkspaceLayoutSingle SessionWorkspaceLayout = "single"
	// SessionWorkspaceLayoutNested is a root checkout with child repos inside.
	SessionWorkspaceLayoutNested SessionWorkspaceLayout = "nested"
	// SessionWorkspaceLayoutScratch is a plain folder with no repo.
	SessionWorkspaceLayoutScratch SessionWorkspaceLayout = "scratch"
)

// WorkspaceLayout returns the session layout a project of this kind creates.
func (k ProjectKind) WorkspaceLayout() SessionWorkspaceLayout {
	switch k.WithDefault() {
	case ProjectKindWorkspace:
		return SessionWorkspaceLayoutNested
	case ProjectKindScratch:
		return SessionWorkspaceLayoutScratch
	default:
		return SessionWorkspaceLayoutSingle
	}
}

// WorkspaceIgnorePattern returns the root-anchored gitignore pattern that
// matches exactly the folder at rel. Glob characters, backslashes and spaces
// are escaped, so a folder named "notes[1]" never matches "notes1".
func WorkspaceIgnorePattern(rel string) string {
	var b strings.Builder
	b.WriteByte('/')
	for _, r := range filepath.ToSlash(rel) {
		switch r {
		case '\\', '*', '?', '[', ' ':
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	b.WriteByte('/')
	return b.String()
}

// SessionWorktreeRecord tracks one repo worktree in a session. Workspace
// projects create one root row plus one child row per WorkspaceRepoRecord.
type SessionWorktreeRecord struct {
	SessionID    SessionID
	RepoName     string
	Branch       string
	BaseSHA      string
	BaseRef      string
	CreationSHA  string
	WorktreePath string
	// RepoPath is the source repo the worktree was made from. Empty on rows
	// written before it was recorded.
	RepoPath     string
	PreservedRef string
	// ponytail: State mirrors session_worktrees.state, an enum that is unused
	// multi-repo scaffolding. The save/restore lifecycle reads and writes only
	// PreservedRef and row presence; State is never set by any live code path
	// and always resolves to the column default ('active' on insert). Wire it
	// when multi-repo worktree lifecycle states actually ship.
	State string
}
