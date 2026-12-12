package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type batchInputError struct {
	turnID string
	cause  error
}

func (e batchInputError) Error() string { return fmt.Sprintf("queued turn %s: %v", e.turnID, e.cause) }
func (e batchInputError) Unwrap() error { return e.cause }

func invalidBatchTurn(err error) (string, bool) {
	var target batchInputError
	if errors.As(err, &target) {
		return target.turnID, true
	}
	return "", false
}

type batchInputItem struct {
	Kind              string               `json:"kind"`
	Text              string               `json:"text"`
	Origin            domain.MessageOrigin `json:"origin"`
	SenderSessionID   string               `json:"senderSessionId,omitempty"`
	SenderProjectID   string               `json:"senderProjectId,omitempty"`
	SenderDisplayName string               `json:"senderDisplayName,omitempty"`
	ContentStart      int                  `json:"contentStart,omitempty"`
	ContentCount      int                  `json:"contentCount,omitempty"`
}

// queuedBatchInput keeps message boundaries and source identity in the provider
// input while the persisted transcript retains one message per sender. AO sets
// no batch size or text limit; a provider refusal is surfaced in full.
func (c *Controller) queuedBatchInput(ctx context.Context, batch []domain.QueuedTurn, steer *ports.ChatUserMessage) (ports.ChatUserMessage, error) {
	items := make([]batchInputItem, 0, len(batch)+1)
	combined := ports.ChatUserMessage{}
	if len(batch) > 0 {
		combined.ClientMessageID = batch[0].ClientMessageID
		combined.Origin = batch[0].Origin
	}
	clientIDs := make([]string, 0, len(batch))
	for _, queued := range typedFirst(batch) {
		clientIDs = append(clientIDs, queued.ClientMessageID)
		msg := ports.ChatUserMessage{
			Text: queued.Text, Origin: queued.Origin, ClientMessageID: queued.ClientMessageID,
			SenderSessionID: queued.SenderSessionID, SenderProjectID: queued.SenderProjectID,
			SenderDisplayName: queued.SenderDisplayName,
		}
		if queued.DeliveryContentJSON != "" {
			if err := json.Unmarshal([]byte(queued.DeliveryContentJSON), &msg.Content); err != nil {
				return ports.ChatUserMessage{}, batchInputError{queued.TurnID, err}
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
			if err := hydrateExcerptReferences(ctx, c, &msg); err != nil {
				return ports.ChatUserMessage{}, batchInputError{queued.TurnID, err}
			}
		}
		authored := msg
		authored.AuthoredByUser = queued.AuthoredByUser
		msg.Text = c.withSharedSkillInstructions(ctx, authored).Text
		msg = excerptDeliveryMessage(msg)
		items = append(items, batchInputItem{
			Kind: "message", Text: msg.Text, Origin: msg.Origin,
			SenderSessionID: msg.SenderSessionID, SenderProjectID: msg.SenderProjectID,
			SenderDisplayName: msg.SenderDisplayName,
			ContentStart:      len(combined.Content), ContentCount: len(msg.Content),
		})
		combined.Content = append(combined.Content, msg.Content...)
		if len(batch) == 1 && steer == nil {
			return msg, nil
		}
	}
	if len(batch) > 0 {
		items = c.fitPRFeedback(ctx, items, clientIDs, overflowToken(batch[0].TurnID))
	}
	if steer != nil {
		rendered := excerptDeliveryMessage(c.withSharedSkillInstructions(ctx, *steer))
		combined.ClientMessageID = rendered.ClientMessageID
		combined.Origin = rendered.Origin
		combined.Settings = rendered.Settings
		items = append(items, batchInputItem{
			Kind: "steer", Text: rendered.Text, Origin: rendered.Origin,
			SenderSessionID: rendered.SenderSessionID, SenderProjectID: rendered.SenderProjectID,
			SenderDisplayName: rendered.SenderDisplayName,
			ContentStart:      len(combined.Content), ContentCount: len(rendered.Content),
		})
		combined.Content = append(combined.Content, rendered.Content...)
	}
	encoded, err := json.Marshal(items)
	if err != nil {
		return ports.ChatUserMessage{}, errors.Errorf("encode pending messages: %w", err)
	}
	combined.Text = "Orchestrator pending messages in enqueue order. Each JSON item is one complete message; kind steer identifies active-turn guidance. Content blocks follow the same item order, using contentStart and contentCount indices.\n" + string(encoded)
	return combined, nil
}

// overflowToken keeps the letters, digits, '-' and '_' of a turn id, the
// characters an attachment name allows.
func overflowToken(turnID string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' {
			return r
		}
		return -1
	}, turnID)
}

func queuedBatchIDs(batch []domain.QueuedTurn) []string {
	ids := make([]string, 0, len(batch))
	for _, queued := range batch {
		ids = append(ids, queued.TurnID)
	}
	return ids
}

// drainRun is how many queued messages, from the front, the next turn takes:
// everything waiting goes as one input, the user's typed messages included
// (queuedBatchInput puts those first). It stops before a message sent to
// another agent, which waits for its switch.
func drainRun(queue []domain.QueuedTurn) int {
	if len(queue) == 0 {
		return 0
	}
	n := 1
	for n < len(queue) && queue[n].ProviderSwitchJSON == "" {
		n++
	}
	return n
}

// typedFirst returns batch with the user's own messages first, each group in
// enqueue order, so the agent reads what the user wrote before what arrived
// around it.
func typedFirst(batch []domain.QueuedTurn) []domain.QueuedTurn {
	ordered := slices.Clone(batch)
	slices.SortStableFunc(ordered, func(a, b domain.QueuedTurn) int {
		return cmp.Compare(typedRank(a), typedRank(b))
	})
	return ordered
}

func typedRank(q domain.QueuedTurn) int {
	if domain.UserSentMessage(q.Origin, q.SenderSessionID, q.AuthoredByUser) {
		return 0
	}
	return 1
}

// fitPRFeedback replaces the batch's PR feedback items with one pointer item
// when their text together exceeds attachmentstore.AgentTextLimit, writing the
// full text to a file in the session's attachments. A batch without a worktree
// (a review) or a failed write keeps the items inline: nothing is lost.
func (c *Controller) fitPRFeedback(ctx context.Context, items []batchInputItem, clientIDs []string, name string) []batchInputItem {
	var texts []string
	first := -1
	for i, item := range items {
		if i < len(clientIDs) && domain.PRFeedbackClientID(clientIDs[i]) && item.ContentCount == 0 {
			if first < 0 {
				first = i
			}
			texts = append(texts, item.Text)
		}
	}
	joined := strings.Join(texts, "\n\n---\n\n")
	if len(texts) < 2 || len(joined) <= attachmentstore.AgentTextLimit || c.workspaceDir == "" || c.dataDir == "" {
		return items
	}
	pointer, err := attachmentstore.New(c.dataDir).FitAgentText(ctx, c.sessionID, c.workspaceDir,
		attachmentstore.OverflowName(name), joined, texts)
	if err != nil {
		c.log.Warn("chat: PR feedback stays inline; overflow file write failed", "session", c.sessionID, "err", err)
		return items
	}
	fitted := make([]batchInputItem, 0, len(items)-len(texts)+1)
	for i, item := range items {
		isFeedback := i < len(clientIDs) && domain.PRFeedbackClientID(clientIDs[i]) && item.ContentCount == 0
		switch {
		case i == first:
			item.Text, item.Origin = pointer, domain.MessageOriginDaemon
			fitted = append(fitted, item)
		case !isFeedback:
			fitted = append(fitted, item)
		}
	}
	return fitted
}
