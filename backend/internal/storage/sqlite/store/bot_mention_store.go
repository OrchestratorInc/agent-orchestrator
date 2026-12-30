package store

import (
	"context"
	"database/sql"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// InsertBotMention records a mention, reporting false when it was recorded before.
func (s *Store) InsertBotMention(ctx context.Context, m domain.BotMention) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.InsertBotMention(ctx, gen.InsertBotMentionParams{
		OriginSessionID: m.OriginSessionID, OriginProjectID: m.OriginProjectID, ClientMessageID: m.ClientMessageID,
		OriginName: m.OriginName, TargetProjectID: m.TargetProjectID, TargetSessionID: m.TargetSessionID,
		TargetName: m.TargetName, CloudOrgID: m.CloudOrgID, CreatedAt: m.CreatedAt,
	})
	if err != nil {
		return false, errors.Errorf("insert bot mention: %w", err)
	}
	return rows == 1, nil
}

// PendingBotMentions lists the mentions still waiting for an answer.
func (s *Store) PendingBotMentions(ctx context.Context) ([]domain.BotMention, error) {
	rows, err := s.qr.ListPendingBotMentions(ctx)
	if err != nil {
		return nil, errors.Errorf("list pending bot mentions: %w", err)
	}
	return botMentionsFromGen(rows), nil
}

// UnsharedBotReplies lists a project's replies and failures its orchestrator has not been told of.
func (s *Store) UnsharedBotReplies(ctx context.Context, project domain.ProjectID) ([]domain.BotMention, error) {
	rows, err := s.qr.ListUnsharedBotReplies(ctx, project)
	if err != nil {
		return nil, errors.Errorf("list bot replies for %s: %w", project, err)
	}
	return botMentionsFromGen(rows), nil
}

// SettleBotMention ends a mention with its reply or failure.
func (s *Store) SettleBotMention(ctx context.Context, m domain.BotMention, state domain.BotMentionState, reply string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.SettleBotMention(ctx, gen.SettleBotMentionParams{
		State: state, Reply: reply,
		OriginSessionID: m.OriginSessionID, ClientMessageID: m.ClientMessageID, TargetProjectID: m.TargetProjectID,
	})
}

// SetBotMentionNeedsInputTold records whether the origin chat shows the bot waiting on the user.
func (s *Store) SetBotMentionNeedsInputTold(ctx context.Context, m domain.BotMention, told bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var value int64
	if told {
		value = 1
	}
	return s.qw.SetBotMentionNeedsInputTold(ctx, gen.SetBotMentionNeedsInputToldParams{
		NeedsInputTold: value, OriginSessionID: m.OriginSessionID, ClientMessageID: m.ClientMessageID, TargetProjectID: m.TargetProjectID,
	})
}

// SetBotMentionCloudSequence records where the mention's message is in its Cloud chat.
func (s *Store) SetBotMentionCloudSequence(ctx context.Context, m domain.BotMention, sequence int64) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.SetBotMentionCloudSequence(ctx, gen.SetBotMentionCloudSequenceParams{
		CloudSequence: sequence, OriginSessionID: m.OriginSessionID, ClientMessageID: m.ClientMessageID, TargetProjectID: m.TargetProjectID,
	})
}

// MarkBotReplyShared records that the origin orchestrator was given the reply.
func (s *Store) MarkBotReplyShared(ctx context.Context, m domain.BotMention) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.MarkBotReplyShared(ctx, gen.MarkBotReplySharedParams{
		OriginSessionID: m.OriginSessionID, ClientMessageID: m.ClientMessageID, TargetProjectID: m.TargetProjectID,
	})
}

// TurnFinalText returns what a turn ended by saying, whatever state it ended in.
func (s *Store) TurnFinalText(ctx context.Context, turnID string) (string, error) {
	texts, err := s.qr.SelectFinalAssistantTextsForTurn(ctx, sql.NullString{String: turnID, Valid: turnID != ""})
	if err != nil {
		return "", errors.Errorf("read final reply of turn %s: %w", turnID, err)
	}
	var parts []string
	for _, text := range texts {
		if text = strings.TrimSpace(text); text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n\n"), nil
}

// BotMentionTurn returns the id of the turn that answers a delivered mention,
// following a merge into another turn; found is false once the message is gone.
func (s *Store) BotMentionTurn(ctx context.Context, session domain.SessionID, clientMessageID string) (string, bool, error) {
	id, err := s.qr.SelectBotMentionTurn(ctx, gen.SelectBotMentionTurnParams{SessionID: &session, ClientMessageID: clientMessageID})
	for err == nil {
		var turn gen.ConversationTurn
		turn, err = s.qr.SelectConversationTurnByID(ctx, id)
		if err != nil || !turn.PromotedToTurnID.Valid || turn.PromotedToTurnID.String == "" {
			break
		}
		id = turn.PromotedToTurnID.String
	}
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errors.Errorf("find mention turn: %w", err)
	}
	return id, true, nil
}

func botMentionsFromGen(rows []gen.BotMention) []domain.BotMention {
	out := make([]domain.BotMention, len(rows))
	for i, row := range rows {
		out[i] = domain.BotMention{
			OriginSessionID: row.OriginSessionID, OriginProjectID: row.OriginProjectID, ClientMessageID: row.ClientMessageID,
			OriginName: row.OriginName, TargetProjectID: row.TargetProjectID, TargetSessionID: row.TargetSessionID,
			TargetName: row.TargetName, State: row.State, NeedsInputTold: row.NeedsInputTold != 0, Reply: row.Reply, CreatedAt: row.CreatedAt,
			CloudOrgID: row.CloudOrgID, CloudSequence: row.CloudSequence,
		}
	}
	return out
}
