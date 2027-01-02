package project

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitrun"
)

// GetResult is the discriminated result returned by Service.Get.
type GetResult struct {
	Status   string
	Project  *Project
	Degraded *Degraded
}

// AddInput is the body shape for POST /api/v1/projects.
type AddInput struct {
	Path               string                `json:"path"`
	ProjectID          *string               `json:"projectId,omitempty"`
	Name               *string               `json:"name,omitempty"`
	Config             *domain.ProjectConfig `json:"config,omitempty"`
	AsWorkspace        bool                  `json:"asWorkspace,omitempty"`
	ClonePreparationID string                `json:"clonePreparationId,omitempty"`
	// Repos, with no Path, creates a project whose root Orchestrator owns
	// under its data folder, holding these repos (possibly none).
	Repos []AddRepoInput `json:"repos,omitempty"`
	// NewOrchestrator, in Orchestrator V2, makes a new orchestrator with the
	// folder's repos when a project already uses that folder, instead of
	// failing with PATH_ALREADY_REGISTERED. V1 ignores it.
	NewOrchestrator bool `json:"newOrchestrator,omitempty"`
}

// CloneInput is the body shape for POST /api/v1/projects/clone. The daemon
// derives the checkout directory name from RemoteURL and creates it directly
// beneath DestinationParent before registering the resulting project.
type CloneInput struct {
	RemoteURL           string                `json:"remoteUrl" minLength:"1"`
	DestinationParent   string                `json:"destinationParent" minLength:"1"`
	ProjectID           *string               `json:"projectId,omitempty"`
	Name                *string               `json:"name,omitempty"`
	Config              *domain.ProjectConfig `json:"config,omitempty"`
	WorkspaceRemoteURLs []string              `json:"workspaceRemoteUrls,omitempty"`
}

// ClonePreparationResult is the checkout returned before project registration.
type ClonePreparationResult struct {
	Path          string `json:"path"`
	RemoteURL     string `json:"remoteUrl"`
	PreparationID string `json:"preparationId"`
}

// CloneProgressPhase names the git clone step a checkout is in.
type CloneProgressPhase = gitrun.Phase

// The steps a clone reports, in the order git reaches them.
const (
	ClonePhaseEnumeratingObjects = gitrun.PhaseEnumeratingObjects
	ClonePhaseCountingObjects    = gitrun.PhaseCountingObjects
	ClonePhaseCompressingObjects = gitrun.PhaseCompressingObjects
	ClonePhaseReceivingObjects   = gitrun.PhaseReceivingObjects
	ClonePhaseResolvingDeltas    = gitrun.PhaseResolvingDeltas
	ClonePhaseUpdatingFiles      = gitrun.PhaseUpdatingFiles
	ClonePhaseFilteringContent   = gitrun.PhaseFilteringContent
	// ClonePhaseRetrying starts another attempt after a temporary connection failure.
	ClonePhaseRetrying CloneProgressPhase = "retrying"
)

// CloneProgress reports the step a running clone has reached. It never
// carries git's own output: git can print the remote URL, which may hold
// credentials.
type CloneProgress struct {
	Phase CloneProgressPhase `json:"phase" enum:"enumerating_objects,counting_objects,compressing_objects,receiving_objects,resolving_deltas,updating_files,filtering_content,retrying"`
	// Attempt is the 1-based clone attempt the phase belongs to.
	Attempt int `json:"attempt" minimum:"1"`
	// Percent is how far git says the phase is, when it reports one.
	Percent *int `json:"percent,omitempty" minimum:"0" maximum:"100"`
	// Bytes is what has moved so far, for a session move only.
	Bytes int64 `json:"-"`
	// Done reports that nothing more happens to this repository now, for a session move only.
	Done bool `json:"-"`
}

// CloneDestination reports local destination readiness without contacting the remote.
type CloneDestination struct {
	RemoteURL      string `json:"remoteUrl"`
	Path           string `json:"path"`
	Exists         bool   `json:"exists"`
	CanUseExisting bool   `json:"canUseExisting"`
}

// ClonePreparationCleanupInput identifies a checkout created by prepare-clone
// that the user abandoned before project registration.
type ClonePreparationCleanupInput struct {
	Path          string `json:"path" minLength:"1"`
	PreparationID string `json:"preparationId" minLength:"1"`
	KeepCheckout  bool   `json:"keepCheckout,omitempty"`
}

// InitializeRepositoryInput is the body shape for POST /api/v1/projects/initialize.
type InitializeRepositoryInput struct {
	Path string `json:"path"`
	// Create makes Path, which must not exist yet, before initializing it: a
	// new, empty project. Missing parent folders are created too. The folder is
	// removed again when initialization fails.
	Create bool `json:"create,omitempty"`
	// CreateID names one create request, so a retry after a lost response
	// resumes the folder that request made instead of failing on PATH_EXISTS.
	// It is recorded in the new repository's local Git config; a folder that
	// does not carry it is never taken over.
	CreateID string `json:"createId,omitempty" maxLength:"64"`
}

// InitializeRepositoryResult reports the repository path initialized for onboarding.
type InitializeRepositoryResult struct {
	Path string `json:"path"`
}

// UpdateSettingsInput is the body shape for PUT /api/v1/projects/{id}. It
// atomically replaces the user-facing display name and per-project config.
// While an orchestrator owns an active Chat conversation, its agent and model
// are Chat-owned: storage retains the committed selection over this snapshot.
// Use the session provider-switch/settings APIs to change those fields.
type UpdateSettingsInput struct {
	DisplayName string               `json:"displayName" minLength:"1" maxLength:"100"`
	Config      domain.ProjectConfig `json:"config"`
}

// SetConfigInput is the body shape for PUT /api/v1/projects/{id}/config. Config
// replaces the project's stored config wholesale; a zero-value config clears it.
type SetConfigInput struct {
	Config domain.ProjectConfig `json:"config"`
	// BaseRevision, when set, refuses the write if the config changed since it was read (configRevision).
	BaseRevision string `json:"baseRevision,omitempty"`
}

// RemoveResult reports what DELETE /api/v1/projects/{id} actually did.
type RemoveResult struct {
	ProjectID         domain.ProjectID `json:"projectId"`
	RemovedStorageDir bool             `json:"removedStorageDir"`
}

// SetPermissionsInput remembers a project-wide policy for future sessions.
type SetPermissionsInput struct {
	SourceHarness domain.AgentHarness   `json:"sourceHarness,omitempty"`
	Permissions   domain.PermissionMode `json:"permissions" enum:"default,accept-edits,auto,bypass-permissions"`
}

// SetReviewsInput answers how the project's ready pull requests are reviewed. Reviewer reviews those the user was shown
// and every later one; without it, Ask says whether to ask the user about each.
type SetReviewsInput struct {
	Reviewer *domain.ReviewerConfig `json:"reviewer,omitempty"`
	Ask      bool                   `json:"ask"`
	PRURLs   []string               `json:"prUrls,omitempty" description:"The open pull requests the user agreed to. A running worker with any other open one keeps its own review settings."`
}

// SetInstructionsInput updates one or both per-project instruction fields
// without overwriting unrelated project configuration. Nil fields keep their
// current stored values; an empty or whitespace-only string clears that field.
type SetInstructionsInput struct {
	AgentRules        *string `json:"agentRules,omitempty"`
	OrchestratorRules *string `json:"orchestratorRules,omitempty"`
}
