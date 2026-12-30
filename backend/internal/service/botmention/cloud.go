package botmention

import (
	"context"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// CloudOutcome is what the desktop app saw become of a message it took to an orchestrator in Cloud.
type CloudOutcome struct {
	Status   domain.BotReplyStatus
	Reason   domain.BotReplyReason
	Text     string
	Sequence int64
}

// PendingCloud lists the mentions of orchestrators in Cloud that still wait for an answer.
func (s *Service) PendingCloud(ctx context.Context) ([]domain.BotMention, error) {
	pending, err := s.store.PendingBotMentions(ctx)
	if err != nil {
		return nil, err
	}
	cloud := []domain.BotMention{}
	for _, mention := range pending {
		if mention.CloudOrgID != "" {
			cloud = append(cloud, mention)
		}
	}
	return cloud, nil
}

// RecordCloud shows a Cloud mention's outcome in the chat that made it. One that already ended keeps its first outcome.
func (s *Service) RecordCloud(ctx context.Context, origin domain.SessionID, clientMessageID string, project domain.ProjectID, outcome CloudOutcome) error {
	if !slices.Contains([]domain.BotReplyStatus{domain.BotReplyWorking, domain.BotReplyNeedsInput, domain.BotReplyAnswered, domain.BotReplyFailed}, outcome.Status) {
		return apierr.Invalid("INVALID_BOT_MENTION_STATUS", "status must be working, needs_input, answered or failed", nil)
	}
	pending, err := s.PendingCloud(ctx)
	if err != nil {
		return err
	}
	for _, m := range pending {
		if m.OriginSessionID != origin || m.ClientMessageID != clientMessageID || m.TargetProjectID != project {
			continue
		}
		switch outcome.Status {
		case domain.BotReplyWorking, domain.BotReplyNeedsInput:
			if m.CloudSequence == 0 && outcome.Sequence > 0 {
				if err := s.store.SetBotMentionCloudSequence(ctx, m, outcome.Sequence); err != nil {
					return err
				}
				if err := s.tell(ctx, m, domain.BotReply{Status: domain.BotReplyWorking, Text: working(m)}); err != nil {
					return err
				}
			}
			return s.tellProgress(ctx, m, outcome.Status == domain.BotReplyNeedsInput)
		case domain.BotReplyAnswered:
			return s.settle(ctx, m, domain.BotMentionReplied, domain.BotReply{Status: domain.BotReplyAnswered, Text: orElse(outcome.Text, noWrittenReply(m))})
		case domain.BotReplyFailed:
			return s.settle(ctx, m, domain.BotMentionFailed, cloudFailure(m, outcome.Reason))
		}
	}
	return nil
}

func cloudFailure(m domain.BotMention, reason domain.BotReplyReason) domain.BotReply {
	switch reason {
	case domain.BotReplyUnconfirmed:
		return unconfirmed(m)
	case domain.BotReplyNotDelivered:
		return domain.BotReply{Status: domain.BotReplyFailed, Reason: reason, Text: notDelivered(m)}
	case domain.BotReplyAwaitingUser:
		return domain.BotReply{Status: domain.BotReplyFailed, Reason: reason,
			Text: "Your message was not sent to " + m.TargetName + ", because it is waiting for an answer from you in its chat. Answer it, then send your message again."}
	}
	return domain.BotReply{Status: domain.BotReplyFailed, Text: m.TargetName + " did not answer. Open its chat to see what it did."}
}

func (s *Service) checkCloud(ctx context.Context, m domain.BotMention) error {
	age := s.now().Sub(m.CreatedAt)
	if m.CloudSequence == 0 && age >= deliveryGrace {
		return s.settle(ctx, m, domain.BotMentionFailed, unconfirmed(m))
	}
	if age >= maxPending {
		return s.fail(ctx, m, gaveUp(m))
	}
	return nil
}
