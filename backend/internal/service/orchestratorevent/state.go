package orchestratorevent

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// StateStore is what an orchestrator's state is read from and written to.
type StateStore interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListOrchestratorRoutineRuns(ctx context.Context) ([]domain.OrchestratorRoutineRun, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ReplaceOrchestratorState(ctx context.Context, projectID domain.ProjectID, state domain.OrchestratorState, now time.Time) ([]string, error)
}

// States reads and replaces what moves with an orchestrator: its routines, open follow-ups and settings.
type States struct {
	store StateStore
	mode  func(context.Context) domain.OrchestratorMode
	zone  func(context.Context) string
}

// NewStates constructs States. zone names this machine's time zone.
func NewStates(store StateStore, mode func(context.Context) domain.OrchestratorMode, zone func(context.Context) string) *States {
	return &States{store: store, mode: mode, zone: zone}
}

// State is a project's orchestrator state. An open follow-up about a worker means nothing in another place, so it is
// only named.
func (s *States) State(ctx context.Context, projectID domain.ProjectID) (domain.OrchestratorState, error) {
	out := domain.OrchestratorState{Routines: []domain.CarriedRoutine{}, FollowUps: []domain.CarriedFollowUp{}, LeftOut: []string{}}
	project, err := s.project(ctx, projectID)
	if err != nil {
		return out, err
	}
	runs, err := s.store.ListOrchestratorRoutineRuns(ctx)
	if err != nil {
		return out, err
	}
	followUps, err := s.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return out, err
	}
	out.Settings = project.Config.CarriedSettings()
	byID := map[string]domain.OrchestratorRoutineRun{}
	for _, run := range runs {
		byID[run.RoutineID] = run
	}
	zone := s.zone(ctx)
	for _, r := range project.Config.Routines {
		out.Routines = append(out.Routines, r.Carried(byID[r.ID], zone, time.Local, time.Now()))
	}
	for _, f := range followUps {
		switch {
		case f.Status != domain.FollowUpOpen:
		case f.TargetSessionID != "":
			out.LeftOut = append(out.LeftOut, f.Instruction)
		default:
			out.FollowUps = append(out.FollowUps, f.Carried())
		}
	}
	return out, nil
}

// Replace makes a project's orchestrator state the given one. A project with a running orchestrator is refused.
func (s *States) Replace(ctx context.Context, projectID domain.ProjectID, state domain.OrchestratorState) (domain.OrchestratorState, error) {
	if _, err := s.project(ctx, projectID); err != nil {
		return state, err
	}
	leftOut, err := s.store.ReplaceOrchestratorState(ctx, projectID, state, time.Now().UTC())
	switch {
	case errors.Is(err, domain.ErrOrchestratorRunning):
		return state, apierr.Conflict("ORCHESTRATOR_RUNNING", "This project already has a running orchestrator on this computer.", nil)
	case errors.Is(err, domain.ErrProjectConfigUnreadable):
		return state, apierr.Conflict("PROJECT_CONFIG_UNREADABLE", "The saved settings can't be read, so nothing was saved. They were left as they are.", nil)
	case errors.Is(err, domain.ErrInvalidOrchestratorState):
		return state, apierr.Invalid("INVALID_ORCHESTRATOR_STATE", err.Error(), nil)
	case err != nil:
		return state, err
	}
	out, err := s.State(ctx, projectID)
	out.LeftOut = leftOut
	return out, err
}

func (s *States) project(ctx context.Context, projectID domain.ProjectID) (domain.ProjectRecord, error) {
	project, ok, err := s.store.GetProject(ctx, string(projectID))
	if err != nil {
		return project, errors.Errorf("read project %s: %w", projectID, err)
	}
	if !ok || !project.ArchivedAt.IsZero() {
		return project, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if s.mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return project, apierr.Conflict("ORCHESTRATOR_V2_REQUIRED", "Turn on Orchestrator V2 on this computer first.", nil)
	}
	return project, nil
}
