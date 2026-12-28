package chat

import (
	"cmp"
	"context"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

// Codex keeps every user input word for word through compaction, so all
// Orchestrator text reaches it as a pointer of at most this many bytes.
const codexPointerLimit = 1024

func (c *Controller) overflowable(item batchInputItem) bool {
	if item.ContentCount != 0 || item.UserSent {
		return false
	}
	if key, ok := domain.PRNudgeKeyFromClientID(item.ClientID); ok && strings.HasPrefix(key, "merge-conflict:") {
		return false
	}
	return domain.PRFeedbackClientID(item.ClientID) || c.harness == domain.HarnessCodex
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
		Text: msg.Text, ContentCount: len(msg.Content), ClientID: msg.ClientMessageID,
		SenderSessionID: msg.SenderSessionID, SenderDisplayName: msg.SenderDisplayName,
		UserSent: domain.UserSentMessage(chatflow.NormalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser),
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
