package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// EditOrchestratorState changes a project's settings, routines and follow-ups
// in one transaction, against what is stored at the time of the write. edit
// adds or drops follow-ups; it cannot change one. It returns false when there
// is no such project.
func (s *Store) EditOrchestratorState(ctx context.Context, project domain.ProjectID, edit func(*domain.StoredOrchestratorState) error) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	found := false
	err := s.inTx(ctx, "edit orchestrator state", func(q *gen.Queries) error {
		row, err := q.GetProject(ctx, project)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		config, err := unmarshalProjectConfigStrict(row.Config)
		if err != nil {
			return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
		}
		runs, err := q.ListOrchestratorRoutineRuns(ctx)
		if err != nil {
			return err
		}
		followUps, err := q.ListOrchestratorFollowUpsByProject(ctx, string(project))
		if err != nil {
			return err
		}
		state := domain.StoredOrchestratorState{Config: config, Runs: map[string]domain.OrchestratorRoutineRun{}, FollowUps: followUpsFromGen(followUps)}
		for _, run := range runs {
			if run.ProjectID == string(project) {
				state.Runs[run.RoutineID] = routineRunFromGen(run)
			}
		}
		before := domain.OrchestratorIdentity{}
		if config.Identity != nil {
			before = *config.Identity
			identity := before
			state.Config.Identity = &identity
		}
		state.Config.Routines = slices.Clone(config.Routines)
		if err := edit(&state); err != nil {
			return err
		}
		encoded, err := encodeConfigOver(row.Config, state.Config)
		if err != nil {
			return err
		}
		if _, err := q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: encoded, ID: project}); err != nil {
			return err
		}
		if state.Config.Identity != nil && *state.Config.Identity != before {
			if _, err := q.BumpProjectIdentityRevision(ctx, project); err != nil {
				return err
			}
		}
		for _, routine := range state.Config.Routines {
			if run, ok := state.Runs[routine.ID]; ok {
				if err := q.PutOrchestratorRoutineRun(ctx, routineRunToGen(run)); err != nil {
					return err
				}
			}
		}
		stored := map[string]bool{}
		for _, f := range followUps {
			stored[f.ID] = true
			if !slices.ContainsFunc(state.FollowUps, func(kept domain.OrchestratorFollowUp) bool { return kept.ID == f.ID }) {
				if err := q.DeleteOpenOrchestratorFollowUp(ctx, f.ID); err != nil {
					return err
				}
			}
		}
		for _, f := range state.FollowUps {
			if stored[f.ID] {
				continue
			}
			if _, err := createFollowUp(ctx, q, f); err != nil {
				return err
			}
		}
		return nil
	})
	return found, err
}

// MarkOrchestratorMoved is MarkSessionMoved for an orchestrator. In the same
// transaction the project's routines and open follow-ups are removed: they
// moved with it, and none may ever run in both places. The reports it had not
// heard are left to it there, through the cards of its workers.
func (s *Store) MarkOrchestratorMoved(ctx context.Context, id domain.SessionID, move domain.SessionMove, updatedAt time.Time) (bool, error) {
	data, err := json.Marshal(move)
	if err != nil {
		return false, errors.Errorf("encode orchestrator move %s: %w", id, err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	marked := false
	err = s.inTx(ctx, "mark orchestrator moved", func(q *gen.Queries) error {
		rows, err := q.MarkSessionMoved(ctx, gen.MarkSessionMovedParams{ID: id, MovedTo: string(data), UpdatedAt: updatedAt, MoveStarted: move.MoveID})
		if err != nil || rows == 0 {
			return err
		}
		marked = true
		session, err := q.GetSession(ctx, id)
		if err != nil {
			return err
		}
		row, err := q.GetProject(ctx, *session.ProjectID)
		if err != nil {
			return err
		}
		config, err := unmarshalProjectConfigStrict(row.Config)
		if err != nil {
			return errors.Errorf("%w: %v", domain.ErrProjectConfigUnreadable, err)
		}
		config.Routines = nil
		encoded, err := encodeConfigOver(row.Config, config)
		if err != nil {
			return err
		}
		if _, err := q.SetProjectConfig(ctx, gen.SetProjectConfigParams{Config: encoded, ID: row.ID}); err != nil {
			return err
		}
		if err := q.DeleteOpenOrchestratorFollowUpsByProject(ctx, string(row.ID)); err != nil {
			return err
		}
		return q.LeaveUnheardReports(ctx, string(row.ID))
	})
	if err != nil {
		return false, errors.Errorf("mark orchestrator %s moved: %w", id, err)
	}
	return marked, nil
}
