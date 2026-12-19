package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

func (s *Store) GetSessionObjective(ctx context.Context, sessionID domain.SessionID) (domain.SessionObjective, bool, error) {
	link, err := s.qr.GetSessionObjective(ctx, string(sessionID))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionObjective{}, false, nil
	}
	if err != nil {
		return domain.SessionObjective{}, false, errors.Errorf("get session objective %s: %w", sessionID, err)
	}
	obj, err := buildSessionObjective(ctx, s.qr, link)
	if err != nil {
		return domain.SessionObjective{}, false, err
	}
	return obj, true, nil
}

func (s *Store) UpsertSessionObjective(ctx context.Context, sessionID domain.SessionID, projectID domain.ProjectID, input domain.SessionObjectiveInput, now time.Time) (domain.SessionObjective, error) {
	if err := input.Validate(); err != nil {
		return domain.SessionObjective{}, err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	criteria := normalizeCriteria(input.Criteria)
	criteriaJSON, err := json.Marshal(criteria)
	if err != nil {
		return domain.SessionObjective{}, errors.Errorf("marshal criteria: %w", err)
	}
	title := strings.TrimSpace(input.Title)
	restrictions := strings.TrimSpace(input.Restrictions)
	rationale := strings.TrimSpace(input.Rationale)

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	var result domain.SessionObjective
	err = s.inTx(ctx, "upsert session objective", func(q *gen.Queries) error {
		existing, linkErr := q.GetSessionObjective(ctx, string(sessionID))
		if linkErr != nil && !errors.Is(linkErr, sql.ErrNoRows) {
			return linkErr
		}

		if errors.Is(linkErr, sql.ErrNoRows) {
			objectiveID := "obj_" + uuid.NewString()
			projID := sql.NullString{String: string(projectID), Valid: projectID != ""}
			if err := q.InsertObjective(ctx, gen.InsertObjectiveParams{
				ID:             objectiveID,
				ProjectID:      projID,
				Title:          title,
				CurrentVersion: 1,
				CreatedAt:      now,
				UpdatedAt:      now,
			}); err != nil {
				return err
			}
			if err := q.InsertObjectiveVersion(ctx, gen.InsertObjectiveVersionParams{
				ObjectiveID:  objectiveID,
				Version:      1,
				Title:        title,
				CriteriaJson: string(criteriaJSON),
				Restrictions: restrictions,
				Rationale:    rationale,
				CreatedAt:    now,
			}); err != nil {
				return err
			}
			owned := input.OwnedCriteria
			if len(owned) == 0 {
				owned = allCriterionIDs(criteria)
			}
			ownedJSON, err := json.Marshal(owned)
			if err != nil {
				return err
			}
			if err := q.UpsertSessionObjective(ctx, gen.UpsertSessionObjectiveParams{
				SessionID:          string(sessionID),
				ObjectiveID:        objectiveID,
				AcceptanceVersion:  1,
				OwnedCriteriaJson:  string(ownedJSON),
				CriteriaStatesJson: "{}",
				UpdatedAt:          now,
			}); err != nil {
				return err
			}
			link, err := q.GetSessionObjective(ctx, string(sessionID))
			if err != nil {
				return err
			}
			result, err = buildSessionObjective(ctx, q, link)
			return err
		}

		objRow, err := q.GetObjective(ctx, existing.ObjectiveID)
		if err != nil {
			return err
		}
		prevVer, err := q.GetObjectiveVersion(ctx, gen.GetObjectiveVersionParams{
			ObjectiveID: existing.ObjectiveID,
			Version:     objRow.CurrentVersion,
		})
		if err != nil {
			return err
		}
		var prevCriteria []domain.ObjectiveCriterion
		if err := json.Unmarshal([]byte(prevVer.CriteriaJson), &prevCriteria); err != nil {
			return err
		}
		prevTextByID := make(map[string]string, len(prevCriteria))
		for _, c := range prevCriteria {
			prevTextByID[c.ID] = c.Text
		}

		nextVersion := objRow.CurrentVersion + 1
		if err := q.InsertObjectiveVersion(ctx, gen.InsertObjectiveVersionParams{
			ObjectiveID:  existing.ObjectiveID,
			Version:      nextVersion,
			Title:        title,
			CriteriaJson: string(criteriaJSON),
			Restrictions: restrictions,
			Rationale:    rationale,
			CreatedAt:    now,
		}); err != nil {
			return err
		}
		if err := q.UpdateObjectiveCurrentVersion(ctx, gen.UpdateObjectiveCurrentVersionParams{
			Title:          title,
			CurrentVersion: nextVersion,
			UpdatedAt:      now,
			ID:             existing.ObjectiveID,
		}); err != nil {
			return err
		}

		links, err := q.ListSessionObjectivesByObjective(ctx, existing.ObjectiveID)
		if err != nil {
			return err
		}
		validIDs := make(map[string]bool, len(criteria))
		for _, c := range criteria {
			validIDs[c.ID] = true
		}

		for _, link := range links {
			states := decodeCriteriaStates(link.CriteriaStatesJson)
			nextStates := make(map[string]domain.CriterionState, len(criteria))
			for _, c := range criteria {
				oldState, hasState := states[c.ID]
				oldText, existed := prevTextByID[c.ID]
				if hasState && existed && oldText == c.Text {
					nextStates[c.ID] = oldState
				} else if hasState && oldState.Status == domain.CriterionVerified {
					oldState.Status = domain.CriterionStale
					nextStates[c.ID] = oldState
				}
			}
			statesJSON, err := json.Marshal(nextStates)
			if err != nil {
				return err
			}

			owned := decodeStringSlice(link.OwnedCriteriaJson)
			if link.SessionID == string(sessionID) && len(input.OwnedCriteria) > 0 {
				owned = input.OwnedCriteria
			}
			filteredOwned := make([]string, 0, len(owned))
			for _, id := range owned {
				if validIDs[id] {
					filteredOwned = append(filteredOwned, id)
				}
			}
			if link.SessionID == string(sessionID) && len(filteredOwned) == 0 {
				filteredOwned = allCriterionIDs(criteria)
			}
			ownedJSON, err := json.Marshal(filteredOwned)
			if err != nil {
				return err
			}

			if err := q.UpsertSessionObjective(ctx, gen.UpsertSessionObjectiveParams{
				SessionID:          link.SessionID,
				ObjectiveID:        existing.ObjectiveID,
				AcceptanceVersion:  nextVersion,
				OwnedCriteriaJson:  string(ownedJSON),
				CriteriaStatesJson: string(statesJSON),
				UpdatedAt:          now,
			}); err != nil {
				return err
			}
		}

		updatedLink, err := q.GetSessionObjective(ctx, string(sessionID))
		if err != nil {
			return err
		}
		result, err = buildSessionObjective(ctx, q, updatedLink)
		return err
	})
	if err != nil {
		return domain.SessionObjective{}, errors.Errorf("upsert session objective %s: %w", sessionID, err)
	}
	return result, nil
}

func (s *Store) InheritSessionObjective(ctx context.Context, parentSessionID, childSessionID domain.SessionID, ownedCriteria []string, now time.Time) (bool, error) {
	if parentSessionID == "" || childSessionID == "" {
		return false, nil
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	var inherited bool
	err := s.inTx(ctx, "inherit session objective", func(q *gen.Queries) error {
		parentLink, err := q.GetSessionObjective(ctx, string(parentSessionID))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		ownedJSON := parentLink.OwnedCriteriaJson
		if len(ownedCriteria) > 0 {
			encoded, err := json.Marshal(ownedCriteria)
			if err != nil {
				return err
			}
			ownedJSON = string(encoded)
		}
		if err := q.UpsertSessionObjective(ctx, gen.UpsertSessionObjectiveParams{
			SessionID:          string(childSessionID),
			ObjectiveID:        parentLink.ObjectiveID,
			AcceptanceVersion:  parentLink.AcceptanceVersion,
			OwnedCriteriaJson:  ownedJSON,
			CriteriaStatesJson: parentLink.CriteriaStatesJson,
			UpdatedAt:          now,
		}); err != nil {
			return err
		}
		inherited = true
		return nil
	})
	if err != nil {
		return false, errors.Errorf("inherit session objective %s -> %s: %w", parentSessionID, childSessionID, err)
	}
	return inherited, nil
}

func (s *Store) UpdateSessionCriterionState(ctx context.Context, sessionID domain.SessionID, criterionID string, input domain.UpdateCriterionStateInput, now time.Time) (domain.SessionObjective, error) {
	if err := input.Validate(); err != nil {
		return domain.SessionObjective{}, err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	var result domain.SessionObjective
	err := s.inTx(ctx, "update criterion state", func(q *gen.Queries) error {
		link, err := q.GetSessionObjective(ctx, string(sessionID))
		if err != nil {
			return err
		}
		ver, err := q.GetObjectiveVersion(ctx, gen.GetObjectiveVersionParams{
			ObjectiveID: link.ObjectiveID,
			Version:     link.AcceptanceVersion,
		})
		if err != nil {
			return err
		}
		var criteria []domain.ObjectiveCriterion
		if err := json.Unmarshal([]byte(ver.CriteriaJson), &criteria); err != nil {
			return err
		}
		found := false
		for _, c := range criteria {
			if c.ID == criterionID {
				found = true
				break
			}
		}
		if !found {
			return sql.ErrNoRows
		}

		nextState := domain.CriterionState{
			Status:      input.Status,
			Environment: strings.TrimSpace(input.Environment),
		}
		if input.Status == domain.CriterionVerified {
			ts := now
			nextState.VerifiedAt = &ts
		}

		links, err := q.ListSessionObjectivesByObjective(ctx, link.ObjectiveID)
		if err != nil {
			return err
		}
		for _, row := range links {
			states := decodeCriteriaStates(row.CriteriaStatesJson)
			states[criterionID] = nextState
			statesJSON, err := json.Marshal(states)
			if err != nil {
				return err
			}
			if err := q.UpsertSessionObjective(ctx, gen.UpsertSessionObjectiveParams{
				SessionID:          row.SessionID,
				ObjectiveID:        row.ObjectiveID,
				AcceptanceVersion:  row.AcceptanceVersion,
				OwnedCriteriaJson:  row.OwnedCriteriaJson,
				CriteriaStatesJson: string(statesJSON),
				UpdatedAt:          now,
			}); err != nil {
				return err
			}
		}

		updatedLink, err := q.GetSessionObjective(ctx, string(sessionID))
		if err != nil {
			return err
		}
		result, err = buildSessionObjective(ctx, q, updatedLink)
		return err
	})
	if err != nil {
		return domain.SessionObjective{}, errors.Errorf("update criterion %s on %s: %w", criterionID, sessionID, err)
	}
	return result, nil
}

func buildSessionObjective(ctx context.Context, q *gen.Queries, link gen.SessionObjective) (domain.SessionObjective, error) {
	ver, err := q.GetObjectiveVersion(ctx, gen.GetObjectiveVersionParams{
		ObjectiveID: link.ObjectiveID,
		Version:     link.AcceptanceVersion,
	})
	if err != nil {
		return domain.SessionObjective{}, err
	}
	versionRows, err := q.ListObjectiveVersions(ctx, link.ObjectiveID)
	if err != nil {
		return domain.SessionObjective{}, err
	}
	var criteria []domain.ObjectiveCriterion
	if err := json.Unmarshal([]byte(ver.CriteriaJson), &criteria); err != nil {
		return domain.SessionObjective{}, err
	}
	ownedSet := make(map[string]bool)
	for _, id := range decodeStringSlice(link.OwnedCriteriaJson) {
		ownedSet[id] = true
	}
	states := decodeCriteriaStates(link.CriteriaStatesJson)

	items := make([]domain.SessionObjectiveCriterion, 0, len(criteria))
	verifiedCount := 0
	for _, c := range criteria {
		st := states[c.ID]
		if st.Status == "" {
			st.Status = domain.CriterionUnverified
		}
		if st.Status == domain.CriterionVerified {
			verifiedCount++
		}
		items = append(items, domain.SessionObjectiveCriterion{
			ID:          c.ID,
			Text:        c.Text,
			Owned:       ownedSet[c.ID],
			Status:      st.Status,
			Environment: st.Environment,
			VerifiedAt:  st.VerifiedAt,
		})
	}
	versions := make([]domain.ObjectiveVersionSummary, 0, len(versionRows))
	for _, v := range versionRows {
		versions = append(versions, domain.ObjectiveVersionSummary{
			Version:   int(v.Version),
			Title:     v.Title,
			Rationale: v.Rationale,
			CreatedAt: v.CreatedAt,
		})
	}
	return domain.SessionObjective{
		ObjectiveID:   link.ObjectiveID,
		Title:         ver.Title,
		Version:       int(ver.Version),
		Criteria:      items,
		Restrictions:  ver.Restrictions,
		Rationale:     ver.Rationale,
		VerifiedCount: verifiedCount,
		TotalCount:    len(items),
		Versions:      versions,
		UpdatedAt:     link.UpdatedAt,
	}, nil
}

func normalizeCriteria(in []domain.ObjectiveCriterion) []domain.ObjectiveCriterion {
	out := make([]domain.ObjectiveCriterion, 0, len(in))
	seen := make(map[string]bool, len(in))
	for i, c := range in {
		id := strings.TrimSpace(c.ID)
		if id == "" || seen[id] {
			id = fmt.Sprintf("crit_%d_%s", i+1, uuid.NewString()[:8])
		}
		seen[id] = true
		out = append(out, domain.ObjectiveCriterion{
			ID:   id,
			Text: strings.TrimSpace(c.Text),
		})
	}
	return out
}

func allCriterionIDs(criteria []domain.ObjectiveCriterion) []string {
	ids := make([]string, 0, len(criteria))
	for _, c := range criteria {
		ids = append(ids, c.ID)
	}
	return ids
}

func decodeStringSlice(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil
	}
	return out
}

func decodeCriteriaStates(raw string) map[string]domain.CriterionState {
	out := make(map[string]domain.CriterionState)
	if strings.TrimSpace(raw) == "" {
		return out
	}
	_ = json.Unmarshal([]byte(raw), &out)
	return out
}
