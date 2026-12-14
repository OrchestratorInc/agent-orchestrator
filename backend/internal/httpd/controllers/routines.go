package controllers

import (
	"context"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
)

// RoutineStatusService is the controller-facing routine status contract.
type RoutineStatusService interface {
	List(ctx context.Context, projectID domain.ProjectID) ([]orchestratorevent.RoutineStatus, error)
}

// RoutinesController owns a project's /routines routes.
type RoutinesController struct{ Svc RoutineStatusService }

// Register mounts routine routes on r.
func (c *RoutinesController) Register(r chi.Router) {
	r.Get("/projects/{id}/routines", c.list)
}

// RoutineResponse is one routine with its next and last runs.
type RoutineResponse struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Schedule      string `json:"schedule"`
	ScheduleText  string `json:"scheduleText"`
	Instruction   string `json:"instruction"`
	RunAs         string `json:"runAs" enum:"worker,orchestrator"`
	OnlyIfChanged bool   `json:"onlyIfChanged"`
	// CatchUp is how late a missed run may still happen; "next" means until the next scheduled time.
	CatchUp     string     `json:"catchUp"`
	NextRunAt   *time.Time `json:"nextRunAt,omitempty"`
	LastRunAt   *time.Time `json:"lastRunAt,omitempty"`
	LastResult  string     `json:"lastResult,omitempty" enum:"woke,skipped_unchanged,held_paused,failed,missed"`
	MissedCount int64      `json:"missedCount"`
}

// ListRoutinesResponse lists a project's routines.
type ListRoutinesResponse struct {
	Routines []RoutineResponse `json:"routines"`
}

func (c *RoutinesController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/projects/{id}/routines")
		return
	}
	statuses, err := c.Svc.List(r.Context(), domain.ProjectID(chi.URLParam(r, "id")))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "ROUTINE_LIST_FAILED", "Unable to list routines")
		return
	}
	out := ListRoutinesResponse{Routines: make([]RoutineResponse, len(statuses))}
	for i, s := range statuses {
		catchUp := s.Routine.CatchUp
		if catchUp == "" {
			catchUp = domain.RoutineCatchUpNext
		}
		out.Routines[i] = RoutineResponse{
			ID: s.Routine.ID, Name: s.Routine.Name, Schedule: s.Routine.Schedule, ScheduleText: s.ScheduleText,
			Instruction: s.Routine.Instruction, RunAs: string(s.Routine.RunAs.WithDefault()), OnlyIfChanged: s.Routine.ChangesOnly(),
			CatchUp: catchUp, NextRunAt: timePtr(s.NextRunAt), LastRunAt: timePtr(s.Run.LastRunAt),
			LastResult: string(s.Run.LastResult), MissedCount: s.Run.MissedCount,
		}
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func timePtr(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}
