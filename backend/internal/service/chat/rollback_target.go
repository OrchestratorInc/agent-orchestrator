package chat

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// rollbackProvider asks the provider to discard turn and everything after it.
//
// A provider that names turns by AO's provider turn id gets that id. One that
// names them by the user message that opened them gets what AO sent from that
// message on: the provider turn id is a handle AO made up for one process, which
// such a provider never saw.
//
// The returned recorded is called once AO has recorded the rollback.
func (c *Controller) rollbackProvider(ctx context.Context, turn domain.ConversationTurn) (recorded func(), err error) {
	recorded = func() {}
	if rollbacker, ok := c.conv.(ports.ChatRollbacker); ok {
		return recorded, rollbacker.Rollback(ctx, turn.ProviderTurnID)
	}
	rollbacker, ok := c.conv.(ports.ChatMessageRollbacker)
	if !ok {
		return recorded, ErrRollbackUnsupported
	}
	target, err := c.messageRollbackTarget(ctx, turn)
	if err != nil {
		return recorded, err
	}
	if err := rollbacker.RollbackToMessage(ctx, target); err != nil {
		return recorded, err
	}
	if recorder, ok := c.conv.(ports.ChatRollbackRecorder); ok {
		recorded = func() { recorder.RollbackRecorded(context.WithoutCancel(ctx), target) }
	}
	return recorded, nil
}

// rollbackInput is one thing the provider was sent as the user: a turn's
// message, or a steer delivered into a running turn.
type rollbackInput struct {
	turnID   string
	sequence int64
	text     string
	steer    bool
	// clientMessageID is set on a message.
	clientMessageID string
}

// messageRollbackTarget names turn by the user inputs the provider was sent
// from its opening message on.
//
// The inputs are the active branch's, without rolled-back turns, so they are
// what the provider still holds. A message whose turn never reached the
// provider, such as a queued one, is left out; one steered into a running turn
// instead is represented by its steer. Turns go in the order of their first
// input, and within a turn its inputs go in the order AO recorded them: the
// opening message, then the steers delivered into it.
//
// An input is marked maybe-undelivered when the provider may not hold it as an
// input of its own: a failed turn's, whose prompt the provider may have lost or
// recorded before failing, and a steer, which a provider may record as its own
// input or fold into the turn. Only the provider can tell which.
func (c *Controller) messageRollbackTarget(ctx context.Context, turn domain.ConversationTurn) (ports.ChatRollbackTarget, error) {
	target := ports.ChatRollbackTarget{ProviderTurnID: turn.ProviderTurnID}
	messages, err := c.store.ConversationMessages(ctx, turn.ConversationID)
	if err != nil {
		return target, errors.Errorf("load messages for rollback of %s: %w", turn.ID, err)
	}
	activities, err := c.store.ConversationActivities(ctx, turn.ConversationID)
	if err != nil {
		return target, errors.Errorf("load steers for rollback of %s: %w", turn.ID, err)
	}

	owners := map[string]domain.ConversationTurn{turn.ID: turn}
	owner := func(turnID string) (domain.ConversationTurn, error) {
		if known, ok := owners[turnID]; ok {
			return known, nil
		}
		loaded, err := c.store.TurnByID(ctx, turnID)
		if err != nil {
			return loaded, errors.Errorf("load turn %s for rollback of %s: %w", turnID, turn.ID, err)
		}
		owners[turnID] = loaded
		return loaded, nil
	}

	var inputs []rollbackInput
	for _, message := range messages {
		if message.Role != domain.MessageRoleUser || message.TurnID == "" {
			continue
		}
		inputs = append(inputs, rollbackInput{
			turnID: message.TurnID, sequence: message.Sequence, text: message.Text,
			clientMessageID: message.ClientMessageID,
		})
	}
	for _, activity := range activities {
		if text, ok := steerText(activity); ok && activity.TurnID != "" {
			inputs = append(inputs, rollbackInput{turnID: activity.TurnID, sequence: activity.Sequence, text: text, steer: true})
		}
	}

	// A turn's place is its first input's; its inputs stay together after it.
	firstOf := map[string]int64{}
	for _, input := range inputs {
		if first, ok := firstOf[input.turnID]; !ok || input.sequence < first {
			firstOf[input.turnID] = input.sequence
		}
	}
	sort.SliceStable(inputs, func(i, j int) bool {
		a, b := inputs[i], inputs[j]
		if a.turnID != b.turnID && firstOf[a.turnID] != firstOf[b.turnID] {
			return firstOf[a.turnID] < firstOf[b.turnID]
		}
		return a.sequence < b.sequence
	})

	uncertain := false
	started := false
	for _, input := range inputs {
		if !started {
			// The turn starts at its opening message; a steer is never first.
			if input.turnID != turn.ID || input.steer {
				continue
			}
			started = true
			target.ClientMessageID = input.clientMessageID
		}
		inputOwner, err := owner(input.turnID)
		if err != nil {
			return target, err
		}
		if inputOwner.ProviderTurnID == "" {
			continue
		}
		maybe := input.steer || inputOwner.State == domain.TurnStateFailed
		target.UserMessages = append(target.UserMessages, input.text)
		target.MaybeUndelivered = append(target.MaybeUndelivered, maybe)
		uncertain = uncertain || maybe
	}
	if !uncertain {
		target.MaybeUndelivered = nil
	}
	return target, nil
}

// steerText is the guidance a steer activity delivered, as the user wrote it.
func steerText(activity domain.ConversationActivity) (string, bool) {
	if activity.Kind != domain.ActivityKindSystem || len(activity.Detail) == 0 {
		return "", false
	}
	var detail struct {
		Event string `json:"event"`
		Text  string `json:"text"`
	}
	if json.Unmarshal(activity.Detail, &detail) != nil || detail.Event != "steer" {
		return "", false
	}
	return detail.Text, true
}

// RollbackPendingError names, by AO's turn, the rollback a provider has not
// settled or that left its history apart from AO's. A client that did not
// start that rollback, or reopened the chat since, learns from it which turn
// to roll back again. It wraps the provider's error.
type RollbackPendingError struct {
	TurnID string
	// Text is the turn's opening message, to name the turn to a person.
	Text string
	Err  error
}

func (e *RollbackPendingError) Error() string { return e.Err.Error() }
func (e *RollbackPendingError) Unwrap() error { return e.Err }

// withPendingRollback names the turn of a pending rollback err carries, when
// AO can find it; err is returned unchanged otherwise.
func (c *Controller) withPendingRollback(ctx context.Context, err error) error {
	var pending *ports.ChatRollbackPending
	if !errors.As(err, &pending) {
		return err
	}
	target := pending.Target
	if target.ClientMessageID != "" {
		message, found, lookupErr := c.store.ConversationMessageByClientID(ctx, c.conversation.ID, target.ClientMessageID)
		if lookupErr == nil && found && message.TurnID != "" {
			return &RollbackPendingError{TurnID: message.TurnID, Text: message.Text, Err: err}
		}
	}
	if target.ProviderTurnID != "" {
		if turn, lookupErr := c.store.TurnByProviderID(ctx, c.conversation.ID, target.ProviderTurnID); lookupErr == nil {
			text := ""
			if len(target.UserMessages) > 0 {
				text = target.UserMessages[0]
			}
			return &RollbackPendingError{TurnID: turn.ID, Text: text, Err: err}
		}
	}
	return err
}
