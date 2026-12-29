package project

import "github.com/aoagents/agent-orchestrator/backend/internal/domain"

// Summary is the row shape returned by GET /api/v1/projects.
type Summary struct {
	ID                domain.ProjectID    `json:"id"`
	Name              string              `json:"name"`
	Path              string              `json:"path"`
	Kind              domain.ProjectKind  `json:"kind" enum:"single_repo,workspace,scratch"`
	SessionPrefix     string              `json:"sessionPrefix"`
	OrchestratorAgent domain.AgentHarness `json:"orchestratorAgent,omitempty"`
	ResolveError      string              `json:"resolveError,omitempty"`
	FolderMissing     bool                `json:"folderMissing"`
	// AutoSpawnPauses lists the harnesses whose automatic starts (tracker
	// intake, schedules) stopped after three identical failures in a row.
	AutoSpawnPauses []domain.AutoSpawnPause `json:"autoSpawnPauses,omitempty"`
	// Repo is the checkout's origin URL without credentials.
	Repo string `json:"repo"`
	// RepoKey identifies the repository across machines (see domain.RepositoryKey).
	// It is empty for workspace and scratch projects.
	RepoKey           string `json:"repoKey"`
	CurrentRepoKey    string `json:"currentRepoKey,omitempty"`
	IntakeMovePending bool   `json:"intakeMovePending,omitempty"`
	// RootManaged is set when Path is a git root Orchestrator owns: it holds
	// only Orchestrator's own files, so it is never a repo to work in.
	RootManaged bool `json:"rootManaged,omitempty"`
	// Bot is how Orchestrator V2 shows the project. V1 ignores it.
	Identity *IdentityView `json:"identity,omitempty"`
}

// Project is the full read-model returned by GET /api/v1/projects/{id}.
type Project struct {
	ID            domain.ProjectID      `json:"id"`
	Name          string                `json:"name"`
	Kind          domain.ProjectKind    `json:"kind" enum:"single_repo,workspace,scratch"`
	Path          string                `json:"path"`
	Repo          string                `json:"repo"`
	DefaultBranch string                `json:"defaultBranch"`
	Agent         string                `json:"agent,omitempty"`
	Config        *domain.ProjectConfig `json:"config,omitempty"`
	// ConfigRevision identifies the stored config; send it back as baseRevision to refuse overwriting a newer change.
	ConfigRevision string          `json:"configRevision,omitempty"`
	WorkspaceRepos []WorkspaceRepo `json:"workspaceRepos,omitempty"`
	FolderMissing  bool            `json:"folderMissing"`
	// RootManaged is set when Path is a git root Orchestrator owns; it only
	// holds Orchestrator's own files.
	RootManaged bool `json:"rootManaged,omitempty"`
	// Bot is how Orchestrator V2 shows the project. V1 ignores it.
	Identity *IdentityView `json:"identity,omitempty"`

	// OrchestratorMayApprovePullRequests is what
	// config.allowOrchestratorPullRequestApproval comes to with its default. A
	// daemon from before the setting leaves it out.
	OrchestratorMayApprovePullRequests *bool `json:"orchestratorMayApprovePullRequests,omitempty"`

	// CanonicalRepo is GitHub's current owner/name for a github.com Repo,
	// which differs from Repo's path after a rename or transfer. Omitted for
	// other hosts and while GitHub has not answered.
	CanonicalRepo string `json:"canonicalRepo,omitempty"`
	// CanonicalRepoID is GitHub's id for CanonicalRepo, which survives renames
	// and transfers. Omitted whenever CanonicalRepo is.
	CanonicalRepoID int64 `json:"canonicalRepoId,omitempty"`
	// CanonicalOwnerAvatarURL is GitHub's id-based avatar for CanonicalRepo's
	// owner. Login-based avatar URLs can answer with GitHub's placeholder.
	CanonicalOwnerAvatarURL string `json:"canonicalOwnerAvatarUrl,omitempty"`
}

// Degraded is returned in place of Project when project config failed to load.
type Degraded struct {
	ID           domain.ProjectID   `json:"id"`
	Name         string             `json:"name"`
	Kind         domain.ProjectKind `json:"kind" enum:"single_repo,workspace,scratch"`
	Path         string             `json:"path"`
	ResolveError string             `json:"resolveError"`
}

// WorkspaceRepo is the project-detail read shape for a registered child repo.
type WorkspaceRepo struct {
	Name         string `json:"name"`
	RelativePath string `json:"relativePath"`
	Repo         string `json:"repo"`
	GitStatus    string `json:"gitStatus,omitempty"`
	// SourcePath is where the repo lives when it is outside the project root.
	SourcePath string `json:"sourcePath,omitempty"`
	// Origin is "scan" for a repo found in the project folder, "added" for
	// one added through the repo API, or "project" for a single-repo
	// project's own folder.
	Origin string                     `json:"origin,omitempty" enum:"scan,added,project"`
	Setup  *domain.WorkspaceRepoSetup `json:"setup,omitempty"`
}
