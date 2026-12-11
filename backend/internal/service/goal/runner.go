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

// Reconcile sends due plan requests, starts ready steps and reports failed
// steps to the planner. One reconcile runs at a time, so a step is never
// started twice.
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
	running, err := s.store.ListGoalsByState(ctx, domain.GoalRunning)
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	for _, goal := range running {
		errs = append(errs, s.advance(ctx, goal))
	}
	return errors.Join(errs...)
}

func (s *Service) advance(ctx context.Context, goal domain.Goal) error {
	view, err := s.view(ctx, goal)
	if err != nil {
		return err
	}
	if err := s.reportFailures(ctx, view); err != nil {
		return err
	}
	if view.State != domain.GoalRunning {
		return nil
	}
	active := view.Counts[domain.StepWorking] + view.Counts[domain.StepNeedsYou] + view.Counts[domain.StepInReview]
	var errs []error
	for _, step := range view.Steps {
		if active >= goal.MaxParallel {
			break
		}
		key := fmt.Sprintf("step:%s:%d", step.ID, step.Attempt)
		if step.Status != domain.StepReady || !s.due(key) {
			continue
		}
		err := s.dispatch(ctx, view, step)
		s.settle(key, err)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		active++
	}
	return errors.Join(errs...)
}

func (s *Service) reportFailures(ctx context.Context, view View) error {
	var failed []StepView
	for _, step := range view.Steps {
		if step.ReplanRequestedAttempt >= step.Attempt || step.SessionID == "" {
			continue
		}
		stuck := step.Status == domain.StepNeedsYou && step.Worker != nil && step.Worker.LatestReport != nil && step.Worker.LatestReport.State == domain.ReportStuck
		if step.Status == domain.StepFailed || stuck {
			failed = append(failed, step)
		}
	}
	if len(failed) == 0 {
		return nil
	}
	goal := view.Goal
	now := s.now().UTC()
	changes := domain.GoalStepChanges{}
	for _, step := range failed {
		updated := step.GoalStep
		updated.ReplanRequestedAttempt = updated.Attempt
		updated.UpdatedAt = now
		changes.Update = append(changes.Update, updated)
	}
	if goal.PauseOnFailure {
		goal.State = domain.GoalPaused
	}
	goal.UpdatedAt = now
	if _, err := s.store.WriteGoal(ctx, goal, changes); err != nil {
		return err
	}
	if orchestrator, err := s.orchestrator(ctx, goal); err == nil {
		sendCtx, cancel := context.WithTimeout(ctx, sendTimeout)
		defer cancel()
		if err := s.sessions.Send(sendCtx, orchestrator, failureMessage(goal, failed), nil); err != nil {
			s.log.WarnContext(ctx, "tell planner about failed goal steps", "goal", goal.ID, "err", err)
		}
	}
	view.Goal = goal
	return nil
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
	goal.PlannerSessionID = orchestrator
	goal.UpdatedAt = s.now().UTC()
	_, err = s.store.WriteGoal(ctx, goal, domain.GoalStepChanges{})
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
	if err != nil && cfg.BaseBranch != "" {
		cfg.BaseBranch = ""
		sess, _, _, err = s.sessions.Spawn(spawnCtx, cfg)
	}
	if err != nil {
		return errors.Errorf("goal %s step %s: start worker: %w", goal.ID, step.Key, err)
	}
	updated := step.GoalStep
	updated.SessionID = sess.ID
	updated.UpdatedAt = s.now().UTC()
	goal.UpdatedAt = updated.UpdatedAt
	if goal.PlannerSessionID == "" && parent != "" {
		goal.PlannerSessionID = parent
	}
	_, err = s.store.WriteGoal(ctx, goal, domain.GoalStepChanges{Update: []domain.GoalStep{updated}})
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
	b.WriteString("\nKeep to this step; other workers handle the other steps. When you finish, open a pull request for your change and run `ao report --done --note \"<one line>\"`. If you are blocked, run `ao report --stuck --note \"<why>\"`, or `ao report --needs-input --note \"<question>\"` when you need the user.")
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
	fmt.Fprintf(&b, "\nRead the code you need, then break the goal into 2 to 12 steps that one worker each can finish in one pull request. Write the plan as JSON and save it with `ao plan set %s --file plan.json`:\n", goal.ID)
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
