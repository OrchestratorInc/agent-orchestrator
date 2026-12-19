package chat

import (
	"cmp"
	"context"
	"encoding/json"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// OrchestratorMessageEvent is the system activity discriminator of a V2 orchestrator's message to the user.
const OrchestratorMessageEvent = "orchestrator_message"

// orchestratorMessageTurnReader finds the turn a message came from.
type orchestratorMessageTurnReader interface {
	TurnByID(context.Context, string) (domain.ConversationTurn, error)
}

// RecordOrchestratorMessage shows a V2 orchestrator's tell or digest in its chat: on the turn it came from when it
// names one, else on the turn in flight, else on the latest turn.
func (s *Service) RecordOrchestratorMessage(ctx context.Context, id domain.SessionID, msg domain.OrchestratorMessage) error {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return errors.Errorf("orchestrator message for %s: %w", id, err)
	}
	providerTurnID := ""
	if reader, ok := s.store.(orchestratorMessageTurnReader); ok && msg.TurnID != "" {
		// A wake's tell is written after its turn ended, when the next turn may already be running, so a
		// failed lookup is returned rather than placing the message on that turn.
		turn, err := reader.TurnByID(ctx, msg.TurnID)
		if err != nil && !errors.Is(err, domain.ErrNoConversationTurn) {
			return errors.Errorf("orchestrator message turn %s: %w", msg.TurnID, err)
		}
		// A named turn that is gone or in another conversation means the chat it ran in was replaced: there is
		// no turn left to place it on, so it goes to the end of the current chat rather than being lost.
		if err == nil && turn.ConversationID == conversation.ID {
			providerTurnID = turn.ProviderTurnID
		}
	}
	if controller, err := s.Controller(id); err == nil && providerTurnID == "" {
		controller.mu.Lock()
		providerTurnID = controller.pendingTurnID
		controller.mu.Unlock()
	}
	if providerTurnID == "" {
		latest, ok := s.store.(promptSuggestionTurnReader)
		if !ok {
			return errors.New("orchestrator message: no turn reader")
		}
		turn, err := latest.LatestConversationTurn(ctx, conversation.ID)
		if err != nil {
			return errors.Errorf("orchestrator message for %s: %w", id, err)
		}
		providerTurnID = turn.ProviderTurnID
	}
	detail, err := json.Marshal(struct {
		Event               string                     `json:"event"`
		OrchestratorMessage domain.OrchestratorMessage `json:"orchestratorMessage"`
	}{OrchestratorMessageEvent, msg})
	if err != nil {
		return errors.Errorf("encode orchestrator message: %w", err)
	}
	// Each message is its own row: one with no identity gets a fresh one rather than replacing another.
	key := cmp.Or(msg.ID, msg.WakeKey, msg.NotificationID, s.newID())
	return s.store.UpsertActivity(ctx, conversation.ID, providerTurnID, domain.ConversationActivity{
		ID:             s.newID(),
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        msg.Text,
		Detail:         detail,
		ProviderItemID: "orchestrator-message:" + string(msg.Kind) + ":" + key,
	}, s.now())
}
