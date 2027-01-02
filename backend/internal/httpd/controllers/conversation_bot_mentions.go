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
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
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
	PendingCloud(ctx context.Context) ([]domain.BotMention, error)
	RecordCloud(ctx context.Context, origin domain.SessionID, clientMessageID string, project domain.ProjectID, outcome botmention.CloudOutcome) error
}

func (c *ConversationsController) botMentionsForUser(r *http.Request) error {
	kind := access.CallerFrom(r.Context()).Kind
	if c.BotMentions == nil {
		return apierr.Invalid("BOT_MENTIONS_UNSUPPORTED", "This Orchestrator cannot mention other orchestrators.", nil)
	}
	if kind == access.CallerToken || kind == access.CallerSession {
		return apierr.Forbidden("BOT_MENTIONS_USER_ONLY", "Only the user can mention another orchestrator. Use ao send.")
	}
	return nil
}

func (c *ConversationsController) prepareBotMentions(r *http.Request, req SendConversationMessageRequest) (botmention.Plan, error) {
	if err := c.botMentionsForUser(r); err != nil {
		return botmention.Plan{}, err
	}
	if len(req.Attachments)+len(req.Resources)+len(req.FileReferences)+len(req.Excerpts) > 0 {
		return botmention.Plan{}, apierr.Invalid("BOT_MENTION_ATTACHMENTS", "Attachments cannot be shared with another orchestrator yet. Remove them, or remove the mention.", nil)
	}
	mentions := make([]botmention.Mention, len(req.BotMentions))
	for i, mention := range req.BotMentions {
		mentions[i] = botmention.Mention{ProjectID: mention.ProjectID, Name: mention.Name, Host: strings.TrimSpace(mention.Host),
			CloudOrgID: mention.CloudOrgID, CloudSessionID: mention.CloudSessionID}
		if (mention.CloudOrgID == "") != (mention.CloudSessionID == "") {
			return botmention.Plan{}, apierr.Invalid("BOT_MENTION_INVALID", "cloudOrgId and cloudSessionId must be given together", nil)
		}
	}
	return c.BotMentions.Prepare(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), req.ClientMessageID, mentions)
}

func (c *ConversationsController) listCloudBotMentions(w http.ResponseWriter, r *http.Request) {
	if err := c.botMentionsForUser(r); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	pending, err := c.BotMentions.PendingCloud(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	mentions := make([]CloudBotMentionView, len(pending))
	for i, m := range pending {
		mentions[i] = CloudBotMentionView{SessionID: m.OriginSessionID, ClientMessageID: m.ClientMessageID, ProjectID: m.TargetProjectID,
			CloudOrgID: m.CloudOrgID, CloudSessionID: m.TargetSessionID, Sequence: m.CloudSequence, CreatedAt: m.CreatedAt}
	}
	envelope.WriteJSON(w, http.StatusOK, ListCloudBotMentionsResponse{Mentions: mentions})
}

func (c *ConversationsController) recordCloudBotMention(w http.ResponseWriter, r *http.Request) {
	if err := c.botMentionsForUser(r); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	var req RecordCloudBotMentionRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if err := c.BotMentions.RecordCloud(context.WithoutCancel(r.Context()), req.SessionID, req.ClientMessageID, req.ProjectID,
		botmention.CloudOutcome{Status: req.Status, Reason: req.Reason, Text: req.Text, Sequence: req.Sequence}); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
