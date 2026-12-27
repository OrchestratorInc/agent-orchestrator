package controllers

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/botmention"
)

func mentionedProjects(mentions []ConversationBotMentionRequest) []domain.ProjectID {
	ids := make([]domain.ProjectID, len(mentions))
	for i, mention := range mentions {
		ids[i] = mention.ProjectID
		if mention.Host != "" {
			ids[i] = domain.ProjectID(mention.Host + "/" + string(mention.ProjectID))
		}
	}
	slices.Sort(ids)
	return slices.Compact(ids)
}

// BotMentioner shares an accepted message with the orchestrators it mentions.
type BotMentioner interface {
	Prepare(ctx context.Context, origin domain.SessionID, clientMessageID string, mentions []botmention.Mention) (botmention.Plan, error)
	Deliver(ctx context.Context, plan botmention.Plan, text string)
}

func (c *ConversationsController) prepareBotMentions(r *http.Request, req SendConversationMessageRequest) (botmention.Plan, error) {
	kind := access.CallerFrom(r.Context()).Kind
	switch {
	case c.BotMentions == nil:
		return botmention.Plan{}, apierr.Invalid("BOT_MENTIONS_UNSUPPORTED", "This Orchestrator cannot mention other orchestrators.", nil)
	case kind == access.CallerToken || kind == access.CallerSession:
		return botmention.Plan{}, apierr.Forbidden("BOT_MENTIONS_USER_ONLY", "Only the user can mention another orchestrator. Use ao send.")
	case len(req.Attachments)+len(req.Resources)+len(req.FileReferences)+len(req.Excerpts) > 0:
		return botmention.Plan{}, apierr.Invalid("BOT_MENTION_ATTACHMENTS", "Attachments cannot be shared with another orchestrator yet. Remove them, or remove the mention.", nil)
	}
	mentions := make([]botmention.Mention, len(req.BotMentions))
	for i, mention := range req.BotMentions {
		mentions[i] = botmention.Mention{ProjectID: mention.ProjectID, Name: mention.Name, Host: strings.TrimSpace(mention.Host)}
	}
	return c.BotMentions.Prepare(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), req.ClientMessageID, mentions)
}
