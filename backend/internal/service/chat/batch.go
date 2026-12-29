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
	clientID          string
	userSent          bool
}

// Codex keeps every user input word for word through compaction, so all
// Orchestrator text reaches it as a pointer of at most this many bytes.
const codexPointerLimit = 1024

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
	for _, queued := range batch {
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
		msg = c.providerImages(msg)
		authored := msg
		authored.AuthoredByUser = queued.AuthoredByUser
		msg.Text = c.withSharedSkillInstructions(ctx, authored).Text
		msg = excerptDeliveryMessage(msg)
		items = append(items, batchInputItem{
			Kind: "message", Text: msg.Text, Origin: msg.Origin,
			SenderSessionID: msg.SenderSessionID, SenderProjectID: msg.SenderProjectID,
			SenderDisplayName: msg.SenderDisplayName,
			ContentStart:      len(combined.Content), ContentCount: len(msg.Content),
			clientID: queued.ClientMessageID,
			userSent: domain.UserSentMessage(queued.Origin, queued.SenderSessionID, queued.AuthoredByUser),
		})
		combined.Content = append(combined.Content, msg.Content...)
		if len(batch) == 1 && steer == nil {
			items = c.fitAgentText(ctx, items)
			msg.Text = items[0].Text
			msg.Origin = items[0].Origin
			return msg, nil
		}
	}
	if steer != nil {
		rendered := c.providerImages(excerptDeliveryMessage(c.withSharedSkillInstructions(ctx, *steer)))
		combined.ClientMessageID = rendered.ClientMessageID
		combined.Origin = rendered.Origin
		combined.Settings = rendered.Settings
		items = append(items, batchInputItem{
			Kind: "steer", Text: rendered.Text, Origin: rendered.Origin,
			SenderSessionID: rendered.SenderSessionID, SenderProjectID: rendered.SenderProjectID,
			SenderDisplayName: rendered.SenderDisplayName,
			ContentStart:      len(combined.Content), ContentCount: len(rendered.Content),
			clientID: rendered.ClientMessageID,
			userSent: domain.UserSentMessage(normalizeOrigin(rendered.Origin), rendered.SenderSessionID, rendered.AuthoredByUser),
		})
		combined.Content = append(combined.Content, rendered.Content...)
	}
	items = c.fitAgentText(ctx, items)
	encoded, err := json.Marshal(items)
	if err != nil {
		return ports.ChatUserMessage{}, errors.Errorf("encode pending messages: %w", err)
	}
	combined.Text = batchInputHeader + string(encoded)
	return combined, nil
}

const batchInputHeader = "Orchestrator pending messages: the user's own messages first, then the rest in enqueue order. Each JSON item is one complete message; kind steer identifies active-turn guidance. Content blocks follow the same item order, using contentStart and contentCount indices.\n"

func (p nativeHistoryCheckpoint) drainedBatchInput(latest *domain.ConversationTurn, rows ConversationRows) string {
	if p.latestUserPrompt == "" || p.latestUserPromptAt.IsZero() || len(p.aoHighWaterPeers) != 0 ||
		latest.CompletedAt == nil || p.latestUserPromptAt.After(*latest.CompletedAt) {
		return ""
	}
	payload, ok := strings.CutPrefix(latest.ProviderInputText, batchInputHeader)
	if !ok {
		return ""
	}
	members := map[string]bool{latest.ID: true}
	for _, delivery := range rows.BatchedDeliveries {
		if delivery.DeliveredWithTurnID == latest.ID && delivery.SteerActivityID == "" {
			members[delivery.TurnID] = true
		}
	}
	if len(members) < 2 {
		return ""
	}
	for _, message := range rows.Messages {
		if !members[message.TurnID] || message.Role != domain.MessageRoleUser || message.Origin != domain.MessageOriginHuman ||
			message.Streaming || !message.CreatedAt.Equal(p.latestUserPromptAt) || strings.TrimSpace(message.Text) != p.latestUserPrompt {
			continue
		}
		var items []batchInputItem
		if json.Unmarshal([]byte(payload), &items) != nil || len(items) < 2 {
			return ""
		}
		if slices.ContainsFunc(items, func(item batchInputItem) bool {
			return item.Kind == "message" && item.Origin == domain.MessageOriginHuman && item.Text == message.Text
		}) {
			return latest.ProviderInputText
		}
	}
	return ""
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
// (the claim puts those first, see domain.TypedFirst). It stops before a message sent to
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

func (c *Controller) overflowable(item batchInputItem) bool {
	if item.ContentCount != 0 || item.userSent {
		return false
	}
	if key, ok := domain.PRNudgeKeyFromClientID(item.clientID); ok && strings.HasPrefix(key, "merge-conflict:") {
		return false
	}
	return domain.PRFeedbackClientID(item.clientID) || c.harness == domain.HarnessCodex
}

func (c *Controller) providerImages(msg ports.ChatUserMessage) ports.ChatUserMessage {
	if len(msg.Content) > 0 {
		msg.Content = providerContent(msg.Content, c.Capabilities())
	}
	return msg
}

func providerContent(content []ports.ChatContent, capabilities ports.ChatCapabilities) []ports.ChatContent {
	if len(content) > 0 && !capabilities.Has(ports.ChatCapabilityImages) {
		return slices.DeleteFunc(slices.Clone(content), func(item ports.ChatContent) bool { return item.Type == "image" && item.StagedImage })
	}
	return content
}

func (c *Controller) fitAgentMessage(ctx context.Context, msg ports.ChatUserMessage) ports.ChatUserMessage {
	msg = c.providerImages(msg)
	items := c.fitAgentText(ctx, []batchInputItem{{
		Text: msg.Text, ContentCount: len(msg.Content), clientID: msg.ClientMessageID,
		SenderSessionID: msg.SenderSessionID, SenderDisplayName: msg.SenderDisplayName,
		userSent: domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser),
	}})
	msg.Text = items[0].Text
	return msg
}

func (c *Controller) restoreOverflow(ctx context.Context, text string) error {
	if c.workspaceDir == "" || c.dataDir == "" {
		return nil
	}
	if err := attachmentstore.New(c.dataDir).RestoreOverflow(ctx, c.sessionID, c.workspaceDir, text); err != nil {
		return errors.Errorf("restore overflow file for retry: %w", err)
	}
	return nil
}

func (c *Controller) fitAgentText(ctx context.Context, items []batchInputItem) []batchInputItem {
	var texts []string
	first, steer := -1, false
	for i, item := range items {
		if !c.overflowable(item) {
			continue
		}
		if first < 0 {
			first = i
		}
		text := item.Text
		if item.SenderSessionID != "" && !strings.HasPrefix(text, "[from ") {
			text = "[from " + cmp.Or(item.SenderDisplayName, item.SenderSessionID) + "] " + text
		}
		texts = append(texts, text)
		steer = steer || item.Kind == "steer"
	}
	joined := strings.Join(texts, "\n\n---\n\n")
	codex := c.harness == domain.HarnessCodex
	if len(texts) == 0 || (!codex && len(joined) <= attachmentstore.AgentTextLimit) || c.workspaceDir == "" || c.dataDir == "" {
		return items
	}
	store := attachmentstore.New(c.dataDir)
	var pointer string
	var err error
	if codex {
		pointer, err = store.SpillAgentText(ctx, c.sessionID, c.workspaceDir, joined, texts, codexPointerLimit)
	} else {
		pointer, err = store.FitAgentText(ctx, c.sessionID, c.workspaceDir, joined, texts, attachmentstore.AgentTextLimit)
	}
	if err != nil {
		c.log.Warn("chat: Orchestrator text stays inline; overflow file write failed", "session", c.sessionID, "err", err)
		return items
	}
	// Replacing one or more items with a single pointer cannot grow the batch.
	fitted := make([]batchInputItem, 0, len(items))
	for i, item := range items {
		switch {
		case i == first:
			item.Text, item.Origin = pointer, domain.MessageOriginDaemon
			item.SenderSessionID, item.SenderProjectID, item.SenderDisplayName = "", "", ""
			if steer {
				item.Kind = "steer"
			}
			fitted = append(fitted, item)
		case !c.overflowable(item):
			fitted = append(fitted, item)
		}
	}
	return fitted
}
