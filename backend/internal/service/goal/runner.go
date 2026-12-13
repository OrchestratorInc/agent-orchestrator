package goal

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	runnerTick     = 15 * time.Second
	runnerDebounce = 500 * time.Millisecond
	spawnTimeout   = 2 * time.Minute
	sendTimeout    = 30 * time.Second
	retryBackoff   = 30 * time.Second
)

// due reports whether a plan request or worker start keyed by key may run now.
func (s *Service) due(key string) bool {
	s.retryMu.Lock()
	defer s.retryMu.Unlock()
	at, ok := s.retryAt[key]
	return !ok || !s.now().Before(at)
}

// settle records how an attempt keyed by key went: a failure waits retryBackoff.
func (s *Service) settle(key string, err error) {
	s.retryMu.Lock()
	defer s.retryMu.Unlock()
	if err == nil {
		delete(s.retryAt, key)
		return
	}
	s.retryAt[key] = s.now().Add(retryBackoff)
}

func (s *Service) setPlanError(id domain.GoalID, err error) {
	s.retryMu.Lock()
	defer s.retryMu.Unlock()
	if err == nil {
		delete(s.planErrors, id)
		return
	}
	s.planErrors[id] = strings.TrimPrefix(err.Error(), "goal "+string(id)+": ")
}

func (s *Service) planError(id domain.GoalID) string {
	s.retryMu.Lock()
	defer s.retryMu.Unlock()
	return s.planErrors[id]
}

// Kick asks the runner to reconcile soon.
func (s *Service) Kick() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// Run runs the runner until ctx ends. The returned channel closes when it stops.
func (s *Service) Run(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(runnerTick)
		defer ticker.Stop()
		for {
			if err := s.Reconcile(ctx); err != nil && ctx.Err() == nil {
				s.log.WarnContext(ctx, "goal runner", "err", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			case <-s.kick:
				select {
				case <-ctx.Done():
					return
				case <-time.After(runnerDebounce):
				}
			}
		}
	}()
	return done
}

// Reconcile sends due plan requests, records finished steps, handles and
// reports failed steps, and starts ready steps. One reconcile runs at a time,
// so a step is never started twice.
func (s *Service) Reconcile(ctx context.Context) error {
	s.runMu.Lock()
	defer s.runMu.Unlock()
	var errs []error
	planning, err := s.store.ListGoalsByState(ctx, domain.GoalPlanning)
	if err != nil {
		return err
	}
	for _, goal := range planning {
		key := "plan:" + string(goal.ID)
		if goal.PlannerSessionID == "" && s.due(key) {
			err := s.requestPlan(ctx, goal)
			s.settle(key, err)
			s.setPlanError(goal.ID, err)
			errs = append(errs, err)
		}
	}
	for _, state := range []domain.GoalState{domain.GoalRunning, domain.GoalPaused} {
		goals, err := s.store.ListGoalsByState(ctx, state)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, goal := range goals {
			errs = append(errs, s.advance(ctx, goal))
		}
	}
	return errors.Join(errs...)
}

func (s *Service) advance(ctx context.Context, goal domain.Goal) error {
	view, err := s.view(ctx, goal)
	if err != nil {
		return err
	}
	if err := s.recordDone(ctx, view); err != nil {
		return err
	}
	state, err := s.reportFailures(ctx, view)
	if err != nil || state != domain.GoalRunning {
		return err
	}
	active := view.Counts[domain.StepWorking] + view.Counts[domain.StepNeedsYou] + view.Counts[domain.StepInReview]
	limit := goal.MaxParallel
	var errs []error
	for _, step := range view.Steps {
		if active >= limit {
			break
		}
		key := fmt.Sprintf("step:%s:%d", step.ID, step.Attempt)
		if step.Status != domain.StepReady || !s.due(key) {
			continue
		}
		// Someone may have paused the goal or lowered its limit while a worker started.
		current, found, err := s.store.GetGoal(ctx, goal.ID)
		if err != nil || !found || current.State != domain.GoalRunning {
			return errors.Join(append(errs, err)...)
		}
		if limit = current.MaxParallel; active >= limit {
			break
		}
		err = s.dispatch(ctx, view, step)
		s.settle(key, err)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		active++
	}
	return errors.Join(errs...)
}

// recordDone records the outcome of steps whose worker finished, so the
// step stays done when that worker is deleted later.
func (s *Service) recordDone(ctx context.Context, view View) error {
	done := map[string]int{}
	for _, step := range view.Steps {
		if step.Status == domain.StepDone && step.Resolution == domain.GoalStepOpen && step.SessionID != "" {
			done[step.ID] = step.Attempt
		}
	}
	if len(done) == 0 {
		return nil
	}
	_, err := s.apply(ctx, view.ID, func(_ *domain.Goal, steps []domain.GoalStep) (domain.GoalStepChanges, error) {
		var changes domain.GoalStepChanges
		for _, step := range steps {
			if attempt, ok := done[step.ID]; ok && step.Attempt == attempt && step.Resolution == domain.GoalStepOpen {
				step.Resolution = domain.GoalStepDone
				step.UpdatedAt = s.now().UTC()
				changes.Update = append(changes.Update, step)
			}
		}
		if len(changes.Update) == 0 {
			return changes, errUnchanged
		}
		return changes, nil
	})
	if errors.Is(err, errUnchanged) {
		return nil
	}
	return err
}

// reportFailures handles each failed or stuck step once per attempt,
// pausing the goal when it pauses on failure, and tells the planner about
// them until it was told. It answers the goal's state after.
func (s *Service) reportFailures(ctx context.Context, view View) (domain.GoalState, error) {
	var unseen, untold []StepView
	for _, step := range view.Steps {
		if step.SessionID == "" {
			continue
		}
		stuck := step.Status == domain.StepNeedsYou && step.Worker != nil && step.Worker.LatestReport != nil && step.Worker.LatestReport.State == domain.ReportStuck
		if step.Status != domain.StepFailed && !stuck {
			continue
		}
		if step.FailureSeenAttempt < step.Attempt {
			unseen = append(unseen, step)
		}
		if step.ReplanRequestedAttempt < step.Attempt {
			untold = append(untold, step)
		}
	}
	state := view.State
	if len(unseen) > 0 {
		_, err := s.apply(ctx, view.ID, func(goal *domain.Goal, steps []domain.GoalStep) (domain.GoalStepChanges, error) {
			changes := markSteps(steps, unseen, func(step *domain.GoalStep) { step.FailureSeenAttempt = step.Attempt }, s.now().UTC())
			if goal.PauseOnFailure && goal.State == domain.GoalRunning {
				goal.State = domain.GoalPaused
			}
			state = goal.State
			return changes, nil
		})
		if err != nil {
			return state, err
		}
	}
	if len(untold) == 0 || !s.due("notify:"+string(view.ID)) {
		return state, nil
	}
	goal := view.Goal
	goal.State = state
	err := s.tellPlanner(ctx, goal, untold)
	s.settle("notify:"+string(view.ID), err)
	if err != nil {
		s.log.WarnContext(ctx, "tell planner about failed goal steps", "goal", goal.ID, "err", err)
		return state, nil
	}
	_, err = s.apply(ctx, view.ID, func(_ *domain.Goal, steps []domain.GoalStep) (domain.GoalStepChanges, error) {
		return markSteps(steps, untold, func(step *domain.GoalStep) { step.ReplanRequestedAttempt = step.Attempt }, s.now().UTC()), nil
	})
	return state, err
}

func (s *Service) tellPlanner(ctx context.Context, goal domain.Goal, failed []StepView) error {
	orchestrator, err := s.orchestrator(ctx, goal)
	if err != nil {
		return err
	}
	sendCtx, cancel := context.WithTimeout(ctx, sendTimeout)
	defer cancel()
	return s.sessions.Send(sendCtx, orchestrator, failureMessage(goal, failed), nil)
}

// markSteps applies mark to the steps that still serve the attempt they had in seen.
func markSteps(steps []domain.GoalStep, seen []StepView, mark func(*domain.GoalStep), now time.Time) domain.GoalStepChanges {
	attempts := make(map[string]int, len(seen))
	for _, step := range seen {
		attempts[step.ID] = step.Attempt
	}
	var changes domain.GoalStepChanges
	for _, step := range steps {
		if attempt, ok := attempts[step.ID]; ok && step.Attempt == attempt {
			mark(&step)
			step.UpdatedAt = now
			changes.Update = append(changes.Update, step)
		}
	}
	return changes
}

func (s *Service) requestPlan(ctx context.Context, goal domain.Goal) error {
	orchestrator, err := s.orchestrator(ctx, goal)
	if err != nil {
		return errors.Errorf("goal %s: start planner: %w", goal.ID, err)
	}
	steps, err := s.store.ListGoalSteps(ctx, goal.ID)
	if err != nil {
		return err
	}
	view, err := s.view(ctx, goal)
	if err != nil {
		return err
	}
	sendCtx, cancel := context.WithTimeout(ctx, sendTimeout)
	defer cancel()
	if err := s.sessions.Send(sendCtx, orchestrator, planMessage(goal, steps, view), nil); err != nil {
		return errors.Errorf("goal %s: ask planner: %w", goal.ID, err)
	}
	_, err = s.apply(ctx, goal.ID, func(current *domain.Goal, _ []domain.GoalStep) (domain.GoalStepChanges, error) {
		if current.State != domain.GoalPlanning || current.PlannerSessionID != "" || current.PlanRequest != goal.PlanRequest {
			return domain.GoalStepChanges{}, errUnchanged
		}
		current.PlannerSessionID = orchestrator
		return domain.GoalStepChanges{}, nil
	})
	if errors.Is(err, errUnchanged) {
		return nil
	}
	return err
}

func (s *Service) orchestrator(ctx context.Context, goal domain.Goal) (domain.SessionID, error) {
	if goal.PlannerSessionID != "" {
		if sess, err := s.sessions.Get(ctx, goal.PlannerSessionID); err == nil && !sess.IsTerminated {
			return sess.ID, nil
		}
	}
	sess, err := s.sessions.SpawnOrchestrator(ctx, goal.ProjectID, false, "", "")
	if err != nil {
		return "", err
	}
	return sess.ID, nil
}

// dispatch starts the step's worker, on its dependency's branch when it
// stacks on one, and links it to the step. A start that fails is tried again
// after the backoff, from the same branch.
func (s *Service) dispatch(ctx context.Context, view View, step StepView) error {
	goal := view.Goal
	parent, _ := s.orchestrator(ctx, goal)
	requestID := fmt.Sprintf("goal-step:%s:%d", step.ID, step.Attempt)
	sum := sha256.Sum256([]byte(requestID))
	cfg := ports.SpawnConfig{
		ProjectID: goal.ProjectID, Kind: domain.KindWorker, ParentSessionID: parent,
		Prompt: stepPrompt(view, step), DisplayName: step.Title, DisplayNameExplicit: true,
		ClientRequestID: requestID, ClientRequestHash: hex.EncodeToString(sum[:]),
		BaseBranch: stackBase(view, step), Async: true,
	}
	spawnCtx, cancel := context.WithTimeout(ctx, spawnTimeout)
	defer cancel()
	sess, _, _, err := s.sessions.Spawn(spawnCtx, cfg)
	if err != nil {
		return errors.Errorf("goal %s step %s: start worker: %w", goal.ID, step.Key, err)
	}
	// The worker is linked even when the goal changed meanwhile; only a step
	// retried or removed since is left without it.
	_, err = s.apply(ctx, goal.ID, func(current *domain.Goal, steps []domain.GoalStep) (domain.GoalStepChanges, error) {
		for _, candidate := range steps {
			if candidate.ID != step.ID || candidate.Attempt != step.Attempt || candidate.SessionID != "" {
				continue
			}
			candidate.SessionID = sess.ID
			candidate.UpdatedAt = s.now().UTC()
			if current.PlannerSessionID == "" && parent != "" {
				current.PlannerSessionID = parent
			}
			return domain.GoalStepChanges{Update: []domain.GoalStep{candidate}}, nil
		}
		return domain.GoalStepChanges{}, errUnchanged
	})
	if errors.Is(err, errUnchanged) {
		s.log.WarnContext(ctx, "goal step changed while its worker started", "goal", goal.ID, "step", step.Key, "session", sess.ID)
		return nil
	}
	return err
}

// stackBase is the branch a step's worker starts from: its one dependency
// whose PR is ready but not merged, so the work builds on that change.
func stackBase(view View, step StepView) string {
	var base string
	for _, key := range step.DependsOn {
		for _, dep := range view.Steps {
			if dep.Key != key || dep.Status != domain.StepReadyToMerge || dep.Worker == nil || dep.Worker.PR == nil {
				continue
			}
			if base != "" {
				return ""
			}
			base = dep.Worker.PR.SourceBranch
		}
	}
	return base
}

func stepPrompt(view View, step StepView) string {
	goal := view.Goal
	var b strings.Builder
	fmt.Fprintf(&b, "You are working on one step of a larger goal in this project.\n\nGoal: %s\n%s\n", goal.Title, goal.Objective)
	if goal.AcceptanceCriteria != "" {
		fmt.Fprintf(&b, "The goal is done when: %s\n", goal.AcceptanceCriteria)
	}
	fmt.Fprintf(&b, "\nYour step (%s): %s\n", step.Key, step.Title)
	if step.Detail != "" {
		fmt.Fprintf(&b, "%s\n", step.Detail)
	}
	if step.AcceptanceCriteria != "" {
		fmt.Fprintf(&b, "This step is done when: %s\n", step.AcceptanceCriteria)
	}
	var deps []string
	for _, key := range step.DependsOn {
		for _, dep := range view.Steps {
			if dep.Key != key {
				continue
			}
			line := "- " + dep.Title
			if dep.Worker != nil && dep.Worker.PR != nil {
				line += " (" + dep.Worker.PR.URL + ")"
			}
			if dep.ResolutionNote != "" {
				line += ": " + dep.ResolutionNote
			}
			deps = append(deps, line)
		}
	}
	if len(deps) > 0 {
		fmt.Fprintf(&b, "\nSteps this one builds on:\n%s\n", strings.Join(deps, "\n"))
	}
	b.WriteString("\nKeep to this step; other workers handle the other steps. When you finish, open a pull request for your change and run `ao report --done --pr-created <its URL> --note \"<one line>\"`. If you are blocked, run `ao report --stuck --note \"<why>\"`, or `ao report --needs-input --note \"<question>\"` when you need the user.")
	return b.String()
}

func planMessage(goal domain.Goal, steps []domain.GoalStep, view View) string {
	var b strings.Builder
	fmt.Fprintf(&b, "AO GOAL PLAN REQUEST %s\n\nThe user set a goal for this project:\n%s\n", goal.ID, goal.Objective)
	if goal.AcceptanceCriteria != "" {
		fmt.Fprintf(&b, "Done when: %s\n", goal.AcceptanceCriteria)
	}
	if len(steps) > 0 {
		b.WriteString("\nThe current plan, with each step's status:\n")
		for _, step := range view.Steps {
			fmt.Fprintf(&b, "- %s [%s] %s", step.Key, step.Status, step.Title)
			if len(step.DependsOn) > 0 {
				fmt.Fprintf(&b, " (after %s)", strings.Join(step.DependsOn, ", "))
			}
			b.WriteString("\n")
		}
		b.WriteString("Revise it: keep the keys of steps you keep, so their workers stay linked.\n")
	}
	fmt.Fprintf(&b, "\nRead the code you need, then break the goal into 2 to 12 steps that one worker each can finish in one pull request. Write the plan as JSON and save it with `ao plan set %s --request %d --file plan.json`:\n", goal.ID, goal.PlanRequest)
	b.WriteString(`{"summary": "<why this plan, one paragraph>", "steps": [{"key": "short-slug", "title": "...", "detail": "what the worker must do", "acceptanceCriteria": "how to tell it is done", "dependsOn": ["other-key"]}]}`)
	b.WriteString("\n\nDo not spawn workers for these steps: AO starts one worker per step once the plan is approved, and reports failures back to you.")
	return b.String()
}

func failureMessage(goal domain.Goal, failed []StepView) string {
	var b strings.Builder
	fmt.Fprintf(&b, "AO GOAL UPDATE %s (%s)\n\n", goal.ID, goal.Title)
	for _, step := range failed {
		reason := string(step.Status)
		if step.Worker != nil {
			if step.Worker.LatestReport != nil && step.Worker.LatestReport.Note != "" {
				reason = step.Worker.LatestReport.Note
			} else if step.Worker.Session.DisplayStatus != "" {
				reason = string(step.Worker.Session.DisplayStatus)
			}
		}
		fmt.Fprintf(&b, "Step %s (%s) did not finish: %s\n", step.Key, step.Title, reason)
	}
	fmt.Fprintf(&b, "\nDecide what to do: retry a step with `ao plan step retry %s <step>`, revise the plan with `ao plan set %s --file plan.json`, skip a step with `ao plan step skip %s <step>`, or ask the user.", goal.ID, goal.ID, goal.ID)
	if goal.PauseOnFailure {
		b.WriteString(" The goal is paused until the user resumes it.")
	}
	return b.String()
}
