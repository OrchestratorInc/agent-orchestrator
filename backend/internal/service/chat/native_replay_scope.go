package chat

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// nativeReplayRows excludes predecessor providers from reconciliation, including
// on ordinary restarts after a handoff. Identical text and opaque IDs from two
// independent native contexts must never cause one to be deduplicated as the
// other. Same-scope edit branches still share reconciliation history.
func (s *Service) nativeReplayRows(ctx context.Context, active domain.ConversationBranch, rows ConversationRows) (ConversationRows, error) {
	if active.ProviderScopeID == "" {
		return rows, nil // legacy unscoped conversation
	}
	branches := map[string]bool{active.ID: true}
	turns := make(map[string]bool)
	filtered := ConversationRows{}
	for _, turn := range rows.Turns {
		eligible, known := branches[turn.BranchID]
		if !known {
			branch, err := s.store.ConversationBranch(ctx, active.ConversationID, turn.BranchID)
			if err != nil {
				return ConversationRows{}, errors.Errorf("read native replay ownership: %w", err)
			}
			eligible = branch.ProviderScopeID == active.ProviderScopeID
			branches[turn.BranchID] = eligible
		}
		if eligible {
			filtered.Turns = append(filtered.Turns, turn)
			turns[turn.ID] = true
		}
	}
	for _, message := range rows.Messages {
		if turns[message.TurnID] {
			filtered.Messages = append(filtered.Messages, message)
		}
	}
	for _, activity := range rows.Activities {
		if turns[activity.TurnID] {
			filtered.Activities = append(filtered.Activities, activity)
		}
	}
	return filtered, nil
}
