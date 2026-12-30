package project

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Store is the durable project persistence surface required by Service.
type Store interface {
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
	CountProjectsIncludingArchived(ctx context.Context) (int, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	FindProjectByPath(ctx context.Context, path string) (domain.ProjectRecord, bool, error)
	UpsertProject(ctx context.Context, row domain.ProjectRecord) error
	UpsertWorkspaceProject(ctx context.Context, row domain.ProjectRecord, repos []domain.WorkspaceRepoRecord) error
	ListWorkspaceRepos(ctx context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error)
	UpdateProjectSettingsAt(ctx context.Context, id, baseRevision, displayName string, config domain.ProjectConfig) (bool, error)
	WithChatOrchestratorSelection(ctx context.Context, id string, config domain.ProjectConfig) (domain.ProjectConfig, error)
	SetProjectPermissions(ctx context.Context, id string, permissions domain.PermissionMode) (domain.ProjectRecord, bool, error)
	SetProjectReviews(ctx context.Context, id string, reviewer *domain.ReviewerConfig, ask bool, prURLs []string, now time.Time) (domain.ProjectRecord, bool, error)
	HasWorkerReviewerPermissions(ctx context.Context, id domain.ProjectID, prURLs []string) (bool, error)
	SetProjectInstructions(ctx context.Context, id string, agentRules, orchestratorRules *string) (domain.ProjectRecord, bool, error)
	ArchiveProject(ctx context.Context, id string, at time.Time) (bool, error)
	OwnProjectRoot(ctx context.Context, change domain.OwnedRootChange) error
	AddWorkspaceRepo(ctx context.Context, projectID string, repo domain.WorkspaceRepoRecord) error
	RemoveAddedWorkspaceRepo(ctx context.Context, projectID, name string) (bool, error)
	UpdateWorkspaceRepoSetup(ctx context.Context, projectID, name string, setup domain.WorkspaceRepoSetup) (bool, error)
	ReplaceProjectConfig(ctx context.Context, id string, config domain.ProjectConfig) (bool, error)
	ReplaceProjectConfigAt(ctx context.Context, id, baseRevision string, config domain.ProjectConfig) (bool, error)
	SetProjectIdentity(ctx context.Context, id string, identity domain.OrchestratorIdentity, morningBrief *bool) (bool, error)
	EnsureProjectOrchestratorID(ctx context.Context, id string) (string, error)
	ListRepositoryRenames(ctx context.Context) ([]domain.RepositoryRename, error)
	AddMoveCloneFolder(ctx context.Context, path string, at time.Time) error
	RemoveMoveCloneFolder(ctx context.Context, path string) error
	ListMoveCloneFolders(ctx context.Context) ([]string, error)
}
