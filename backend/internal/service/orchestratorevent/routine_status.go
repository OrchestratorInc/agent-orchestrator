package orchestratorevent

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/cron"
)

// RoutineStatus is a routine as the routines panel shows it.
type RoutineStatus struct {
	Routine      domain.OrchestratorRoutine
	ScheduleText string
	// Timezone is the zone it runs in, the machine's when the routine names none; empty when that has no known name.
	Timezone  string
	NextRunAt time.Time
	Run       domain.OrchestratorRoutineRun
}

// RoutineStatusStore is what routine statuses are read from.
type RoutineStatusStore interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListOrchestratorRoutineRuns(ctx context.Context) ([]domain.OrchestratorRoutineRun, error)
}

// RoutineStatuses lists a project's routines with their next and last runs.
type RoutineStatuses struct {
	store RoutineStatusStore
	now   func() time.Time
	loc   *time.Location
}

// NewRoutineStatuses constructs RoutineStatuses. now defaults to time.Now and loc to the machine's time zone.
func NewRoutineStatuses(store RoutineStatusStore, now func() time.Time, loc *time.Location) *RoutineStatuses {
	if now == nil {
		now = time.Now
	}
	if loc == nil {
		loc = time.Local
	}
	return &RoutineStatuses{store: store, now: now, loc: loc}
}

// List returns a project's routines in their configured order.
func (s *RoutineStatuses) List(ctx context.Context, projectID domain.ProjectID) ([]RoutineStatus, error) {
	project, ok, err := s.store.GetProject(ctx, string(projectID))
	if err != nil {
		return nil, errors.Errorf("read project %s: %w", projectID, err)
	}
	if !ok || !project.ArchivedAt.IsZero() {
		return nil, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	runs, err := s.store.ListOrchestratorRoutineRuns(ctx)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]domain.OrchestratorRoutineRun, len(runs))
	for _, run := range runs {
		byID[run.RoutineID] = run
	}
	now := s.now().In(s.loc)
	out := make([]RoutineStatus, 0, len(project.Config.Routines))
	for _, r := range project.Config.Routines {
		status := RoutineStatus{Routine: r, ScheduleText: cron.Describe(r.Schedule), Run: byID[r.ID]}
		if r.Timezone != "" {
			status.ScheduleText += " (" + r.Timezone + ")"
		}
		if zone := r.Location(s.loc).String(); zone != "Local" {
			status.Timezone = zone
		}
		if schedule, err := r.Cron(); err == nil && !r.Paused {
			status.NextRunAt = schedule.Next(now.In(r.Location(s.loc))).UTC()
		}
		out = append(out, status)
	}
	return out, nil
}
