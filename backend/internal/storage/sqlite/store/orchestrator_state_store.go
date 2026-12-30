package store

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ReplaceOrchestratorState makes a project's routines, open follow-ups and orchestrator settings the given ones, in one
// transaction. It returns the instructions of the follow-ups that cannot be kept here.
func (s *Store) ReplaceOrchestratorState(ctx context.Context, projectID domain.ProjectID, state domain.OrchestratorState, now time.Time) ([]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	leftOut := []string{}
	err := s.inTx(ctx, "replace orchestrator state", func(q *gen.Queries) error {
		running, err := q.HasRunningOrchestrator(ctx, &projectID)
		if err != nil {
			return err
		}
		if running {
			return domain.ErrOrchestratorRunning
		}
		var runs []domain.OrchestratorRoutineRun
		err = editProjectConfig(ctx, q, projectID, func(config *domain.ProjectConfig) error {
			config.ApplyCarriedSettings(state.Settings)
			config.Routines = nil
			for _, carried := range state.Routines {
				r, run := carried.Routine("rt_"+strings.ReplaceAll(uuid.NewString(), "-", ""), projectID, now)
				config.Routines = append(config.Routines, r)
				if run != nil {
					runs = append(runs, *run)
				}
			}
			if err := config.Validate(); err != nil {
				return errors.Errorf("%w: %v", domain.ErrInvalidOrchestratorState, err)
			}
			return nil
		})
		if err != nil {
			return err
		}
		if _, err := q.BumpProjectIdentityRevision(ctx, projectID); err != nil {
			return err
		}
		for _, run := range runs {
			if err := putRoutineRun(ctx, q, run); err != nil {
				return err
			}
		}
		if err := q.DeleteOpenOrchestratorFollowUps(ctx, gen.DeleteOpenOrchestratorFollowUpsParams{ProjectID: string(projectID)}); err != nil {
			return err
		}
		for _, carried := range state.FollowUps {
			f, err := carried.FollowUp(projectID)
			if err != nil {
				return errors.Errorf("%w: %v", domain.ErrInvalidOrchestratorState, err)
			}
			if f.ForPR() && !state.Settings.PRWatch && f.MatchEvent != domain.PRWatchNeedsUser {
				leftOut = append(leftOut, f.Instruction)
				continue
			}
			_, err = createFollowUp(ctx, q, f)
			switch {
			case errors.Is(err, domain.ErrDuplicatePRWatch), errors.Is(err, domain.ErrPRWatchLimit), errors.Is(err, domain.ErrOrchestratorPRWatchLimit):
				leftOut = append(leftOut, f.Instruction)
			case err != nil:
				return err
			}
		}
		return nil
	})
	return leftOut, err
}

// MarkOrchestratorMoved is MarkSessionMoved for an orchestrator. Its routines and open follow-ups moved with it, so the
// same transaction removes them here: none may run in both places.
func (s *Store) MarkOrchestratorMoved(ctx context.Context, rec domain.SessionRecord, move domain.SessionMove, updatedAt time.Time) (bool, error) {
	data, err := json.Marshal(move)
	if err != nil {
		return false, errors.Errorf("encode orchestrator move %s: %w", rec.ID, err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	marked := false
	err = s.inTx(ctx, "mark orchestrator moved", func(q *gen.Queries) error {
		rows, err := q.MarkSessionMoved(ctx, gen.MarkSessionMovedParams{ID: rec.ID, MovedTo: string(data), UpdatedAt: updatedAt, MoveStarted: move.MoveID})
		if err != nil || rows == 0 {
			return err
		}
		marked = true
		if err := editProjectConfig(ctx, q, rec.ProjectID, func(config *domain.ProjectConfig) error {
			config.Routines = nil
			return nil
		}); err != nil {
			return err
		}
		return q.DeleteOpenOrchestratorFollowUps(ctx, gen.DeleteOpenOrchestratorFollowUpsParams{ProjectID: string(rec.ProjectID), WithWorkers: true})
	})
	if err != nil {
		return false, errors.Errorf("mark orchestrator %s moved: %w", rec.ID, err)
	}
	return marked, nil
}

func editProjectConfig(ctx context.Context, q *gen.Queries, projectID domain.ProjectID, edit func(*domain.ProjectConfig) error) error {
	row, err := q.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	config, err := unmarshalProjectConfigStrict(row.Config)
	if err != nil {
		return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
	}
	if err := edit(&config); err != nil {
		return err
	}
	encoded, err := encodeConfigOver(row.Config, config)
	if err != nil {
		return err
	}
	_, err = q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: encoded, ID: projectID})
	return err
}
