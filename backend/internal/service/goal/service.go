// Package goal turns a user's goal into a plan of steps that the project's
// orchestrator writes and AO serves with one worker session per step.
package goal

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Store is the goal service's persistence boundary.
type Store interface {
	InsertGoal(context.Context, domain.Goal, []domain.GoalStep) error
	GetGoal(context.Context, domain.GoalID) (domain.Goal, bool, error)
	ListGoals(context.Context, domain.ProjectID) ([]domain.Goal, error)
	ListGoalsByState(context.Context, domain.GoalState) ([]domain.Goal, error)
	ListGoalSteps(context.Context, domain.GoalID) ([]domain.GoalStep, error)
	WriteGoal(context.Context, domain.Goal, domain.GoalStepChanges) (bool, error)
	DeleteGoal(context.Context, domain.GoalID) (bool, error)
	GetProject(context.Context, string) (domain.ProjectRecord, bool, error)
	ListReportsBySession(context.Context, domain.SessionID) ([]domain.ReportRecord, error)
}

// Sessions is the session service the goal runner plans and dispatches through.
type Sessions interface {
	Get(context.Context, domain.SessionID) (domain.Session, error)
	Spawn(context.Context, ports.SpawnConfig) (domain.Session, int, int, error)
	SpawnOrchestrator(context.Context, domain.ProjectID, bool, domain.SessionMode, domain.PermissionMode) (domain.Session, error)
	Send(context.Context, domain.SessionID, string, *ports.SpawnAttachment) error
}

// Deps configures a Service.
type Deps struct {
	Store    Store
	Sessions Sessions
	Logger   *slog.Logger
	Now      func() time.Time
	NewID    func(prefix string) string
}

// Service owns goals, their plans and the runner that serves them.
type Service struct {
	store    Store
	sessions Sessions
	log      *slog.Logger
	now      func() time.Time
	newID    func(prefix string) string
	kick     chan struct{}
	runMu    sync.Mutex

	// retryMu guards retryAt and planErrors, which the runner writes and views read.
	retryMu sync.Mutex
	// retryAt holds when a plan request or worker start that failed may be
	// tried again, so an orchestrator that cannot start is not asked on every
	// event.
	retryAt map[string]time.Time
	// planErrors is why the last plan request for a goal failed, until one succeeds.
	planErrors map[domain.GoalID]string
}

// New constructs a goal Service.
func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.NewID == nil {
		d.NewID = func(prefix string) string { return prefix + uuid.NewString() }
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	return &Service{store: d.Store, sessions: d.Sessions, log: d.Logger, now: d.Now, newID: d.NewID, kick: make(chan struct{}, 1), retryAt: map[string]time.Time{}, planErrors: map[domain.GoalID]string{}}
}

// StepInput is one step as a planner or person writes it.
type StepInput struct {
	Key                string
	Title              string
	Detail             string
	AcceptanceCriteria string
	DependsOn          []string
}

// CreateInput is a new goal.
type CreateInput struct {
	ProjectID          domain.ProjectID
	Title              string
	Objective          string
	AcceptanceCriteria string
	RequireApproval    *bool
	PauseOnFailure     bool
	MaxParallel        int
	Plan               *bool
	Steps              []StepInput
}

// UpdateInput changes a goal's text and checkpoints. Nil leaves a field as is.
type UpdateInput struct {
	Title              *string
	Objective          *string
	AcceptanceCriteria *string
	RequireApproval    *bool
	PauseOnFailure     *bool
	MaxParallel        *int
}

// PlanInput is a whole plan written by the planner.
type PlanInput struct {
	Summary string
	Steps   []StepInput
}

// StepUpdateInput edits one step. Nil leaves a field as is.
type StepUpdateInput struct {
	Title              *string
	Detail             *string
	AcceptanceCriteria *string
	DependsOn          *[]string
	Resolution         *domain.GoalStepResolution
	Note               *string
}

// WorkerView is what a step shows about its worker.
type WorkerView struct {
	Session      domain.Session
	PR           *domain.PRFacts
	LatestReport *domain.ReportRecord
}

// StepView is a step with its derived status.
type StepView struct {
	domain.GoalStep
	Status domain.GoalStepStatus
	Worker *WorkerView
}

// View is a goal with its steps and derived status.
type View struct {
	domain.Goal
	Status domain.GoalStatus
	// PlanError is why the orchestrator could not be asked for a plan yet; AO keeps trying.
	PlanError string
	Steps     []StepView
	Counts    map[domain.GoalStepStatus]int
}

// Create stores a new goal and, unless the caller gave the steps or turned
// planning off, asks the project's orchestrator to plan it.
func (s *Service) Create(ctx context.Context, in CreateInput) (View, error) {
	objective := strings.TrimSpace(in.Objective)
	if objective == "" || len(objective) > domain.GoalObjectiveMax {
		return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Goal must be 1 to %d characters", domain.GoalObjectiveMax), nil)
	}
	if in.ProjectID == "" {
		return View{}, apierr.Invalid("GOAL_PROJECT_REQUIRED", "Project id is required", nil)
	}
	if _, found, err := s.store.GetProject(ctx, string(in.ProjectID)); err != nil {
		return View{}, err
	} else if !found {
		return View{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = firstLine(objective, domain.GoalTitleMax)
	}
	if len(title) > domain.GoalTitleMax {
		return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Title must be at most %d characters", domain.GoalTitleMax), nil)
	}
	criteria := strings.TrimSpace(in.AcceptanceCriteria)
	if len(criteria) > domain.GoalCriteriaMax {
		return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Acceptance criteria must be at most %d characters", domain.GoalCriteriaMax), nil)
	}
	maxParallel := in.MaxParallel
	if maxParallel == 0 {
		maxParallel = domain.GoalDefaultParallel
	}
	if maxParallel < 1 || maxParallel > domain.GoalMaxParallelLimit {
		return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Max parallel workers must be 1 to %d", domain.GoalMaxParallelLimit), nil)
	}
	now := s.now().UTC()
	goal := domain.Goal{
		ID: domain.GoalID(s.newID("goal_")), ProjectID: in.ProjectID, Title: title, Objective: objective,
		AcceptanceCriteria: criteria, RequireApproval: in.RequireApproval == nil || *in.RequireApproval,
		PauseOnFailure: in.PauseOnFailure, MaxParallel: maxParallel, CreatedAt: now, UpdatedAt: now,
	}
	var steps []domain.GoalStep
	switch {
	case len(in.Steps) > 0:
		var err error
		steps, err = s.newSteps(goal.ID, in.Steps, now)
		if err != nil {
			return View{}, err
		}
		goal.PlanRevision = 1
		goal.State = s.afterPlan(goal)
	case in.Plan == nil || *in.Plan:
		goal.State = domain.GoalPlanning
	default:
		goal.State = domain.GoalReview
	}
	if err := s.store.InsertGoal(ctx, goal, steps); err != nil {
		return View{}, err
	}
	s.Kick()
	return s.Get(ctx, goal.ID)
}

// List returns goals with their steps, newest first.
func (s *Service) List(ctx context.Context, projectID domain.ProjectID) ([]View, error) {
	goals, err := s.store.ListGoals(ctx, projectID)
	if err != nil {
		return nil, err
	}
	views := make([]View, 0, len(goals))
	for _, goal := range goals {
		view, err := s.view(ctx, goal)
		if err != nil {
			return nil, err
		}
		views = append(views, view)
	}
	return views, nil
}

// Get returns one goal with its steps.
func (s *Service) Get(ctx context.Context, id domain.GoalID) (View, error) {
	goal, err := s.goal(ctx, id)
	if err != nil {
		return View{}, err
	}
	return s.view(ctx, goal)
}

// Update edits a goal's text and checkpoints.
func (s *Service) Update(ctx context.Context, id domain.GoalID, in UpdateInput) (View, error) {
	goal, err := s.goal(ctx, id)
	if err != nil {
		return View{}, err
	}
	if in.Title != nil {
		title := strings.TrimSpace(*in.Title)
		if title == "" || len(title) > domain.GoalTitleMax {
			return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Title must be 1 to %d characters", domain.GoalTitleMax), nil)
		}
		goal.Title = title
	}
	if in.Objective != nil {
		objective := strings.TrimSpace(*in.Objective)
		if objective == "" || len(objective) > domain.GoalObjectiveMax {
			return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Goal must be 1 to %d characters", domain.GoalObjectiveMax), nil)
		}
		goal.Objective = objective
	}
	if in.AcceptanceCriteria != nil {
		criteria := strings.TrimSpace(*in.AcceptanceCriteria)
		if len(criteria) > domain.GoalCriteriaMax {
			return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Acceptance criteria must be at most %d characters", domain.GoalCriteriaMax), nil)
		}
		goal.AcceptanceCriteria = criteria
	}
	if in.RequireApproval != nil {
		goal.RequireApproval = *in.RequireApproval
	}
	if in.PauseOnFailure != nil {
		goal.PauseOnFailure = *in.PauseOnFailure
	}
	if in.MaxParallel != nil {
		if *in.MaxParallel < 1 || *in.MaxParallel > domain.GoalMaxParallelLimit {
			return View{}, apierr.Invalid("INVALID_GOAL", fmt.Sprintf("Max parallel workers must be 1 to %d", domain.GoalMaxParallelLimit), nil)
		}
		goal.MaxParallel = *in.MaxParallel
	}
	return s.write(ctx, goal, domain.GoalStepChanges{})
}

// Delete removes a goal and its plan. Its workers are left alone.
func (s *Service) Delete(ctx context.Context, id domain.GoalID) error {
	found, err := s.store.DeleteGoal(ctx, id)
	if err != nil {
		return err
	}
	if !found {
		return goalNotFound()
	}
	return nil
}

// Start approves the plan (or resumes a paused goal) and lets workers start.
func (s *Service) Start(ctx context.Context, id domain.GoalID) (View, error) {
	goal, steps, err := s.goalWithSteps(ctx, id)
	if err != nil {
		return View{}, err
	}
	switch goal.State {
	case domain.GoalRunning:
		return s.view(ctx, goal)
	case domain.GoalCancelled:
		return View{}, apierr.Conflict("GOAL_CANCELLED", "This goal was cancelled", nil)
	}
	if len(steps) == 0 {
		return View{}, apierr.Conflict("GOAL_PLAN_EMPTY", "Add at least one step before starting", nil)
	}
	goal.State = domain.GoalRunning
	return s.write(ctx, goal, domain.GoalStepChanges{})
}

// Pause stops new workers from starting. Running workers keep going.
func (s *Service) Pause(ctx context.Context, id domain.GoalID) (View, error) {
	goal, err := s.goal(ctx, id)
	if err != nil {
		return View{}, err
	}
	if goal.State == domain.GoalCancelled {
		return View{}, apierr.Conflict("GOAL_CANCELLED", "This goal was cancelled", nil)
	}
	goal.State = domain.GoalPaused
	return s.write(ctx, goal, domain.GoalStepChanges{})
}

// Cancel ends the goal. No more workers start; existing ones are left alone.
func (s *Service) Cancel(ctx context.Context, id domain.GoalID) (View, error) {
	goal, err := s.goal(ctx, id)
	if err != nil {
		return View{}, err
	}
	goal.State = domain.GoalCancelled
	return s.write(ctx, goal, domain.GoalStepChanges{})
}

// Replan asks the orchestrator to plan the goal again from its current state.
func (s *Service) Replan(ctx context.Context, id domain.GoalID) (View, error) {
	goal, err := s.goal(ctx, id)
	if err != nil {
		return View{}, err
	}
	if goal.State == domain.GoalCancelled {
		return View{}, apierr.Conflict("GOAL_CANCELLED", "This goal was cancelled", nil)
	}
	goal.State = domain.GoalPlanning
	goal.PlannerSessionID = ""
	return s.write(ctx, goal, domain.GoalStepChanges{})
}

// SetPlan writes the planner's plan. Steps are matched by key: a known key
// updates its step, a new key adds one, and a step the plan leaves out is
// removed unless a worker already served it, in which case it stays.
func (s *Service) SetPlan(ctx context.Context, id domain.GoalID, in PlanInput) (View, error) {
	goal, existing, err := s.goalWithSteps(ctx, id)
	if err != nil {
		return View{}, err
	}
	if goal.State == domain.GoalCancelled {
		return View{}, apierr.Conflict("GOAL_CANCELLED", "This goal was cancelled", nil)
	}
	summary := strings.TrimSpace(in.Summary)
	if len(summary) > domain.GoalCriteriaMax {
		return View{}, apierr.Invalid("INVALID_PLAN", fmt.Sprintf("Summary must be at most %d characters", domain.GoalCriteriaMax), nil)
	}
	now := s.now().UTC()
	byKey := make(map[string]domain.GoalStep, len(existing))
	for _, step := range existing {
		byKey[step.Key] = step
	}
	var changes domain.GoalStepChanges
	final := make([]domain.GoalStep, 0, len(in.Steps)+len(existing))
	seen := make(map[string]bool, len(in.Steps))
	for i, input := range normalizeInputs(in.Steps) {
		seen[input.Key] = true
		if current, ok := byKey[input.Key]; ok {
			current.Position, current.Title, current.Detail = i, input.Title, input.Detail
			current.AcceptanceCriteria, current.DependsOn, current.UpdatedAt = input.AcceptanceCriteria, input.DependsOn, now
			changes.Update = append(changes.Update, current)
			final = append(final, current)
			continue
		}
		step := s.newStep(goal.ID, input, i, now)
		changes.Insert = append(changes.Insert, step)
		final = append(final, step)
	}
	for _, step := range existing {
		if seen[step.Key] {
			continue
		}
		if step.Started() {
			step.Position = len(final)
			step.UpdatedAt = now
			changes.Update = append(changes.Update, step)
			final = append(final, step)
			continue
		}
		changes.Delete = append(changes.Delete, step.ID)
	}
	if err := domain.ValidateGoalPlan(final); err != nil {
		return View{}, apierr.Invalid("INVALID_PLAN", err.Error(), nil)
	}
	goal.PlanSummary = summary
	goal.PlanRevision++
	if goal.State == domain.GoalPlanning {
		goal.State = s.afterPlan(goal)
	}
	return s.write(ctx, goal, changes)
}

// AddStep appends one step to the plan.
func (s *Service) AddStep(ctx context.Context, id domain.GoalID, in StepInput) (View, error) {
	goal, existing, err := s.goalWithSteps(ctx, id)
	if err != nil {
		return View{}, err
	}
	if goal.State == domain.GoalCancelled {
		return View{}, apierr.Conflict("GOAL_CANCELLED", "This goal was cancelled", nil)
	}
	input := normalizeInputs([]StepInput{in})[0]
	if strings.TrimSpace(in.Key) == "" {
		input.Key = uniqueKey(input.Key, existing)
	}
	step := s.newStep(goal.ID, input, len(existing), s.now().UTC())
	if err := domain.ValidateGoalPlan(append(slices.Clone(existing), step)); err != nil {
		return View{}, apierr.Invalid("INVALID_PLAN", err.Error(), nil)
	}
	return s.write(ctx, goal, domain.GoalStepChanges{Insert: []domain.GoalStep{step}})
}

// UpdateStep edits one step or records its outcome.
func (s *Service) UpdateStep(ctx context.Context, id domain.GoalID, ref string, in StepUpdateInput) (View, error) {
	goal, steps, err := s.goalWithSteps(ctx, id)
	if err != nil {
		return View{}, err
	}
	index, err := findStep(steps, ref)
	if err != nil {
		return View{}, err
	}
	step := steps[index]
	if in.Title != nil {
		step.Title = strings.TrimSpace(*in.Title)
	}
	if in.Detail != nil {
		step.Detail = strings.TrimSpace(*in.Detail)
	}
	if in.AcceptanceCriteria != nil {
		step.AcceptanceCriteria = strings.TrimSpace(*in.AcceptanceCriteria)
	}
	if in.DependsOn != nil {
		step.DependsOn = cleanKeys(*in.DependsOn)
	}
	if in.Resolution != nil {
		if !in.Resolution.Valid() {
			return View{}, apierr.Invalid("INVALID_STEP", "Resolution must be open, done, failed or skipped", nil)
		}
		step.Resolution = *in.Resolution
	}
	if in.Note != nil {
		note := strings.TrimSpace(*in.Note)
		if len(note) > domain.GoalResolutionNoteMax {
			return View{}, apierr.Invalid("INVALID_STEP", fmt.Sprintf("Note must be at most %d characters", domain.GoalResolutionNoteMax), nil)
		}
		step.ResolutionNote = note
	}
	step.UpdatedAt = s.now().UTC()
	steps[index] = step
	if err := domain.ValidateGoalPlan(steps); err != nil {
		return View{}, apierr.Invalid("INVALID_STEP", err.Error(), nil)
	}
	return s.write(ctx, goal, domain.GoalStepChanges{Update: []domain.GoalStep{step}})
}

// RetryStep starts a fresh attempt: the worker link and outcome are cleared
// and the runner starts a new worker when the step is ready.
func (s *Service) RetryStep(ctx context.Context, id domain.GoalID, ref string) (View, error) {
	goal, steps, err := s.goalWithSteps(ctx, id)
	if err != nil {
		return View{}, err
	}
	index, err := findStep(steps, ref)
	if err != nil {
		return View{}, err
	}
	step := steps[index]
	step.Attempt++
	step.SessionID = ""
	step.Resolution = domain.GoalStepOpen
	step.ResolutionNote = ""
	step.UpdatedAt = s.now().UTC()
	return s.write(ctx, goal, domain.GoalStepChanges{Update: []domain.GoalStep{step}})
}

// DeleteStep removes a step no worker has served and drops it from other
// steps' dependencies.
func (s *Service) DeleteStep(ctx context.Context, id domain.GoalID, ref string) (View, error) {
	goal, steps, err := s.goalWithSteps(ctx, id)
	if err != nil {
		return View{}, err
	}
	index, err := findStep(steps, ref)
	if err != nil {
		return View{}, err
	}
	removed := steps[index]
	if removed.Started() {
		return View{}, apierr.Conflict("GOAL_STEP_STARTED", "A step that has a worker or an outcome can't be removed; skip it instead", nil)
	}
	changes := domain.GoalStepChanges{Delete: []string{removed.ID}}
	now := s.now().UTC()
	position := 0
	for _, step := range steps {
		if step.ID == removed.ID {
			continue
		}
		deps := slices.DeleteFunc(slices.Clone(step.DependsOn), func(key string) bool { return key == removed.Key })
		if len(deps) != len(step.DependsOn) || step.Position != position {
			step.DependsOn = deps
			step.Position = position
			step.UpdatedAt = now
			changes.Update = append(changes.Update, step)
		}
		position++
	}
	return s.write(ctx, goal, changes)
}

func (s *Service) afterPlan(goal domain.Goal) domain.GoalState {
	if goal.RequireApproval {
		return domain.GoalReview
	}
	return domain.GoalRunning
}

func (s *Service) write(ctx context.Context, goal domain.Goal, changes domain.GoalStepChanges) (View, error) {
	goal.UpdatedAt = s.now().UTC()
	found, err := s.store.WriteGoal(ctx, goal, changes)
	if errors.Is(err, domain.ErrGoalStepKeyExists) {
		return View{}, apierr.Conflict("GOAL_STEP_KEY_EXISTS", "Another step already uses that key", nil)
	}
	if err != nil {
		return View{}, err
	}
	if !found {
		return View{}, goalNotFound()
	}
	s.Kick()
	return s.Get(ctx, goal.ID)
}

func (s *Service) goal(ctx context.Context, id domain.GoalID) (domain.Goal, error) {
	goal, found, err := s.store.GetGoal(ctx, id)
	if err != nil {
		return domain.Goal{}, err
	}
	if !found {
		return domain.Goal{}, goalNotFound()
	}
	return goal, nil
}

func (s *Service) goalWithSteps(ctx context.Context, id domain.GoalID) (domain.Goal, []domain.GoalStep, error) {
	goal, err := s.goal(ctx, id)
	if err != nil {
		return domain.Goal{}, nil, err
	}
	steps, err := s.store.ListGoalSteps(ctx, id)
	return goal, steps, err
}

func (s *Service) newSteps(goalID domain.GoalID, inputs []StepInput, now time.Time) ([]domain.GoalStep, error) {
	normalized := normalizeInputs(inputs)
	steps := make([]domain.GoalStep, len(normalized))
	for i, input := range normalized {
		steps[i] = s.newStep(goalID, input, i, now)
	}
	if err := domain.ValidateGoalPlan(steps); err != nil {
		return nil, apierr.Invalid("INVALID_PLAN", err.Error(), nil)
	}
	return steps, nil
}

func (s *Service) newStep(goalID domain.GoalID, in StepInput, position int, now time.Time) domain.GoalStep {
	return domain.GoalStep{
		ID: s.newID("step_"), GoalID: goalID, Key: in.Key, Position: position, Title: in.Title,
		Detail: in.Detail, AcceptanceCriteria: in.AcceptanceCriteria, DependsOn: in.DependsOn,
		Resolution: domain.GoalStepOpen, Attempt: 1, CreatedAt: now, UpdatedAt: now,
	}
}

// view derives the goal's and each step's status from the worker facts.
func (s *Service) view(ctx context.Context, goal domain.Goal) (View, error) {
	steps, err := s.store.ListGoalSteps(ctx, goal.ID)
	if err != nil {
		return View{}, err
	}
	workers := make(map[string]*WorkerView, len(steps))
	for _, step := range steps {
		if step.SessionID == "" {
			continue
		}
		workers[step.ID] = s.worker(ctx, step.SessionID)
	}
	statuses := make(map[string]domain.GoalStepStatus, len(steps))
	var derive func(domain.GoalStep) domain.GoalStepStatus
	byKey := make(map[string]domain.GoalStep, len(steps))
	for _, step := range steps {
		byKey[step.Key] = step
	}
	visiting := map[string]bool{}
	derive = func(step domain.GoalStep) domain.GoalStepStatus {
		if status, ok := statuses[step.Key]; ok {
			return status
		}
		if visiting[step.Key] {
			return domain.StepBlocked
		}
		visiting[step.Key] = true
		satisfied := true
		for _, key := range step.DependsOn {
			dep, ok := byKey[key]
			if ok && !derive(dep).Satisfied() {
				satisfied = false
			}
		}
		status := domain.DeriveGoalStepStatus(step, goal.State, satisfied, workerFacts(workers[step.ID]))
		statuses[step.Key] = status
		return status
	}
	view := View{Goal: goal, Steps: make([]StepView, len(steps)), Counts: map[domain.GoalStepStatus]int{}}
	if goal.State == domain.GoalPlanning && goal.PlannerSessionID == "" {
		view.PlanError = s.planError(goal.ID)
	}
	all := make([]domain.GoalStepStatus, len(steps))
	for i, step := range steps {
		status := derive(step)
		all[i] = status
		view.Counts[status]++
		view.Steps[i] = StepView{GoalStep: step, Status: status, Worker: workers[step.ID]}
	}
	view.Status = domain.DeriveGoalStatus(goal.State, all)
	return view, nil
}

func (s *Service) worker(ctx context.Context, id domain.SessionID) *WorkerView {
	sess, err := s.sessions.Get(ctx, id)
	if err != nil {
		return nil
	}
	view := &WorkerView{Session: sess, PR: primaryPR(sess.PRs)}
	reports, err := s.store.ListReportsBySession(ctx, id)
	if err == nil {
		for i := len(reports) - 1; i >= 0; i-- {
			if reports[i].State != "" {
				report := reports[i]
				view.LatestReport = &report
				break
			}
		}
	}
	return view
}

func workerFacts(w *WorkerView) *domain.GoalWorkerFacts {
	if w == nil {
		return nil
	}
	facts := &domain.GoalWorkerFacts{
		Status:       w.Session.Status,
		KanbanColumn: w.Session.KanbanColumn,
		StartFailed:  w.Session.ProvisionState == domain.SessionProvisionFailed,
	}
	if w.LatestReport != nil {
		facts.LatestReport = w.LatestReport.State
	}
	facts.HasOpenPR = w.PR != nil && !w.PR.Merged && !w.PR.Closed
	return facts
}

func primaryPR(prs []domain.PRFacts) *domain.PRFacts {
	var picked *domain.PRFacts
	for i := range prs {
		pr := prs[i]
		if picked == nil || (!pr.Closed || pr.Merged) && (picked.Closed && !picked.Merged) {
			picked = &pr
		}
	}
	return picked
}

func normalizeInputs(inputs []StepInput) []StepInput {
	out := make([]StepInput, len(inputs))
	for i, in := range inputs {
		key := strings.TrimSpace(in.Key)
		if key == "" {
			key = domain.GoalStepKeyFromTitle(in.Title)
		}
		out[i] = StepInput{
			Key: strings.ToLower(key), Title: strings.TrimSpace(in.Title), Detail: strings.TrimSpace(in.Detail),
			AcceptanceCriteria: strings.TrimSpace(in.AcceptanceCriteria), DependsOn: cleanKeys(in.DependsOn),
		}
	}
	return out
}

func cleanKeys(keys []string) []string {
	out := make([]string, 0, len(keys))
	for _, key := range keys {
		key = strings.ToLower(strings.TrimSpace(key))
		if key != "" && !slices.Contains(out, key) {
			out = append(out, key)
		}
	}
	return out
}

func uniqueKey(base string, steps []domain.GoalStep) string {
	taken := func(key string) bool {
		return slices.ContainsFunc(steps, func(step domain.GoalStep) bool { return step.Key == key })
	}
	if !taken(base) {
		return base
	}
	for i := 2; ; i++ {
		key := fmt.Sprintf("%s-%d", base, i)
		if !taken(key) {
			return key
		}
	}
}

func findStep(steps []domain.GoalStep, ref string) (int, error) {
	ref = strings.TrimSpace(ref)
	for i, step := range steps {
		if step.ID == ref || strings.EqualFold(step.Key, ref) {
			return i, nil
		}
	}
	return -1, apierr.NotFound("GOAL_STEP_NOT_FOUND", "Unknown step")
}

func firstLine(text string, limit int) string {
	line, _, _ := strings.Cut(text, "\n")
	line = strings.TrimSpace(line)
	if len(line) <= limit {
		return line
	}
	cut := limit - len("…")
	for cut > 0 && !utf8.RuneStart(line[cut]) {
		cut--
	}
	return strings.TrimSpace(line[:cut]) + "…"
}

func goalNotFound() error {
	return apierr.NotFound("GOAL_NOT_FOUND", "Unknown goal")
}
