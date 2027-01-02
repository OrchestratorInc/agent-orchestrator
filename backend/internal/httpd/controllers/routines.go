package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/orchestratorevent"
	projectsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/project"
)

// RoutineStatusService is the controller-facing routine status contract.
type RoutineStatusService interface {
	List(ctx context.Context, projectID domain.ProjectID) ([]orchestratorevent.RoutineStatus, error)
}

// RoutinePauser pauses and resumes a project's routines.
type RoutinePauser interface {
	SetRoutinePaused(ctx context.Context, id domain.ProjectID, routineID string, paused bool) (projectsvc.Project, error)
}

// RoutinesController owns a project's /routines routes.
type RoutinesController struct {
	Svc    RoutineStatusService
	Pauser RoutinePauser
}

// Register mounts routine routes on r.
func (c *RoutinesController) Register(r chi.Router) {
	r.Get("/projects/{id}/routines", c.list)
	r.Post("/projects/{id}/routines/{routineId}/pause", c.pause)
}

// RoutineIDParam names a routine in the path.
type RoutineIDParam struct {
	RoutineID string `path:"routineId" description:"Routine id (rt_...)."`
}

// SetRoutinePausedRequest pauses (true) or resumes (false) a routine.
type SetRoutinePausedRequest struct {
	Paused bool `json:"paused"`
}

// SetRoutinePausedResponse is the routine's paused state after the change.
type SetRoutinePausedResponse struct {
	ID     string `json:"id"`
	Paused bool   `json:"paused"`
}

func (c *RoutinesController) pause(w http.ResponseWriter, r *http.Request) {
	if c.Pauser == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/projects/{id}/routines/{routineId}/pause")
		return
	}
	var req SetRoutinePausedRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	routineID := chi.URLParam(r, "routineId")
	if _, err := c.Pauser.SetRoutinePaused(r.Context(), domain.ProjectID(chi.URLParam(r, "id")), routineID, req.Paused); err != nil {
		envelope.WriteErrorWithCode(w, r, err, "ROUTINE_PAUSE_FAILED", "Unable to pause or resume the routine")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetRoutinePausedResponse{ID: routineID, Paused: req.Paused})
}

// routineCatchUpReported is what the deprecated catchUp field always reports, so older clients keep reading a value:
// "next" was the setting that ran every missed routine once Orchestrator was back, which is now the only behaviour.
const routineCatchUpReported = "next"

// RoutineResponse is one routine with its next and last runs.
type RoutineResponse struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Schedule      string `json:"schedule"`
	ScheduleText  string `json:"scheduleText" description:"The schedule in words, such as Weekdays at 9:00 am, followed by its time zone in brackets when the routine names one."`
	Timezone      string `json:"timezone,omitempty" description:"IANA time zone the schedule runs in: the routine's, or this machine's when it names none. Absent when the machine's has no known name."`
	Instruction   string `json:"instruction"`
	RunAs         string `json:"runAs" enum:"worker,orchestrator"`
	OnlyIfChanged bool   `json:"onlyIfChanged"`
	// CatchUp is deprecated: a missed run always runs once when Orchestrator is back, so it is always "next".
	CatchUp     string     `json:"catchUp" deprecated:"true" description:"Deprecated and ignored; always next. A routine whose scheduled time was missed always runs once when Orchestrator is back."`
	NextRunAt   *time.Time `json:"nextRunAt,omitempty"`
	LastRunAt   *time.Time `json:"lastRunAt,omitempty"`
	LastResult  string     `json:"lastResult,omitempty" enum:"woke,skipped_unchanged,held_paused,failed,missed" description:"What the last due run did. missed is only on runs recorded by older versions, which skipped a run past its catch-up window."`
	MissedCount int64      `json:"missedCount"`
	// Paused is set while the routine is paused; it has no next run then.
	Paused bool `json:"paused"`
	// ObjectiveManaged marks a routine Orchestrator set up for the objective. It is how the orchestrator works, so the
	// orchestrator's panels leave it out and show only what it brings.
	ObjectiveManaged bool `json:"objectiveManaged,omitempty"`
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
		out.Routines[i] = RoutineResponse{
			ID: s.Routine.ID, Name: s.Routine.Name, Schedule: s.Routine.Schedule, ScheduleText: s.ScheduleText, Timezone: s.Timezone,
			Instruction: s.Routine.Instruction, RunAs: string(s.Routine.RunAs.WithDefault()), OnlyIfChanged: s.Routine.ChangesOnly(),
			CatchUp: routineCatchUpReported, NextRunAt: timePtr(s.NextRunAt), LastRunAt: timePtr(s.Run.LastRunAt),
			LastResult: string(s.Run.LastResult), MissedCount: s.Run.MissedCount, Paused: s.Routine.Paused,
			ObjectiveManaged: s.Routine.ObjectiveManaged,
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
