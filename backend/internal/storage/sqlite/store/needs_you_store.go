package store

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/needsyou"
)

// ListProjectPendingInteractions returns the approvals and questions the chats of a project's running sessions wait on, oldest first.
func (s *Store) ListProjectPendingInteractions(ctx context.Context, projectID domain.ProjectID) ([]domain.OpenInteraction, error) {
	rows, err := s.qr.ListProjectPendingInteractions(ctx, &projectID)
	if err != nil {
		return nil, errors.Errorf("list pending interactions of %s: %w", projectID, err)
	}
	out := make([]domain.OpenInteraction, len(rows))
	for i, r := range rows {
		out[i] = domain.OpenInteraction{
			SessionID: domain.SessionID(r.SessionID), ID: r.ID, RequestID: r.RequestID, Kind: r.Kind, Summary: r.Summary,
			Detail: json.RawMessage(r.DetailJson), CreatedAt: r.CreatedAt,
		}
	}
	return out, nil
}

// ListSettledInteractions returns when each request of a session's chat that was open at or after since opened and settled.
func (s *Store) ListSettledInteractions(ctx context.Context, id domain.SessionID, since time.Time) ([]domain.SettledInteraction, error) {
	rows, err := s.qr.ListSettledInteractions(ctx, gen.ListSettledInteractionsParams{SessionID: &id, Since: since.UTC()})
	if err != nil {
		return nil, errors.Errorf("list settled interactions of %s: %w", id, err)
	}
	out := make([]domain.SettledInteraction, len(rows))
	for i, r := range rows {
		out[i] = domain.SettledInteraction{CreatedAt: r.CreatedAt, SettledAt: r.UpdatedAt}
	}
	return out, nil
}

// ListChatEntries returns the messages of a session's chat since a time, oldest first, with the whole of each turn they are in.
func (s *Store) ListChatEntries(ctx context.Context, id domain.SessionID, since time.Time) ([]domain.ChatEntry, error) {
	conversation, err := s.ConversationForSession(ctx, id)
	if errors.Is(err, ErrConversationNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	messages, err := s.qr.ListChatEntryMessages(ctx, gen.ListChatEntryMessagesParams{ConversationID: conversation.ID, Since: since.UTC()})
	if err != nil {
		return nil, errors.Errorf("list chat messages of %s: %w", id, err)
	}
	activities, err := s.qr.ListChatEntryActivities(ctx, gen.ListChatEntryActivitiesParams{ConversationID: conversation.ID, Since: since.UTC()})
	if err != nil {
		return nil, errors.Errorf("list chat notes of %s: %w", id, err)
	}
	out := make([]domain.ChatEntry, 0, len(messages)+len(activities))
	for _, m := range messages {
		entry := domain.ChatEntry{
			ID: m.ID, TurnID: m.ReplyTurnID, QueuedTurnID: m.TurnID, Running: turnUnfinished(m.TurnState), Sequence: m.Sequence,
			OffBranch: m.OffBranch != 0, CreatedAt: m.CreatedAt, Author: needsyou.ChatEntryAgent, Links: m.LinkedText,
		}
		if m.Role == domain.MessageRoleUser {
			entry.Author, entry.ClientID = needsyou.ChatEntrySystem, m.ClientMessageID
			if domain.UserSentMessage(m.Origin, m.SenderSessionID, m.AuthoredByUser != 0) {
				entry.Author = needsyou.ChatEntryUser
				var content []ports.ChatContent
				if m.QuotedJson != "" && json.Unmarshal([]byte(m.QuotedJson), &content) == nil {
					entry.Quotes = quotedMessages(content)
				}
			}
		}
		out = append(out, entry)
	}
	for _, a := range activities {
		var detail struct {
			Event               string                     `json:"event"`
			Origin              domain.MessageOrigin       `json:"origin"`
			AuthoredByUser      bool                       `json:"authoredByUser"`
			SenderSessionID     string                     `json:"senderSessionId"`
			ClientMessageID     string                     `json:"clientMessageId"`
			Content             []ports.ChatContent        `json:"content"`
			OrchestratorMessage domain.OrchestratorMessage `json:"orchestratorMessage"`
		}
		if json.Unmarshal([]byte(a.DetailJson), &detail) != nil {
			continue
		}
		entry := domain.ChatEntry{
			ID: a.ID, TurnID: a.ReplyTurnID, QueuedTurnID: a.ReplyTurnID, Running: turnUnfinished(a.TurnState), Sequence: a.Sequence, CreatedAt: a.CreatedAt,
			OffBranch: a.OffBranch != 0,
		}
		if detail.Event == "orchestrator_message" {
			told := detail.OrchestratorMessage
			entry.Author = needsyou.ChatEntryTold
			entry.Links = strings.Join(append([]string{told.Text, told.Detail}, told.Items...), "\n")
		} else {
			entry.Author, entry.ClientID = needsyou.ChatEntrySystem, detail.ClientMessageID
			if domain.UserSentMessage(detail.Origin, detail.SenderSessionID, detail.AuthoredByUser) {
				entry.Author, entry.Quotes = needsyou.ChatEntryUser, quotedMessages(detail.Content)
			}
		}
		out = append(out, entry)
	}
	slices.SortStableFunc(out, func(a, b domain.ChatEntry) int { return cmp.Compare(a.Sequence, b.Sequence) })
	return out, nil
}

// ChatWork reads who a session's work is for from its chat.
func (s *Store) ChatWork(ctx context.Context, id domain.SessionID) (domain.ChatWork, error) {
	conversation, err := s.ConversationForSession(ctx, id)
	if errors.Is(err, ErrConversationNotFound) {
		return domain.ChatWork{}, nil
	}
	if err != nil {
		return domain.ChatWork{}, err
	}
	turns, err := s.qr.ListChatWorkTurns(ctx, conversation.ID)
	if err != nil {
		return domain.ChatWork{}, errors.Errorf("list turns of %s: %w", id, err)
	}
	messages, err := s.qr.ListChatWorkMessages(ctx, conversation.ID)
	if err != nil {
		return domain.ChatWork{}, errors.Errorf("list who wrote to %s: %w", id, err)
	}
	steers, err := s.qr.ListChatWorkSteers(ctx, conversation.ID)
	if err != nil {
		return domain.ChatWork{}, errors.Errorf("list who joined turns of %s: %w", id, err)
	}
	var work domain.ChatWork
	from := map[string]domain.ChatWorkTurn{}
	add := func(turnID string, origin domain.MessageOrigin, senderKind string, sender string, authored bool, at time.Time) {
		turn := from[turnID]
		switch {
		case senderKind == string(domain.KindOrchestrator):
			turn.Orchestrator = true
		case sender == "" && domain.UserSentMessage(origin, sender, authored):
			turn.User = true
			work.UserWrote = laterOf(work.UserWrote, at)
		default:
			turn.Automatic = true
			at = time.Time{}
		}
		from[turnID] = turn
		work.LastWrote = laterOf(work.LastWrote, at)
	}
	for _, m := range messages {
		if strings.HasPrefix(m.ClientMessageID, ports.ChatInputAnswerPrefix) {
			continue
		}
		at := laterOf(m.CreatedAt, m.StartedAt.Time)
		if m.Joined != 0 {
			at = laterOf(m.CreatedAt, m.CompletedAt.Time)
		}
		add(m.TurnID, m.Origin, m.SenderKind, m.SenderSessionID, m.AuthoredByUser != 0, at)
		work.UserWaits = work.UserWaits || (from[m.TurnID].User && m.TurnState == string(domain.TurnStateQueued))
	}
	for _, a := range steers {
		var detail struct {
			Origin          domain.MessageOrigin `json:"origin"`
			AuthoredByUser  bool                 `json:"authoredByUser"`
			SenderSessionID string               `json:"senderSessionId"`
			ClientMessageID string               `json:"clientMessageId"`
		}
		if json.Unmarshal([]byte(a.DetailJson), &detail) == nil && !strings.HasPrefix(detail.ClientMessageID, ports.ChatInputAnswerPrefix) {
			add(a.TurnID, detail.Origin, a.SenderKind, detail.SenderSessionID, detail.AuthoredByUser, a.CreatedAt)
		}
	}
	for _, t := range turns {
		if t.RetryOf != "" {
			again, joined := from[t.RetryOf], from[t.ID]
			again.User = again.User || joined.User
			from[t.ID] = again
		}
		turn := from[t.ID]
		turn.StartedAt = t.RequestedAt
		if t.StartedAt.Valid {
			turn.StartedAt = t.StartedAt.Time
		}
		work.Turns = append(work.Turns, turn)
	}
	return work, nil
}

func laterOf(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

func turnUnfinished(state string) bool {
	return state == string(domain.TurnStateQueued) || state == string(domain.TurnStateRunning)
}

func quotedMessages(content []ports.ChatContent) []string {
	var out []string
	for _, c := range content {
		if c.Excerpt != nil && c.Excerpt.Reference.MessageID != "" {
			out = append(out, c.Excerpt.Reference.MessageID)
		}
	}
	return out
}

// RequestShown reports whether a session's chat ever showed a request.
func (s *Store) RequestShown(ctx context.Context, id domain.SessionID, requestID string) (bool, error) {
	shown, err := s.qr.RequestShown(ctx, gen.RequestShownParams{SessionID: &id, RequestID: requestID})
	if err != nil {
		return false, errors.Errorf("read request %s of %s: %w", requestID, id, err)
	}
	return shown, nil
}

// NeedsInputNotified reports whether the user has an open needs-input notification for a session, or got one since a time.
func (s *Store) NeedsInputNotified(ctx context.Context, id domain.SessionID, since time.Time) (bool, error) {
	notified, err := s.qr.NeedsInputNotified(ctx, gen.NeedsInputNotifiedParams{SessionID: id, Since: since.UTC()})
	if err != nil {
		return false, errors.Errorf("read needs-input notifications of %s: %w", id, err)
	}
	return notified, nil
}

// WakeTurnEnded reports whether the orchestrator is done with a wake's turn: the one its input was sent again in or joined.
func (s *Store) WakeTurnEnded(ctx context.Context, turnID string) (bool, error) {
	for seen := map[string]bool{}; !seen[turnID]; {
		seen[turnID] = true
		turn, err := s.redeliveredTurn(ctx, turnID)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if !turn.State.Terminal() {
			return false, nil
		}
		if turn.PromotedToTurnID.String == "" {
			return true, nil
		}
		turnID = turn.PromotedToTurnID.String
	}
	return true, nil
}
