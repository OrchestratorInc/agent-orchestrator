package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	goalsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/goal"
)

// GoalService is the goal operations exposed over HTTP.
type GoalService interface {
	Create(context.Context, goalsvc.CreateInput) (goalsvc.View, error)
	List(context.Context, domain.ProjectID) ([]goalsvc.View, error)
	Get(context.Context, domain.GoalID) (goalsvc.View, error)
	Update(context.Context, domain.GoalID, goalsvc.UpdateInput) (goalsvc.View, error)
	Delete(context.Context, domain.GoalID) error
	Start(context.Context, domain.GoalID) (goalsvc.View, error)
	Pause(context.Context, domain.GoalID) (goalsvc.View, error)
	Cancel(context.Context, domain.GoalID) (goalsvc.View, error)
	Replan(context.Context, domain.GoalID) (goalsvc.View, error)
	SetPlan(context.Context, domain.GoalID, goalsvc.PlanInput) (goalsvc.View, error)
	AddStep(context.Context, domain.GoalID, goalsvc.StepInput) (goalsvc.View, error)
	UpdateStep(context.Context, domain.GoalID, string, goalsvc.StepUpdateInput) (goalsvc.View, error)
	RetryStep(context.Context, domain.GoalID, string) (goalsvc.View, error)
	DeleteStep(context.Context, domain.GoalID, string) (goalsvc.View, error)
}

// GoalsController serves the /goals routes.
type GoalsController struct{ Svc GoalService }

// Register mounts the goal routes on r.
func (c *GoalsController) Register(r chi.Router) {
	r.Get("/goals", c.list)
	r.Post("/goals", c.create)
	r.Get("/goals/{goalId}", c.get)
	r.Patch("/goals/{goalId}", c.update)
	r.Delete("/goals/{goalId}", c.delete)
	r.Post("/goals/{goalId}/start", c.action("start", func(ctx context.Context, svc GoalService, id domain.GoalID) (goalsvc.View, error) {
		return svc.Start(ctx, id)
	}))
	r.Post("/goals/{goalId}/pause", c.action("pause", func(ctx context.Context, svc GoalService, id domain.GoalID) (goalsvc.View, error) {
		return svc.Pause(ctx, id)
	}))
	r.Post("/goals/{goalId}/cancel", c.action("cancel", func(ctx context.Context, svc GoalService, id domain.GoalID) (goalsvc.View, error) {
		return svc.Cancel(ctx, id)
	}))
	r.Post("/goals/{goalId}/replan", c.action("replan", func(ctx context.Context, svc GoalService, id domain.GoalID) (goalsvc.View, error) {
		return svc.Replan(ctx, id)
	}))
	r.Put("/goals/{goalId}/plan", c.setPlan)
	r.Post("/goals/{goalId}/steps", c.addStep)
	r.Patch("/goals/{goalId}/steps/{stepId}", c.updateStep)
	r.Delete("/goals/{goalId}/steps/{stepId}", c.deleteStep)
	r.Post("/goals/{goalId}/steps/{stepId}/retry", c.retryStep)
}

func goalID(r *http.Request) domain.GoalID { return domain.GoalID(chi.URLParam(r, "goalId")) }

func (c *GoalsController) unavailable(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if c.Svc != nil {
		return false
	}
	apispec.NotImplemented(w, r, method, path)
	return true
}

func (c *GoalsController) decode(w http.ResponseWriter, r *http.Request, out any) bool {
	if err := decodeJSONStrict(r, out); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return false
	}
	return true
}

func (c *GoalsController) reply(w http.ResponseWriter, r *http.Request, status int, view goalsvc.View, err error) {
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, status, GoalEnvelope{Goal: goalResponse(view)})
}

func (c *GoalsController) list(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "GET", "/api/v1/goals") {
		return
	}
	views, err := c.Svc.List(r.Context(), domain.ProjectID(r.URL.Query().Get("projectId")))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := ListGoalsResponse{Goals: make([]GoalResponse, len(views))}
	for i, view := range views {
		out.Goals[i] = goalResponse(view)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *GoalsController) create(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "POST", "/api/v1/goals") {
		return
	}
	var req CreateGoalRequest
	if !c.decode(w, r, &req) {
		return
	}
	view, err := c.Svc.Create(r.Context(), goalsvc.CreateInput{
		ProjectID: domain.ProjectID(req.ProjectID), Title: req.Title, Objective: req.Objective,
		AcceptanceCriteria: req.AcceptanceCriteria, RequireApproval: req.RequireApproval,
		PauseOnFailure: req.PauseOnFailure, MaxParallel: req.MaxParallel, Plan: req.Plan, Steps: stepInputs(req.Steps),
	})
	c.reply(w, r, http.StatusCreated, view, err)
}

func (c *GoalsController) get(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "GET", "/api/v1/goals/{goalId}") {
		return
	}
	view, err := c.Svc.Get(r.Context(), goalID(r))
	c.reply(w, r, http.StatusOK, view, err)
}

func (c *GoalsController) update(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "PATCH", "/api/v1/goals/{goalId}") {
		return
	}
	var req UpdateGoalRequest
	if !c.decode(w, r, &req) {
		return
	}
	view, err := c.Svc.Update(r.Context(), goalID(r), goalsvc.UpdateInput{
		Title: req.Title, Objective: req.Objective, AcceptanceCriteria: req.AcceptanceCriteria,
		RequireApproval: req.RequireApproval, PauseOnFailure: req.PauseOnFailure, MaxParallel: req.MaxParallel,
	})
	c.reply(w, r, http.StatusOK, view, err)
}

func (c *GoalsController) delete(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "DELETE", "/api/v1/goals/{goalId}") {
		return
	}
	if err := c.Svc.Delete(r.Context(), goalID(r)); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *GoalsController) action(name string, run func(context.Context, GoalService, domain.GoalID) (goalsvc.View, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c.unavailable(w, r, "POST", "/api/v1/goals/{goalId}/"+name) {
			return
		}
		view, err := run(r.Context(), c.Svc, goalID(r))
		c.reply(w, r, http.StatusOK, view, err)
	}
}

func (c *GoalsController) setPlan(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "PUT", "/api/v1/goals/{goalId}/plan") {
		return
	}
	var req SetGoalPlanRequest
	if !c.decode(w, r, &req) {
		return
	}
	view, err := c.Svc.SetPlan(r.Context(), goalID(r), goalsvc.PlanInput{Summary: req.Summary, Steps: stepInputs(req.Steps), Request: req.Request})
	c.reply(w, r, http.StatusOK, view, err)
}

func (c *GoalsController) addStep(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "POST", "/api/v1/goals/{goalId}/steps") {
		return
	}
	var req GoalStepInput
	if !c.decode(w, r, &req) {
		return
	}
	view, err := c.Svc.AddStep(r.Context(), goalID(r), stepInputs([]GoalStepInput{req})[0])
	c.reply(w, r, http.StatusCreated, view, err)
}

func (c *GoalsController) updateStep(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "PATCH", "/api/v1/goals/{goalId}/steps/{stepId}") {
		return
	}
	var req UpdateGoalStepRequest
	if !c.decode(w, r, &req) {
		return
	}
	in := goalsvc.StepUpdateInput{Title: req.Title, Detail: req.Detail, AcceptanceCriteria: req.AcceptanceCriteria, DependsOn: req.DependsOn, Note: req.Note}
	if req.Resolution != nil {
		resolution := domain.GoalStepResolution(*req.Resolution)
		in.Resolution = &resolution
	}
	view, err := c.Svc.UpdateStep(r.Context(), goalID(r), chi.URLParam(r, "stepId"), in)
	c.reply(w, r, http.StatusOK, view, err)
}

func (c *GoalsController) retryStep(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "POST", "/api/v1/goals/{goalId}/steps/{stepId}/retry") {
		return
	}
	view, err := c.Svc.RetryStep(r.Context(), goalID(r), chi.URLParam(r, "stepId"))
	c.reply(w, r, http.StatusOK, view, err)
}

func (c *GoalsController) deleteStep(w http.ResponseWriter, r *http.Request) {
	if c.unavailable(w, r, "DELETE", "/api/v1/goals/{goalId}/steps/{stepId}") {
		return
	}
	view, err := c.Svc.DeleteStep(r.Context(), goalID(r), chi.URLParam(r, "stepId"))
	c.reply(w, r, http.StatusOK, view, err)
}

func stepInputs(in []GoalStepInput) []goalsvc.StepInput {
	out := make([]goalsvc.StepInput, len(in))
	for i, step := range in {
		out[i] = goalsvc.StepInput{Key: step.Key, Title: step.Title, Detail: step.Detail, AcceptanceCriteria: step.AcceptanceCriteria, DependsOn: step.DependsOn}
	}
	return out
}

func goalResponse(view goalsvc.View) GoalResponse {
	out := GoalResponse{
		ID: string(view.ID), ProjectID: string(view.ProjectID), Title: view.Title, Objective: view.Objective,
		AcceptanceCriteria: view.AcceptanceCriteria, State: string(view.State), Status: string(view.Status),
		RequireApproval: view.RequireApproval, PauseOnFailure: view.PauseOnFailure, MaxParallel: view.MaxParallel,
		PlannerSessionID: string(view.PlannerSessionID), PlanSummary: view.PlanSummary, PlanRevision: view.PlanRevision,
		PlanRequest: view.PlanRequest, PlanError: view.PlanError,
		StepCounts: make(map[string]int, len(view.Counts)), Steps: make([]GoalStepResponse, len(view.Steps)),
		CreatedAt: view.CreatedAt, UpdatedAt: view.UpdatedAt,
	}
	for status, n := range view.Counts {
		out.StepCounts[string(status)] = n
	}
	for i, step := range view.Steps {
		deps := step.DependsOn
		if deps == nil {
			deps = []string{}
		}
		out.Steps[i] = GoalStepResponse{
			ID: step.ID, Key: step.Key, Position: step.Position, Title: step.Title, Detail: step.Detail,
			AcceptanceCriteria: step.AcceptanceCriteria, DependsOn: deps, Status: string(step.Status),
			Resolution: string(step.Resolution), ResolutionNote: step.ResolutionNote, Attempt: step.Attempt,
			SessionID: string(step.SessionID), Worker: goalWorkerResponse(step.Worker), UpdatedAt: step.UpdatedAt,
		}
	}
	return out
}

func goalWorkerResponse(w *goalsvc.WorkerView) *GoalWorkerResponse {
	if w == nil {
		return nil
	}
	sess := w.Session
	out := &GoalWorkerResponse{
		SessionID: string(sess.ID), ProjectID: string(sess.ProjectID), DisplayName: sess.DisplayName,
		Harness: string(sess.Harness), Status: string(sess.Status), DisplayStatus: string(sess.DisplayStatus),
		KanbanColumn: string(sess.KanbanColumn), ActivityState: string(sess.Activity.State), IsTerminated: sess.IsTerminated,
	}
	if sess.ProvisionState == domain.SessionProvisionFailed {
		out.StartError = sess.ProvisionError
		if out.StartError == "" {
			out.StartError = "The worker did not start."
		}
	}
	if pr := w.PR; pr != nil {
		state := "open"
		switch {
		case pr.Merged:
			state = "merged"
		case pr.Closed:
			state = "closed"
		case pr.Draft:
			state = "draft"
		}
		out.PR = &GoalWorkerPRResponse{URL: pr.URL, Number: pr.Number, State: state, CI: string(pr.CI)}
	}
	if report := w.LatestReport; report != nil {
		out.LatestReport = &GoalWorkerReportResponse{State: string(report.State), Note: report.Note, CreatedAt: report.CreatedAt}
	}
	return out
}
