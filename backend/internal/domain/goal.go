package domain

import (
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// GoalID identifies one goal.
type GoalID string

// GoalState is the durable intent of a goal, changed only by explicit actions.
type GoalState string

// Goal states.
const (
	GoalPlanning  GoalState = "planning"
	GoalReview    GoalState = "review"
	GoalRunning   GoalState = "running"
	GoalPaused    GoalState = "paused"
	GoalCancelled GoalState = "cancelled"
)

// GoalStatus is a goal's derived display status. It is never stored.
type GoalStatus string

// Goal statuses: the states, plus done and blocked derived from the steps.
const (
	GoalStatusPlanning  GoalStatus = "planning"
	GoalStatusReview    GoalStatus = "review"
	GoalStatusRunning   GoalStatus = "running"
	GoalStatusPaused    GoalStatus = "paused"
	GoalStatusCancelled GoalStatus = "cancelled"
	GoalStatusDone      GoalStatus = "done"
	GoalStatusBlocked   GoalStatus = "blocked"
)

// GoalStepResolution is an explicit outcome for a step. Open means derive it.
type GoalStepResolution string

// Step resolutions.
const (
	GoalStepOpen    GoalStepResolution = "open"
	GoalStepDone    GoalStepResolution = "done"
	GoalStepFailed  GoalStepResolution = "failed"
	GoalStepSkipped GoalStepResolution = "skipped"
)

// Valid reports whether r is a known resolution.
func (r GoalStepResolution) Valid() bool {
	switch r {
	case GoalStepOpen, GoalStepDone, GoalStepFailed, GoalStepSkipped:
		return true
	}
	return false
}

// GoalStepStatus is a step's derived display status. It is never stored.
type GoalStepStatus string

// Step statuses.
const (
	StepPending      GoalStepStatus = "pending"
	StepBlocked      GoalStepStatus = "blocked"
	StepReady        GoalStepStatus = "ready"
	StepWorking      GoalStepStatus = "working"
	StepNeedsYou     GoalStepStatus = "needs_you"
	StepInReview     GoalStepStatus = "in_review"
	StepReadyToMerge GoalStepStatus = "ready_to_merge"
	StepDone         GoalStepStatus = "done"
	StepFailed       GoalStepStatus = "failed"
	StepSkipped      GoalStepStatus = "skipped"
)

// Satisfied reports whether a step in this status lets its dependents start.
func (s GoalStepStatus) Satisfied() bool {
	return s == StepDone || s == StepSkipped || s == StepReadyToMerge
}

// Goal limits.
const (
	GoalMaxSteps          = 30
	GoalMaxParallelLimit  = 10
	GoalDefaultParallel   = 3
	GoalTitleMax          = 200
	GoalObjectiveMax      = 8000
	GoalCriteriaMax       = 4000
	GoalStepDetailMax     = 8000
	GoalStepKeyMax        = 64
	GoalResolutionNoteMax = 1000
)

// Goal is one user objective and its planning settings.
type Goal struct {
	ID                 GoalID
	ProjectID          ProjectID
	Title              string
	Objective          string
	AcceptanceCriteria string
	State              GoalState
	RequireApproval    bool
	PauseOnFailure     bool
	MaxParallel        int
	PlannerSessionID   SessionID
	PlanSummary        string
	PlanRevision       int
	// PlanRequest numbers the plan requests: a replan asks again with the
	// next number, and a plan saved for an earlier one is refused.
	PlanRequest int
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// GoalStep is one unit of a goal's plan, served by at most one worker per attempt.
type GoalStep struct {
	ID                     string
	GoalID                 GoalID
	Key                    string
	Position               int
	Title                  string
	Detail                 string
	AcceptanceCriteria     string
	DependsOn              []string
	SessionID              SessionID
	Resolution             GoalStepResolution
	ResolutionNote         string
	Attempt                int
	ReplanRequestedAttempt int
	// FailureSeenAttempt is the attempt whose failure the runner handled.
	FailureSeenAttempt int
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// Started reports whether a worker ever served this step's current attempt or it was resolved.
func (s GoalStep) Started() bool {
	return s.SessionID != "" || s.Resolution != GoalStepOpen
}

var goalStepKeyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)

// ValidGoalStepKey reports whether key is a usable step key.
func ValidGoalStepKey(key string) bool {
	return len(key) <= GoalStepKeyMax && goalStepKeyPattern.MatchString(key)
}

// GoalStepKeyFromTitle derives a step key from a title.
func GoalStepKeyFromTitle(title string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.ToLower(title) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
			dash = false
		case b.Len() > 0 && !dash:
			b.WriteByte('-')
			dash = true
		}
		if b.Len() >= 40 {
			break
		}
	}
	key := strings.Trim(b.String(), "-")
	if key == "" {
		key = "step"
	}
	return key
}

// ValidateGoalPlan checks a plan's steps: count, keys, sizes and that the
// dependencies name known steps without a cycle.
func ValidateGoalPlan(steps []GoalStep) error {
	if len(steps) == 0 {
		return errors.Errorf("a plan needs at least one step")
	}
	if len(steps) > GoalMaxSteps {
		return errors.Errorf("a plan can have at most %d steps", GoalMaxSteps)
	}
	keys := make(map[string]int, len(steps))
	ids := make(map[string]int, len(steps))
	for i, step := range steps {
		if step.ID != "" {
			ids[step.ID] = i
		}
	}
	for i, step := range steps {
		if j, ok := ids[step.Key]; ok && j != i {
			return errors.Errorf("step key %q is another step's ID", step.Key)
		}
		if !ValidGoalStepKey(step.Key) {
			return errors.Errorf("step %d: key %q must be lowercase letters, digits, '.', '_' or '-'", i+1, step.Key)
		}
		if _, dup := keys[step.Key]; dup {
			return errors.Errorf("step key %q is used twice", step.Key)
		}
		keys[step.Key] = i
		if err := ValidateGoalStepText(step); err != nil {
			return errors.Errorf("step %q: %w", step.Key, err)
		}
	}
	for _, step := range steps {
		for _, dep := range step.DependsOn {
			if dep == step.Key {
				return errors.Errorf("step %q depends on itself", step.Key)
			}
			if _, ok := keys[dep]; !ok {
				return errors.Errorf("step %q depends on unknown step %q", step.Key, dep)
			}
		}
	}
	if cycle := goalPlanCycle(steps); cycle != "" {
		return errors.Errorf("the dependencies form a cycle through %q", cycle)
	}
	return nil
}

// ValidateGoalStepText checks one step's title and text sizes.
func ValidateGoalStepText(step GoalStep) error {
	title := strings.TrimSpace(step.Title)
	if title == "" || len(title) > GoalTitleMax {
		return errors.Errorf("title must be 1 to %d characters", GoalTitleMax)
	}
	if len(step.Detail) > GoalStepDetailMax {
		return errors.Errorf("detail must be at most %d characters", GoalStepDetailMax)
	}
	if len(step.AcceptanceCriteria) > GoalCriteriaMax {
		return errors.Errorf("acceptance criteria must be at most %d characters", GoalCriteriaMax)
	}
	return nil
}

func goalPlanCycle(steps []GoalStep) string {
	deps := make(map[string][]string, len(steps))
	for _, step := range steps {
		deps[step.Key] = step.DependsOn
	}
	const (
		unvisited = iota
		visiting
		visited
	)
	state := make(map[string]int, len(steps))
	var visit func(string) string
	visit = func(key string) string {
		switch state[key] {
		case visiting:
			return key
		case visited:
			return ""
		}
		state[key] = visiting
		for _, dep := range deps[key] {
			if cycle := visit(dep); cycle != "" {
				return cycle
			}
		}
		state[key] = visited
		return ""
	}
	for _, step := range steps {
		if cycle := visit(step.Key); cycle != "" {
			return cycle
		}
	}
	return ""
}

// GoalWorkerFacts are the facts about a step's worker that its status reads.
type GoalWorkerFacts struct {
	Status       SessionStatus
	KanbanColumn KanbanColumn
	LatestReport ReportState
	HasOpenPR    bool
	// StartFailed is true when the worker's session never finished starting.
	StartFailed bool
	// Gone is true when the worker's session was deleted before the step's
	// outcome was recorded.
	Gone bool
}

// DeriveGoalStepStatus derives one step's status. worker is nil when the step
// has no worker or the worker could not be read.
func DeriveGoalStepStatus(step GoalStep, goalState GoalState, depsSatisfied bool, worker *GoalWorkerFacts) GoalStepStatus {
	switch step.Resolution {
	case GoalStepSkipped:
		return StepSkipped
	case GoalStepDone:
		return StepDone
	case GoalStepFailed:
		return StepFailed
	}
	if step.SessionID == "" || worker == nil {
		if step.SessionID != "" {
			return StepWorking
		}
		if goalState != GoalRunning {
			return StepPending
		}
		if !depsSatisfied {
			return StepBlocked
		}
		return StepReady
	}
	switch {
	case worker.Status == StatusMerged:
		return StepDone
	case worker.LatestReport == ReportDone && !worker.HasOpenPR:
		return StepDone
	case worker.Status == StatusNeedsInput || worker.LatestReport == ReportNeedsInput || worker.LatestReport == ReportStuck:
		return StepNeedsYou
	case worker.Gone || worker.Status == StatusTerminated || worker.Status == StatusExited || worker.StartFailed:
		return StepFailed
	case worker.KanbanColumn == KanbanReady:
		return StepReadyToMerge
	case worker.HasOpenPR:
		return StepInReview
	}
	return StepWorking
}

// DeriveGoalStatus derives a goal's status from its state and step statuses.
func DeriveGoalStatus(state GoalState, steps []GoalStepStatus) GoalStatus {
	switch state {
	case GoalPlanning:
		return GoalStatusPlanning
	case GoalReview:
		return GoalStatusReview
	case GoalPaused:
		return GoalStatusPaused
	case GoalCancelled:
		return GoalStatusCancelled
	}
	if len(steps) == 0 {
		return GoalStatusRunning
	}
	finished, failed, moving := 0, 0, 0
	for _, status := range steps {
		switch status {
		case StepDone, StepSkipped:
			finished++
		case StepFailed:
			failed++
		case StepBlocked, StepPending:
		default:
			moving++
		}
	}
	if finished == len(steps) {
		return GoalStatusDone
	}
	if moving == 0 && failed > 0 {
		return GoalStatusBlocked
	}
	return GoalStatusRunning
}

// ErrGoalStepKeyExists reports a step key already used in the goal.
var ErrGoalStepKeyExists = errors.New("goal step key already exists")

// GoalStepChanges is one atomic set of step writes for a goal.
type GoalStepChanges struct {
	Insert []GoalStep
	Update []GoalStep
	Delete []string
}
