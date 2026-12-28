package chatflow

import (
	"context"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// BatchInputItem preserves one message boundary in a provider input.
type BatchInputItem struct {
	Kind              string               `json:"kind"`
	Text              string               `json:"text"`
	Origin            domain.MessageOrigin `json:"origin"`
	SenderSessionID   string               `json:"senderSessionId,omitempty"`
	SenderProjectID   string               `json:"senderProjectId,omitempty"`
	SenderDisplayName string               `json:"senderDisplayName,omitempty"`
	ContentStart      int                  `json:"contentStart,omitempty"`
	ContentCount      int                  `json:"contentCount,omitempty"`
	ClientID          string               `json:"-"`
	UserSent          bool                 `json:"-"`
}

// BatchInputOperations supplies content preparation and storage effects.
type BatchInputOperations struct {
	Hydrate      func(context.Context, *Message) error
	Images       func(Message) Message
	Instructions func(context.Context, Message) Message
	Excerpts     func(Message) Message
	Fit          func(context.Context, []BatchInputItem) []BatchInputItem
}

// BatchInput composes durable queued messages without merging their identities.
type BatchInput struct{ Operations BatchInputOperations }

// Compose renders one queued batch and optional active-turn guidance.
//
// queuedBatchInput keeps message boundaries and source identity in the provider
// input while the persisted transcript retains one message per sender. AO sets
// no batch size or text limit; a provider refusal is surfaced in full.
func (b BatchInput) Compose(ctx context.Context, batch []domain.QueuedTurn, steer *ports.ChatUserMessage) (ports.ChatUserMessage, error) {
	items := make([]BatchInputItem, 0, len(batch)+1)
	combined := ports.ChatUserMessage{}
	if len(batch) > 0 {
		combined.ClientMessageID = batch[0].ClientMessageID
		combined.Origin = batch[0].Origin
	}
	for _, queued := range batch {
		msg := ports.ChatUserMessage{
			Text: queued.Text, Origin: queued.Origin, ClientMessageID: queued.ClientMessageID,
			SenderSessionID: queued.SenderSessionID, SenderProjectID: queued.SenderProjectID,
			SenderDisplayName: queued.SenderDisplayName,
		}
		if queued.DeliveryContentJSON != "" {
			if err := json.Unmarshal([]byte(queued.DeliveryContentJSON), &msg.Content); err != nil {
				return ports.ChatUserMessage{}, InvalidBatchInput(queued.TurnID, err)
			}
		}
		for _, content := range msg.Content {
			if content.Type == "excerpt" && content.Excerpt != nil {
				msg.Excerpts = append(msg.Excerpts, content.Excerpt.Reference)
			}
		}
		if len(msg.Excerpts) > 0 {
			filtered := msg.Content[:0]
			for _, content := range msg.Content {
				if content.Type != "excerpt" {
					filtered = append(filtered, content)
				}
			}
			msg.Content = filtered
			if err := b.Operations.Hydrate(ctx, &msg); err != nil {
				return ports.ChatUserMessage{}, InvalidBatchInput(queued.TurnID, err)
			}
		}
		msg = b.Operations.Images(msg)
		authored := msg
		authored.AuthoredByUser = queued.AuthoredByUser
		msg.Text = b.Operations.Instructions(ctx, authored).Text
		msg = b.Operations.Excerpts(msg)
		items = append(items, BatchInputItem{
			Kind: "message", Text: msg.Text, Origin: msg.Origin,
			SenderSessionID: msg.SenderSessionID, SenderProjectID: msg.SenderProjectID,
			SenderDisplayName: msg.SenderDisplayName,
			ContentStart:      len(combined.Content), ContentCount: len(msg.Content),
			ClientID: queued.ClientMessageID,
			UserSent: domain.UserSentMessage(queued.Origin, queued.SenderSessionID, queued.AuthoredByUser),
		})
		combined.Content = append(combined.Content, msg.Content...)
		if len(batch) == 1 && steer == nil {
			items = b.Operations.Fit(ctx, items)
			msg.Text = items[0].Text
			msg.Origin = items[0].Origin
			return msg, nil
		}
	}
	if steer != nil {
		rendered := b.Operations.Images(b.Operations.Excerpts(b.Operations.Instructions(ctx, *steer)))
		combined.ClientMessageID = rendered.ClientMessageID
		combined.Origin = rendered.Origin
		combined.Settings = rendered.Settings
		items = append(items, BatchInputItem{
			Kind: "steer", Text: rendered.Text, Origin: rendered.Origin,
			SenderSessionID: rendered.SenderSessionID, SenderProjectID: rendered.SenderProjectID,
			SenderDisplayName: rendered.SenderDisplayName,
			ContentStart:      len(combined.Content), ContentCount: len(rendered.Content),
			ClientID: rendered.ClientMessageID,
			UserSent: domain.UserSentMessage(NormalizeOrigin(rendered.Origin), rendered.SenderSessionID, rendered.AuthoredByUser),
		})
		combined.Content = append(combined.Content, rendered.Content...)
	}
	items = b.Operations.Fit(ctx, items)
	encoded, err := json.Marshal(items)
	if err != nil {
		return ports.ChatUserMessage{}, errors.Errorf("encode pending messages: %w", err)
	}
	combined.Text = "Orchestrator pending messages: the user's own messages first, then the rest in enqueue order. Each JSON item is one complete message; kind steer identifies active-turn guidance. Content blocks follow the same item order, using contentStart and contentCount indices.\n" + string(encoded)
	return combined, nil
}
