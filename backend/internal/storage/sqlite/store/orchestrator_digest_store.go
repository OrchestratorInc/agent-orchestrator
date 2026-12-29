package store

import (
	"context"
	"database/sql"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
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

// TurnFromSubagent reports whether a turn brought an orchestrator its own subagents' results.
func (s *Store) TurnFromSubagent(ctx context.Context, turnID string) (bool, error) {
	var from bool
	err := s.readDB.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM conversation_messages
		WHERE turn_id = ? AND role = 'user' AND origin = 'automation' AND authored_by_user = 0 AND instr(text, ?) > 0)`, turnID, orchestratorv2.SubagentNote).Scan(&from)
	if err != nil {
		return false, errors.Errorf("read what started turn %s: %w", turnID, err)
	}
	return from, nil
}

// TurnFromSessionMessage reports whether a turn was opened by another session's direct message.
func (s *Store) TurnFromSessionMessage(ctx context.Context, turnID string) (bool, error) {
	originID := turnID
	for hops := 0; hops < maxRetryLineageHops; hops++ {
		turn, err := s.TurnByID(ctx, originID)
		if errors.Is(err, domain.ErrNoConversationTurn) {
			if hops > 0 {
				return false, nil
			}
			break
		}
		if err != nil {
			return false, errors.Errorf("read turn %s: %w", originID, err)
		}
		if turn.RetryOfTurnID == "" {
			break
		}
		if hops == maxRetryLineageHops-1 {
			return false, nil
		}
		originID = turn.RetryOfTurnID
	}
	var origin string
	var authoredByUser, continuation int
	var senderSessionID, senderHostID string
	err := s.readDB.QueryRowContext(ctx, `SELECT origin, authored_by_user, continuation, sender_session_id, sender_host_id
		FROM conversation_messages
		WHERE turn_id = ? AND role = 'user'
		ORDER BY sequence ASC
		LIMIT 1`, originID).Scan(&origin, &authoredByUser, &continuation, &senderSessionID, &senderHostID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("read lead message of turn %s: %w", originID, err)
	}
	return origin == string(domain.MessageOriginAutomation) &&
		authoredByUser == 0 &&
		continuation == 0 &&
		(senderSessionID != "" || senderHostID != ""), nil
}

// OpenQuestionText is everything a turn's question cards the user has not answered say: questions, context and options.
func (s *Store) OpenQuestionText(ctx context.Context, turnID string) (string, error) {
	var text string
	err := s.readDB.QueryRowContext(ctx, `SELECT COALESCE(group_concat(a.summary || char(10) || COALESCE((
		SELECT group_concat(t.value, char(10)) FROM json_tree(CASE WHEN json_valid(a.detail_json) THEN a.detail_json ELSE '{}' END) t WHERE t.type = 'text'), ''), char(10)), '')
		FROM conversation_activities a WHERE a.turn_id = ? AND a.kind = 'user_input' AND a.status = 'pending'`, turnID).Scan(&text)
	if err != nil {
		return "", errors.Errorf("read open question of turn %s: %w", turnID, err)
	}
	return text, nil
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
