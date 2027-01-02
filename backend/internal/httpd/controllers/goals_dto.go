package controllers

import "time"

// GoalIDParam names one goal in a route.
type GoalIDParam struct {
	GoalID string `path:"goalId" description:"Goal identifier."`
}

// GoalStepParam names one step of a goal in a route.
type GoalStepParam struct {
	GoalID string `path:"goalId" description:"Goal identifier."`
	StepID string `path:"stepId" description:"Step identifier or step key."`
}

// ListGoalsQuery filters goals by project.
type ListGoalsQuery struct {
	ProjectID string `query:"projectId" description:"Only this project's goals. Empty lists every goal."`
}

// GoalStepInput is one step as the planner or a person writes it.
type GoalStepInput struct {
	Key                string   `json:"key,omitempty" description:"Stable slug for the step. Derived from the title when empty."`
	Title              string   `json:"title"`
	Detail             string   `json:"detail,omitempty" description:"The worker's task."`
	AcceptanceCriteria string   `json:"acceptanceCriteria,omitempty"`
	DependsOn          []string `json:"dependsOn,omitempty" description:"Keys of the steps this one waits for."`
}

// CreateGoalRequest creates a goal.
type CreateGoalRequest struct {
	ProjectID          string          `json:"projectId"`
	Title              string          `json:"title,omitempty"`
	Objective          string          `json:"objective"`
	AcceptanceCriteria string          `json:"acceptanceCriteria,omitempty"`
	RequireApproval    *bool           `json:"requireApproval,omitempty" description:"Wait for the user to start a written plan. Defaults to true."`
	PauseOnFailure     bool            `json:"pauseOnFailure,omitempty"`
	MaxParallel        int             `json:"maxParallel,omitempty" description:"Workers that may run at once, 1 to 10. Defaults to 3."`
	Plan               *bool           `json:"plan,omitempty" description:"Ask the project's orchestrator to plan the goal. Defaults to true; ignored when steps are given."`
	Steps              []GoalStepInput `json:"steps,omitempty"`
}

// UpdateGoalRequest edits a goal. Absent fields are unchanged.
type UpdateGoalRequest struct {
	Title              *string `json:"title,omitempty"`
	Objective          *string `json:"objective,omitempty"`
	AcceptanceCriteria *string `json:"acceptanceCriteria,omitempty"`
	RequireApproval    *bool   `json:"requireApproval,omitempty"`
	PauseOnFailure     *bool   `json:"pauseOnFailure,omitempty"`
	MaxParallel        *int    `json:"maxParallel,omitempty"`
}

// SetGoalPlanRequest replaces a goal's plan, matching steps by key.
type SetGoalPlanRequest struct {
	Summary string          `json:"summary,omitempty"`
	Steps   []GoalStepInput `json:"steps"`
	Request *int            `json:"request,omitempty" description:"The plan request this plan answers (the goal's planRequest). A plan for an earlier request is refused with GOAL_PLAN_STALE. Omit it to edit the plan by hand."`
}

// UpdateGoalStepRequest edits a step or records its outcome. Absent fields are unchanged.
type UpdateGoalStepRequest struct {
	Title              *string   `json:"title,omitempty"`
	Detail             *string   `json:"detail,omitempty"`
	AcceptanceCriteria *string   `json:"acceptanceCriteria,omitempty"`
	DependsOn          *[]string `json:"dependsOn,omitempty"`
	Resolution         *string   `json:"resolution,omitempty" enum:"open,done,failed,skipped"`
	Note               *string   `json:"note,omitempty"`
}

// GoalWorkerPRResponse is the pull request a step's worker opened.
type GoalWorkerPRResponse struct {
	URL    string `json:"url"`
	Number int    `json:"number"`
	State  string `json:"state" enum:"open,draft,merged,closed"`
	CI     string `json:"ci,omitempty"`
}

// GoalWorkerReportResponse is a step worker's latest report with a state.
type GoalWorkerReportResponse struct {
	State     string    `json:"state" enum:"checkpoint,needs_input,stuck,done"`
	Note      string    `json:"note,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// GoalWorkerResponse is what a step shows about its worker session.
type GoalWorkerResponse struct {
	SessionID     string `json:"sessionId"`
	ProjectID     string `json:"projectId"`
	DisplayName   string `json:"displayName,omitempty"`
	Harness       string `json:"harness,omitempty"`
	Status        string `json:"status"`
	DisplayStatus string `json:"displayStatus"`
	KanbanColumn  string `json:"kanbanColumn"`
	ActivityState string `json:"activityState"`
	IsTerminated  bool   `json:"isTerminated"`
	// StartError explains why the worker's session never finished starting.
	StartError   string                    `json:"startError,omitempty"`
	PR           *GoalWorkerPRResponse     `json:"pr,omitempty"`
	LatestReport *GoalWorkerReportResponse `json:"latestReport,omitempty"`
}

// GoalStepResponse is one step with its derived status.
type GoalStepResponse struct {
	ID                 string              `json:"id"`
	Key                string              `json:"key"`
	Position           int                 `json:"position"`
	Title              string              `json:"title"`
	Detail             string              `json:"detail"`
	AcceptanceCriteria string              `json:"acceptanceCriteria"`
	DependsOn          []string            `json:"dependsOn"`
	Status             string              `json:"status" enum:"pending,blocked,ready,working,needs_you,in_review,ready_to_merge,done,failed,skipped" description:"Derived at read time from the worker's session, PR and report facts."`
	Resolution         string              `json:"resolution" enum:"open,done,failed,skipped"`
	ResolutionNote     string              `json:"resolutionNote,omitempty"`
	Attempt            int                 `json:"attempt"`
	SessionID          string              `json:"sessionId,omitempty"`
	Worker             *GoalWorkerResponse `json:"worker,omitempty"`
	UpdatedAt          time.Time           `json:"updatedAt"`
}

// GoalResponse is a goal with its plan.
type GoalResponse struct {
	ID                 string `json:"id"`
	ProjectID          string `json:"projectId"`
	Title              string `json:"title"`
	Objective          string `json:"objective"`
	AcceptanceCriteria string `json:"acceptanceCriteria"`
	State              string `json:"state" enum:"planning,review,running,paused,cancelled"`
	Status             string `json:"status" enum:"planning,review,running,paused,cancelled,done,blocked" description:"Derived from the state and the steps."`
	RequireApproval    bool   `json:"requireApproval"`
	PauseOnFailure     bool   `json:"pauseOnFailure"`
	MaxParallel        int    `json:"maxParallel"`
	PlannerSessionID   string `json:"plannerSessionId,omitempty"`
	PlanSummary        string `json:"planSummary,omitempty"`
	PlanRevision       int    `json:"planRevision"`
	// PlanRequest numbers the plan requests; a replan asks with the next one.
	PlanRequest int `json:"planRequest"`
	// PlanError is why the orchestrator could not be asked for a plan yet. AO keeps trying.
	PlanError  string             `json:"planError,omitempty"`
	StepCounts map[string]int     `json:"stepCounts"`
	Steps      []GoalStepResponse `json:"steps"`
	CreatedAt  time.Time          `json:"createdAt"`
	UpdatedAt  time.Time          `json:"updatedAt"`
}

// GoalEnvelope wraps one goal.
type GoalEnvelope struct {
	Goal GoalResponse `json:"goal"`
}

// ListGoalsResponse lists goals, newest first.
type ListGoalsResponse struct {
	Goals []GoalResponse `json:"goals"`
}
