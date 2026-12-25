package chat

import (
	"cmp"
	"context"
	"maps"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Keep ancestor rows where they were originally recorded. Only a provider-proven
// fork with identical, complete turns may omit those copies from a new scope. The
// same native conversation in a new scope (an orchestrator that comes back to this
// computer) omits all it already has. newScope: active is not the provider's own
// branch yet but the one before it.
func (s *Service) withoutInheritedHistory(ctx context.Context, provider ports.ChatConversation, active domain.ConversationBranch, newScope bool, retained ConversationRows, events []ports.ChatEvent) ([]ports.ChatEvent, error) {
	reader, ok := provider.(ports.ChatInheritedHistory)
	if !ok {
		return events, nil
	}
	var ancestors []domain.ConversationBranch
	seenScopes := map[string]bool{}
	if !newScope && active.ProviderConversationID == provider.ProviderConversationID() {
		seenScopes[active.ProviderScopeID] = true
	}
	for branch := active; ; {
		if !seenScopes[branch.ProviderScopeID] {
			ancestors = append(ancestors, branch)
			seenScopes[branch.ProviderScopeID] = true
		}
		if branch.ParentBranchID == "" {
			break
		}
		var err error
		branch, err = s.store.ConversationBranch(ctx, active.ConversationID, branch.ParentBranchID)
		if err != nil {
			return nil, err
		}
	}
	// Nested forks replay the oldest inherited prefix first.
	for i := len(ancestors) - 1; i >= 0; i-- {
		ancestor := ancestors[i]
		mapped, err := reader.InheritedHistory(ctx, ancestor, events)
		if err != nil {
			return nil, err
		}
		if len(mapped) != len(events) {
			continue
		}
		rows, err := s.nativeReplayRows(ctx, ancestor, retained)
		if err != nil {
			return nil, err
		}
		// Presentation hides inactive providers' handles to disable edit controls.
		// Recover the durable IDs here, without exposing them to the current UI.
		rows.Turns = append([]domain.ConversationTurn(nil), rows.Turns...)
		for j := range rows.Turns {
			if rows.Turns[j].ProviderTurnID != "" {
				continue
			}
			stored, err := s.store.TurnByID(ctx, rows.Turns[j].ID)
			if err != nil {
				return nil, err
			}
			rows.Turns[j].ProviderTurnID = stored.ProviderTurnID
		}
		if ancestor.ProviderConversationID == provider.ProviderConversationID() {
			events = omitRecordedPrefix(events, mapped, rows)
		} else {
			events = omitCopiedPrefix(events, mapped, rows)
		}
	}
	return events, nil
}

// omitRecordedPrefix drops the events up to the last turn these rows have in full.
// The conversation is the same one, so its ids prove the turn and all before it.
func omitRecordedPrefix(events, mapped []ports.ChatEvent, rows ConversationRows) []ports.ChatEvent {
	index := indexNativeHistoryTurns(rows.Turns, rows.Messages, rows.Activities)
	if index == nil {
		return events
	}
	recorded := 0
	var turn *nativeHistoryTurn
	var reply []string
	for i, event := range mapped {
		if matched := cmp.Or(index.byProviderTurnID[event.ProviderTurnID], index.providerItems[event.ProviderItemID]); matched != nil {
			turn = matched
		}
		if event.Kind == ports.ChatEventMessageCompleted {
			reply = append(reply, event.Text)
		}
		if event.Kind != ports.ChatEventTurnCompleted {
			continue
		}
		// A turn cut short here may have gone on after these rows were written.
		if turn != nil && strings.HasPrefix(nativeHistoryReplyText(turn.assistantText), nativeHistoryReplyText(reply)) {
			recorded = i + 1
		}
		turn, reply = nil, nil
	}
	return events[recorded:]
}

func omitCopiedPrefix(events, mapped []ports.ChatEvent, rows ConversationRows) []ports.ChatEvent {
	// Approval/input records belong to AO's interaction history, not the native
	// transcript. Keep those rows, but do not require Codex to replay them.
	activities := make([]domain.ConversationActivity, 0, len(rows.Activities))
	for _, activity := range rows.Activities {
		if activity.Kind != domain.ActivityKindApproval && activity.Kind != domain.ActivityKindUserInput {
			activities = append(activities, activity)
		}
	}
	index := indexNativeHistoryTurns(rows.Turns, rows.Messages, activities)
	if index == nil {
		return events
	}
	copied := make(map[string]bool)
	var candidate *nativeHistoryTurn
	messages, replayActivities := map[string]int{}, map[string]int{}
	ambiguous := false
	for i, event := range mapped {
		// Codex may omit item IDs in persisted history. Its native turn identity
		// still proves the candidate; complete content must match below as well.
		if matched := index.byProviderTurnID[event.ProviderTurnID]; matched != nil {
			if candidate != nil && matched != candidate {
				ambiguous = true
			}
			candidate = matched
		}
		if matched := index.providerItems[event.ProviderItemID]; matched != nil {
			if candidate != nil && matched != candidate {
				ambiguous = true
			}
			candidate = matched
		}
		if fingerprint, ok := nativeHistoryEventMessageFingerprint(event); ok {
			messages[fingerprint]++
		}
		if event.Kind == ports.ChatEventActivityCompleted {
			replayActivities[nativeHistoryActivityFingerprint(event.ActivityKind, event.ActivityStatus, event.Summary, event.Detail)]++
		}
		if event.Kind != ports.ChatEventTurnCompleted {
			continue
		}
		if candidate == nil || ambiguous || candidate.state != domain.TurnStateCompleted ||
			(event.TurnState != domain.TurnStateCompleted && event.TurnState != domain.TurnStateRecovered) ||
			!maps.Equal(messages, candidate.messages) || !maps.Equal(replayActivities, candidate.activities) {
			break
		}
		copied[events[i].ProviderTurnID] = true
		candidate, messages, replayActivities = nil, map[string]int{}, map[string]int{}
	}
	filtered := make([]ports.ChatEvent, 0, len(events))
	for _, event := range events {
		if !copied[event.ProviderTurnID] {
			filtered = append(filtered, event)
		}
	}
	return filtered
}
