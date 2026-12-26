package store

import (
	"context"
	"database/sql"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// CreateOrchestratorDigestItem queues one digest line; false when its report is already queued.
func (s *Store) CreateOrchestratorDigestItem(ctx context.Context, item domain.OrchestratorDigestItem) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.CreateOrchestratorDigestItem(ctx, digestParams(item))
	if err != nil {
		return false, errors.Errorf("queue digest item %s: %w", item.ID, err)
	}
	return n > 0, nil
}

// PushReportToDigest queues a waiting report's line once; the report itself still waits for the orchestrator.
func (s *Store) PushReportToDigest(ctx context.Context, item domain.OrchestratorDigestItem) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.CreateOrchestratorDigestItem(ctx, digestParams(item))
	if err != nil {
		return false, errors.Errorf("push report %s to digest: %w", item.ReportID, err)
	}
	return n > 0, nil
}

// ListPendingOrchestratorDigestItems returns undelivered digest items by project, oldest first.
func (s *Store) ListPendingOrchestratorDigestItems(ctx context.Context) ([]domain.OrchestratorDigestItem, error) {
	rows, err := s.qr.ListPendingOrchestratorDigestItems(ctx)
	if err != nil {
		return nil, errors.Errorf("list digest items: %w", err)
	}
	out := make([]domain.OrchestratorDigestItem, len(rows))
	for i, r := range rows {
		out[i] = domain.OrchestratorDigestItem{
			ID: r.ID, ProjectID: domain.ProjectID(r.ProjectID), WakeKey: r.WakeKey, ReportID: r.ReportID,
			FollowUpID: r.FollowUpID, Text: r.Text, Detail: r.Detail, CreatedAt: r.CreatedAt, DeliveredAt: timeFromNull(r.DeliveredAt), DeliveredIn: r.DeliveredIn,
		}
	}
	return out, nil
}

// MarkOrchestratorDigestItemsDelivered records which message carried the items; it returns how many were still undelivered.
func (s *Store) MarkOrchestratorDigestItemsDelivered(ctx context.Context, ids []string, deliveredIn string, at time.Time) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.MarkOrchestratorDigestItemsDelivered(ctx, gen.MarkOrchestratorDigestItemsDeliveredParams{
		DeliveredAt: nullTime(at.UTC()), DeliveredIn: deliveredIn, Ids: ids,
	})
	if err != nil {
		return 0, errors.Errorf("mark digest items delivered: %w", err)
	}
	return int(n), nil
}

// DeleteDeliveredOrchestratorDigestItems deletes up to limit of a project's items delivered before cutoff.
func (s *Store) DeleteDeliveredOrchestratorDigestItems(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteDeliveredOrchestratorDigestItems(ctx, gen.DeleteDeliveredOrchestratorDigestItemsParams{
		ProjectID: string(projectID), Cutoff: nullTime(cutoff.UTC()), RowLimit: int64(limit),
	})
	if err != nil {
		return 0, errors.Errorf("delete digest items of %s: %w", projectID, err)
	}
	return int(n), nil
}

// SetReportsWakeKey records the wake that delivered reports.
func (s *Store) SetReportsWakeKey(ctx context.Context, ids []string, wakeKey string) error {
	if len(ids) == 0 || wakeKey == "" {
		return nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetReportsWakeKey(ctx, gen.SetReportsWakeKeyParams{WakeKey: nullString(wakeKey), Ids: ids}); err != nil {
		return errors.Errorf("set wake key %s: %w", wakeKey, err)
	}
	return nil
}

// ListRetainableReportIDs returns up to limit of a project's delivered reports created before cutoff, oldest first.
func (s *Store) ListRetainableReportIDs(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) ([]string, error) {
	ids, err := s.qr.ListRetainableReportIDs(ctx, gen.ListRetainableReportIDsParams{ProjectID: string(projectID), Cutoff: cutoff.UTC(), RowLimit: int64(limit)})
	if err != nil {
		return nil, errors.Errorf("list old reports of %s: %w", projectID, err)
	}
	return ids, nil
}

// DeleteDeliveredReports deletes delivered reports by id in one transaction; outputs cascade.
func (s *Store) DeleteDeliveredReports(ctx context.Context, ids []string) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var n int64
	err := s.inTx(ctx, "delete old reports", func(q *gen.Queries) error {
		var err error
		n, err = q.DeleteReportsByIDs(ctx, ids)
		return err
	})
	if err != nil {
		return 0, errors.Errorf("delete old reports: %w", err)
	}
	return int(n), nil
}

func digestParams(item domain.OrchestratorDigestItem) gen.CreateOrchestratorDigestItemParams {
	return gen.CreateOrchestratorDigestItemParams{
		ID: item.ID, ProjectID: string(item.ProjectID), WakeKey: item.WakeKey, ReportID: item.ReportID,
		FollowUpID: item.FollowUpID, Text: item.Text, Detail: item.Detail, CreatedAt: item.CreatedAt.UTC(),
	}
}

// TurnAbsorbedBy is the running turn a steered turn, or the later one its input was sent again in, joined; "" when it
// ran on its own.
func (s *Store) TurnAbsorbedBy(ctx context.Context, turnID string) (string, error) {
	turn, err := s.redeliveredTurn(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return turn.PromotedToTurnID.String, nil
}

// UserTurnStartedAt is when the turn a session was in at that time started; ok only when the user's own message led it.
func (s *Store) UserTurnStartedAt(ctx context.Context, id domain.SessionID, at time.Time) (time.Time, bool, error) {
	conversation, err := s.ConversationForSession(ctx, id)
	if errors.Is(err, ErrConversationNotFound) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, err
	}
	row, err := s.qr.SelectConversationTurnAt(ctx, gen.SelectConversationTurnAtParams{
		ConversationID: conversation.ID, At: sql.NullTime{Time: at.UTC(), Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, errors.Errorf("turn of %s at %s: %w", id, at, err)
	}
	if row.CompletedAt.Valid && row.CompletedAt.Time.Before(at) {
		return time.Time{}, false, nil
	}
	turn := turnToDomain(row)
	start, ok, err := s.TurnStart(ctx, conversation.ID, turn.ProviderTurnID)
	if err != nil || !ok || !domain.UserSentMessage(start.Origin, start.SenderSessionID, start.AuthoredByUser) {
		return time.Time{}, false, err
	}
	return row.StartedAt.Time, true, nil
}

// WakeTurnReply reports the state a turn ended in, or "" while it has not, and what a completed turn ended
// by saying: its assistant text after its last tool call, or "" when it ended on a tool call, said nothing,
// or was absorbed into another turn. A failed or stopped turn has no reply: its last text is narration it
// never got to finish. A turn stopped for the user's message and sent again ends with that later turn.
func (s *Store) WakeTurnReply(ctx context.Context, turnID string) (domain.TurnState, string, error) {
	turn, err := s.redeliveredTurn(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	turnID = turn.ID
	if !turn.State.Terminal() {
		return "", "", nil
	}
	// A wake steered into a running turn ends with no reply of its own: the turn that absorbed it answers
	// for both, in the chat when it is the user's turn or as its own wake's tell. Reading that reply here
	// would send it a second time.
	if turn.PromotedToTurnID.Valid && turn.PromotedToTurnID.String != "" {
		return domain.TurnStateCompleted, "", nil
	}
	if turn.State != domain.TurnStateCompleted {
		return turn.State, "", nil
	}
	texts, err := s.qr.SelectFinalAssistantTextsForTurn(ctx, sql.NullString{String: turnID, Valid: turnID != ""})
	if err != nil {
		return "", "", errors.Errorf("read final reply of turn %s: %w", turnID, err)
	}
	var parts []string
	for _, text := range texts {
		if text = strings.TrimSpace(text); text != "" {
			parts = append(parts, text)
		}
	}
	return turn.State, strings.Join(parts, "\n\n"), nil
}

// WakeTurnUser reports the turn a wake ended in, whether the user's own message joined it, and what the
// orchestrator wrote after the latest one, over every turn its input was sent again in.
func (s *Store) WakeTurnUser(ctx context.Context, turnID string) (endedIn string, joined bool, said []string, err error) {
	turns, err := s.redeliveredTurns(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return turnID, false, nil, nil
	}
	if err != nil {
		return "", false, nil, err
	}
	for _, turn := range turns {
		endedIn = turn.ID
		after, err := s.qr.SelectTurnLastUserSteerSequence(ctx, nullableString(turn.ID))
		if err != nil {
			return "", false, nil, errors.Errorf("read user steer of turn %s: %w", turn.ID, err)
		}
		if after > 0 {
			joined, said = true, nil
		}
		if !joined {
			continue
		}
		texts, err := s.qr.SelectTurnAssistantTextsAfter(ctx, gen.SelectTurnAssistantTextsAfterParams{
			TurnID: nullableString(turn.ID), AfterSequence: after,
		})
		if err != nil {
			return "", false, nil, errors.Errorf("read replies of turn %s: %w", turn.ID, err)
		}
		said = append(said, texts...)
	}
	return endedIn, joined, said, nil
}

func (s *Store) redeliveredTurn(ctx context.Context, turnID string) (gen.ConversationTurn, error) {
	turns, err := s.redeliveredTurns(ctx, turnID)
	if err != nil {
		return gen.ConversationTurn{}, err
	}
	return turns[len(turns)-1], nil
}

// redeliveredTurns follows a turn that was stopped or failed through the ones its input was sent again in.
func (s *Store) redeliveredTurns(ctx context.Context, turnID string) ([]gen.ConversationTurn, error) {
	var turns []gen.ConversationTurn
	seen := map[string]bool{}
	for next := turnID; !seen[next]; {
		seen[next] = true
		turn, err := s.qr.SelectConversationTurnByID(ctx, next)
		if err != nil {
			return nil, errors.Errorf("read turn %s: %w", next, err)
		}
		turns = append(turns, turn)
		if turn.State != domain.TurnStateInterrupted && turn.State != domain.TurnStateFailed {
			break
		}
		next, err = s.qr.SelectConversationRetryTurnIDBySource(ctx, gen.SelectConversationRetryTurnIDBySourceParams{
			ConversationID: turn.ConversationID, RetryOfTurnID: nullableString(turn.ID),
		})
		if errors.Is(err, sql.ErrNoRows) {
			break
		}
		if err != nil {
			return nil, errors.Errorf("read redelivery of turn %s: %w", turn.ID, err)
		}
	}
	return turns, nil
}
