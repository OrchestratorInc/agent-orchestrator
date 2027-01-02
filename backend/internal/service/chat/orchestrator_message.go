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
	conversationID, providerTurnID, err := s.noticePlace(ctx, id, msg.TurnID)
	if err != nil {
		return err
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
	return s.store.UpsertActivity(ctx, conversationID, providerTurnID, domain.ConversationActivity{
		ID:             s.newID(),
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        msg.Text,
		Detail:         detail,
		ProviderItemID: "orchestrator-message:" + string(msg.Kind) + ":" + key,
	}, s.now())
}

const (
	// SlackSentEvent is the system activity discriminator of a message an orchestrator sent in Slack.
	SlackSentEvent = "slack_sent"
	// SlackNeededEvent is the one of a message it was asked to send there before it was in Slack.
	SlackNeededEvent = "slack_needed"
)

// RecordSlackSent shows a message an orchestrator sent in Slack in its chat, where noticePlace puts it.
func (s *Service) RecordSlackSent(ctx context.Context, id domain.SessionID, sent domain.SlackSent) error {
	return s.recordSlack(ctx, id, SlackSentEvent, sent.Summary(), &sent)
}

// RecordSlackNeeded notes in an orchestrator's chat, once a turn, that the user asked for Slack before it
// was there, so that the app offers to add it.
func (s *Service) RecordSlackNeeded(ctx context.Context, id domain.SessionID) error {
	return s.recordSlack(ctx, id, SlackNeededEvent, "Not in Slack yet", nil)
}

func (s *Service) recordSlack(ctx context.Context, id domain.SessionID, event, summary string, sent *domain.SlackSent) error {
	conversationID, providerTurnID, err := s.noticePlace(ctx, id, "")
	if err != nil {
		return err
	}
	key := "slack-needed:" + providerTurnID
	if sent != nil {
		key = "slack-sent:" + sent.ID
	}
	detail, err := json.Marshal(struct {
		Event     string            `json:"event"`
		SlackSent *domain.SlackSent `json:"slackSent,omitempty"`
	}{event, sent})
	if err != nil {
		return errors.Errorf("encode a Slack notice: %w", err)
	}
	return s.store.UpsertActivity(ctx, conversationID, providerTurnID, domain.ConversationActivity{
		ID:             s.newID(),
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        summary,
		Detail:         detail,
		ProviderItemID: key,
	}, s.now())
}

func (s *Service) noticePlace(ctx context.Context, id domain.SessionID, turnID string) (string, string, error) {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return "", "", errors.Errorf("chat notice for %s: %w", id, err)
	}
	providerTurnID := ""
	if reader, ok := s.store.(orchestratorMessageTurnReader); ok && turnID != "" {
		// A wake's tell is written after its turn ended, when the next turn may already be running, so a
		// failed lookup is returned rather than placing the message on that turn.
		turn, err := reader.TurnByID(ctx, turnID)
		if err != nil && !errors.Is(err, domain.ErrNoConversationTurn) {
			return "", "", errors.Errorf("chat notice turn %s: %w", turnID, err)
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
			return "", "", errors.New("chat notice: no turn reader")
		}
		turn, err := latest.LatestConversationTurn(ctx, conversation.ID)
		if err != nil {
			return "", "", errors.Errorf("chat notice for %s: %w", id, err)
		}
		providerTurnID = turn.ProviderTurnID
	}
	return conversation.ID, providerTurnID, nil
}
