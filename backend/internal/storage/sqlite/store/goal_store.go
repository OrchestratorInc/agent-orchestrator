package store

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// InsertGoal persists a new goal and its initial steps.
func (s *Store) InsertGoal(ctx context.Context, goal domain.Goal, steps []domain.GoalStep) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "insert goal", func(q *gen.Queries) error {
		if err := q.InsertGoal(ctx, gen.InsertGoalParams{
			ID: string(goal.ID), ProjectID: string(goal.ProjectID), Title: goal.Title, Objective: goal.Objective,
			AcceptanceCriteria: goal.AcceptanceCriteria, State: string(goal.State),
			RequireApproval: boolInt(goal.RequireApproval), PauseOnFailure: boolInt(goal.PauseOnFailure),
			MaxParallel: int64(goal.MaxParallel), PlannerSessionID: optionalSessionID(goal.PlannerSessionID),
			PlanSummary: goal.PlanSummary, PlanRevision: int64(goal.PlanRevision), PlanRequest: int64(goal.PlanRequest),
			CreatedAt: goal.CreatedAt, UpdatedAt: goal.UpdatedAt,
		}); err != nil {
			return err
		}
		for _, step := range steps {
			if err := insertGoalStep(ctx, q, step); err != nil {
				return err
			}
		}
		return nil
	})
}

// GetGoal returns one goal, reporting whether it exists.
func (s *Store) GetGoal(ctx context.Context, id domain.GoalID) (domain.Goal, bool, error) {
	row, err := s.qr.GetGoal(ctx, string(id))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Goal{}, false, nil
	}
	if err != nil {
		return domain.Goal{}, false, errors.Errorf("get goal %s: %w", id, err)
	}
	return goalFromGen(row), true, nil
}

// ListGoals returns a project's goals, or every goal when projectID is empty, newest first.
func (s *Store) ListGoals(ctx context.Context, projectID domain.ProjectID) ([]domain.Goal, error) {
	rows, err := s.qr.ListGoals(ctx, string(projectID))
	if err != nil {
		return nil, errors.Errorf("list goals: %w", err)
	}
	goals := make([]domain.Goal, len(rows))
	for i, row := range rows {
		goals[i] = goalFromGen(row)
	}
	return goals, nil
}

// ListGoalsByState returns the goals in one state, oldest first.
func (s *Store) ListGoalsByState(ctx context.Context, state domain.GoalState) ([]domain.Goal, error) {
	rows, err := s.qr.ListGoalsByState(ctx, string(state))
	if err != nil {
		return nil, errors.Errorf("list %s goals: %w", state, err)
	}
	goals := make([]domain.Goal, len(rows))
	for i, row := range rows {
		goals[i] = goalFromGen(row)
	}
	return goals, nil
}

// ListGoalSteps returns a goal's steps in plan order.
func (s *Store) ListGoalSteps(ctx context.Context, id domain.GoalID) ([]domain.GoalStep, error) {
	rows, err := s.qr.ListGoalSteps(ctx, string(id))
	if err != nil {
		return nil, errors.Errorf("list goal %s steps: %w", id, err)
	}
	steps := make([]domain.GoalStep, 0, len(rows))
	for _, row := range rows {
		step, err := goalStepFromGen(row)
		if err != nil {
			return nil, err
		}
		steps = append(steps, step)
	}
	return steps, nil
}

// WriteGoal saves a goal's row and step changes in one transaction. It reports
// false when the goal no longer exists.
func (s *Store) WriteGoal(ctx context.Context, goal domain.Goal, changes domain.GoalStepChanges) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	found := true
	err := s.inTx(ctx, "write goal", func(q *gen.Queries) error {
		n, err := q.UpdateGoal(ctx, gen.UpdateGoalParams{
			Title: goal.Title, Objective: goal.Objective, AcceptanceCriteria: goal.AcceptanceCriteria,
			State: string(goal.State), RequireApproval: boolInt(goal.RequireApproval),
			PauseOnFailure: boolInt(goal.PauseOnFailure), MaxParallel: int64(goal.MaxParallel),
			PlannerSessionID: optionalSessionID(goal.PlannerSessionID), PlanSummary: goal.PlanSummary,
			PlanRevision: int64(goal.PlanRevision), PlanRequest: int64(goal.PlanRequest), UpdatedAt: goal.UpdatedAt, ID: string(goal.ID),
		})
		if err != nil {
			return err
		}
		if n == 0 {
			found = false
			return nil
		}
		for _, id := range changes.Delete {
			if _, err := q.DeleteGoalStep(ctx, gen.DeleteGoalStepParams{ID: id, GoalID: string(goal.ID)}); err != nil {
				return err
			}
		}
		for _, step := range changes.Update {
			deps, err := json.Marshal(nonNilKeys(step.DependsOn))
			if err != nil {
				return err
			}
			if _, err := q.UpdateGoalStep(ctx, gen.UpdateGoalStepParams{
				StepKey: step.Key, Position: int64(step.Position), Title: step.Title, Detail: step.Detail,
				AcceptanceCriteria: step.AcceptanceCriteria, DependsOn: string(deps),
				SessionID: optionalSessionID(step.SessionID), Resolution: string(step.Resolution),
				ResolutionNote: step.ResolutionNote, Attempt: int64(step.Attempt),
				ReplanRequestedAttempt: int64(step.ReplanRequestedAttempt), FailureSeenAttempt: int64(step.FailureSeenAttempt), UpdatedAt: step.UpdatedAt,
				ID: step.ID, GoalID: string(goal.ID),
			}); err != nil {
				return err
			}
		}
		for _, step := range changes.Insert {
			step.GoalID = goal.ID
			if err := insertGoalStep(ctx, q, step); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		if isSQLiteUnique(err) {
			return true, domain.ErrGoalStepKeyExists
		}
		return true, errors.Errorf("write goal %s: %w", goal.ID, err)
	}
	return found, nil
}

// DeleteGoal removes a goal and its steps, reporting whether it existed.
func (s *Store) DeleteGoal(ctx context.Context, id domain.GoalID) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var n int64
	err := s.inTx(ctx, "delete goal", func(q *gen.Queries) error {
		var err error
		n, err = q.DeleteGoal(ctx, string(id))
		return err
	})
	if err != nil {
		return false, errors.Errorf("delete goal %s: %w", id, err)
	}
	return n > 0, nil
}

func insertGoalStep(ctx context.Context, q *gen.Queries, step domain.GoalStep) error {
	deps, err := json.Marshal(nonNilKeys(step.DependsOn))
	if err != nil {
		return err
	}
	return q.InsertGoalStep(ctx, gen.InsertGoalStepParams{
		ID: step.ID, GoalID: string(step.GoalID), StepKey: step.Key, Position: int64(step.Position),
		Title: step.Title, Detail: step.Detail, AcceptanceCriteria: step.AcceptanceCriteria,
		DependsOn: string(deps), SessionID: optionalSessionID(step.SessionID),
		Resolution: string(step.Resolution), ResolutionNote: step.ResolutionNote,
		Attempt: int64(max(step.Attempt, 1)), ReplanRequestedAttempt: int64(step.ReplanRequestedAttempt), FailureSeenAttempt: int64(step.FailureSeenAttempt),
		CreatedAt: step.CreatedAt, UpdatedAt: step.UpdatedAt,
	})
}

func goalFromGen(row gen.Goal) domain.Goal {
	return domain.Goal{
		ID: domain.GoalID(row.ID), ProjectID: domain.ProjectID(row.ProjectID), Title: row.Title,
		Objective: row.Objective, AcceptanceCriteria: row.AcceptanceCriteria, State: domain.GoalState(row.State),
		RequireApproval: row.RequireApproval != 0, PauseOnFailure: row.PauseOnFailure != 0,
		MaxParallel: int(row.MaxParallel), PlannerSessionID: domain.SessionID(row.PlannerSessionID.String),
		PlanSummary: row.PlanSummary, PlanRevision: int(row.PlanRevision), PlanRequest: int(row.PlanRequest),
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	}
}

func goalStepFromGen(row gen.GoalStep) (domain.GoalStep, error) {
	var deps []string
	if err := json.Unmarshal([]byte(row.DependsOn), &deps); err != nil {
		return domain.GoalStep{}, errors.Errorf("goal step %s dependencies: %w", row.ID, err)
	}
	return domain.GoalStep{
		ID: row.ID, GoalID: domain.GoalID(row.GoalID), Key: row.StepKey, Position: int(row.Position),
		Title: row.Title, Detail: row.Detail, AcceptanceCriteria: row.AcceptanceCriteria,
		DependsOn: nonNilKeys(deps), SessionID: domain.SessionID(row.SessionID.String),
		Resolution: domain.GoalStepResolution(row.Resolution), ResolutionNote: row.ResolutionNote,
		Attempt: int(row.Attempt), ReplanRequestedAttempt: int(row.ReplanRequestedAttempt), FailureSeenAttempt: int(row.FailureSeenAttempt),
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	}, nil
}

func nonNilKeys(keys []string) []string {
	if keys == nil {
		return []string{}
	}
	return keys
}
