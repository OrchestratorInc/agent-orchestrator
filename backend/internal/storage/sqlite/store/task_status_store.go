package store

import (
	"context"
	"database/sql"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// RecordTaskAssignment records that the Chat turn parent was running at at
// spawned worker or sent it work. It writes nothing unless parent is a live
// orchestrator and worker a worker of the same project, the rule
// recordSessionInteraction applies, and exactly one turn of parent was running
// at at.
func (s *Store) RecordTaskAssignment(ctx context.Context, parent, worker domain.SessionID, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTxDB(ctx, "record task assignment", func(q *gen.Queries, _ gen.DBTX) error {
		source, err := q.GetSession(ctx, parent)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		target, err := q.GetSession(ctx, worker)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if source.IsTerminated || source.Kind != domain.KindOrchestrator || target.Kind != domain.KindWorker ||
			source.ProjectID == nil || target.ProjectID == nil || *source.ProjectID == "" || *source.ProjectID != *target.ProjectID || source.ID == target.ID {
			return nil
		}
		conversation, err := q.SelectConversationBySession(ctx, &parent)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		running, err := q.ListTurnIDsActiveAt(ctx, gen.ListTurnIDsActiveAtParams{ConversationID: conversation.ID, At: sql.NullTime{Time: at.UTC(), Valid: true}})
		if err != nil || len(running) != 1 {
			return err
		}
		return q.InsertTaskAssignment(ctx, gen.InsertTaskAssignmentParams{
			ParentTurnID: running[0], WorkerSessionID: string(worker), ParentSessionID: string(parent), AssignedAt: at.UTC(),
		})
	})
}

// TaskTurnStart returns a turn of the conversation with only ID, RequestedAt
// and PromotedTo set.
func (s *Store) TaskTurnStart(ctx context.Context, conversationID, turnID string) (domain.TaskTurn, bool, error) {
	row, err := s.qr.SelectTaskTurnStart(ctx, gen.SelectTaskTurnStartParams{ConversationID: conversationID, ID: turnID})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.TaskTurn{}, false, nil
	}
	if err != nil {
		return domain.TaskTurn{}, false, errors.Errorf("select task turn %s: %w", turnID, err)
	}
	return domain.TaskTurn{ID: turnID, RequestedAt: row.RequestedAt, PromotedTo: row.PromotedToTurnID}, true, nil
}

// RecentTaskTurns returns the conversation's newest turns, newest first, with
// only ID and RequestedAt set.
func (s *Store) RecentTaskTurns(ctx context.Context, conversationID string, limit int) ([]domain.TaskTurn, error) {
	rows, err := s.qr.ListRecentTaskTurnStarts(ctx, gen.ListRecentTaskTurnStartsParams{ConversationID: conversationID, Limit: int64(limit)})
	if err != nil {
		return nil, errors.Errorf("list recent turns of %s: %w", conversationID, err)
	}
	out := make([]domain.TaskTurn, len(rows))
	for i, row := range rows {
		out[i] = domain.TaskTurn{ID: row.ID, RequestedAt: row.RequestedAt}
	}
	return out, nil
}

// TaskTurnsSince returns the conversation's turns requested at or after since.
func (s *Store) TaskTurnsSince(ctx context.Context, conversationID string, since time.Time) ([]domain.TaskTurn, error) {
	rows, err := s.qr.ListTaskTurnsSince(ctx, gen.ListTaskTurnsSinceParams{ConversationID: conversationID, RequestedAt: since})
	if err != nil {
		return nil, errors.Errorf("list turns of %s: %w", conversationID, err)
	}
	out := make([]domain.TaskTurn, len(rows))
	for i, row := range rows {
		out[i] = domain.TaskTurn{
			ID: row.ID, State: row.State, ErrorMessage: row.ErrorMessage, FailureCode: row.FailureCode,
			RequestedAt: row.RequestedAt, StartedAt: row.StartedAt.Time, CompletedAt: row.CompletedAt.Time,
			RetryOf: row.RetryOfTurnID, PromotedTo: row.PromotedToTurnID,
		}
	}
	return out, nil
}

// TaskTurnsOpenSince returns the conversation's turns requested at or after
// since, or still open or ended at or after since.
func (s *Store) TaskTurnsOpenSince(ctx context.Context, conversationID string, since time.Time) ([]domain.TaskTurn, error) {
	rows, err := s.qr.ListTaskTurnsOpenSince(ctx, gen.ListTaskTurnsOpenSinceParams{ConversationID: conversationID, Since: since})
	if err != nil {
		return nil, errors.Errorf("list open turns of %s: %w", conversationID, err)
	}
	out := make([]domain.TaskTurn, len(rows))
	for i, row := range rows {
		out[i] = domain.TaskTurn{
			ID: row.ID, State: row.State, ErrorMessage: row.ErrorMessage, FailureCode: row.FailureCode,
			RequestedAt: row.RequestedAt, RetryOf: row.RetryOfTurnID, PromotedTo: row.PromotedToTurnID,
		}
	}
	return out, nil
}

// TaskTurnSenders returns the user messages of the given turns.
func (s *Store) TaskTurnSenders(ctx context.Context, conversationID string, turnIDs []string) ([]domain.TaskTurnSender, error) {
	if len(turnIDs) == 0 {
		return nil, nil
	}
	ids := make([]sql.NullString, len(turnIDs))
	for i, id := range turnIDs {
		ids[i] = sql.NullString{String: id, Valid: true}
	}
	rows, err := s.qr.ListTaskTurnSenders(ctx, gen.ListTaskTurnSendersParams{ConversationID: conversationID, Turns: ids})
	if err != nil {
		return nil, errors.Errorf("list turn senders of %s: %w", conversationID, err)
	}
	out := make([]domain.TaskTurnSender, len(rows))
	for i, row := range rows {
		out[i] = domain.TaskTurnSender{
			TurnID: row.TurnID.String, Origin: row.Origin, AuthoredByUser: row.AuthoredByUser != 0, SenderSessionID: row.SenderSessionID,
			ClientMessageID: row.ClientMessageID,
		}
	}
	return out, nil
}

// PendingRequestTurns returns the turns with an approval or question waiting
// for an answer.
func (s *Store) PendingRequestTurns(ctx context.Context, conversationID string) ([]string, error) {
	rows, err := s.qr.ListPendingTurnRequests(ctx, conversationID)
	if err != nil {
		return nil, errors.Errorf("list pending requests of %s: %w", conversationID, err)
	}
	out := make([]string, 0, len(rows))
	for _, row := range rows {
		out = append(out, row.String)
	}
	return out, nil
}

// TurnReply returns the turn's last agent message.
func (s *Store) TurnReply(ctx context.Context, turnID string) (string, error) {
	text, err := s.qr.LatestTurnReply(ctx, sql.NullString{String: turnID, Valid: true})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errors.Errorf("read reply of turn %s: %w", turnID, err)
	}
	return text, nil
}

// TaskAssignmentsByParent returns parent's assignments made at or after since.
func (s *Store) TaskAssignmentsByParent(ctx context.Context, parent domain.SessionID, since time.Time) ([]domain.TaskAssignment, error) {
	rows, err := s.qr.ListTaskAssignmentsByParent(ctx, gen.ListTaskAssignmentsByParentParams{ParentSessionID: string(parent), AssignedAt: since.UTC()})
	if err != nil {
		return nil, errors.Errorf("list assignments of %s: %w", parent, err)
	}
	return taskAssignmentsFromGen(rows), nil
}

// TaskAssignmentsByWorkers returns every assignment of the given workers.
func (s *Store) TaskAssignmentsByWorkers(ctx context.Context, workers []domain.SessionID) ([]domain.TaskAssignment, error) {
	if len(workers) == 0 {
		return nil, nil
	}
	rows, err := s.qr.ListTaskAssignmentsByWorkers(ctx, sessionIDStrings(workers))
	if err != nil {
		return nil, errors.Errorf("list worker assignments: %w", err)
	}
	return taskAssignmentsFromGen(rows), nil
}

// ReportsBySessionsSince returns the sessions' reports filed at or after since.
func (s *Store) ReportsBySessionsSince(ctx context.Context, sessions []domain.SessionID, since time.Time) ([]domain.ReportRecord, error) {
	if len(sessions) == 0 {
		return nil, nil
	}
	rows, err := s.qr.ListReportsBySessionsSince(ctx, gen.ListReportsBySessionsSinceParams{Sessions: sessionIDStrings(sessions), Since: since.UTC()})
	if err != nil {
		return nil, errors.Errorf("list reports of sessions: %w", err)
	}
	return reportsFromGen(rows), nil
}

// ReportsDeliveredToTurns returns the project's reports delivered into turns.
func (s *Store) ReportsDeliveredToTurns(ctx context.Context, project domain.ProjectID, turns []string) ([]domain.ReportRecord, error) {
	if len(turns) == 0 {
		return nil, nil
	}
	rows, err := s.qr.ListReportsDeliveredToTurns(ctx, gen.ListReportsDeliveredToTurnsParams{ProjectID: string(project), Turns: turns})
	if err != nil {
		return nil, errors.Errorf("list reports delivered to turns: %w", err)
	}
	return reportsFromGen(rows), nil
}

func taskAssignmentsFromGen(rows []gen.TaskAssignment) []domain.TaskAssignment {
	out := make([]domain.TaskAssignment, len(rows))
	for i, row := range rows {
		out[i] = domain.TaskAssignment{
			ParentTurnID: row.ParentTurnID, Worker: domain.SessionID(row.WorkerSessionID),
			Parent: domain.SessionID(row.ParentSessionID), AssignedAt: row.AssignedAt,
		}
	}
	return out
}

func reportsFromGen(rows []gen.Report) []domain.ReportRecord {
	out := make([]domain.ReportRecord, len(rows))
	for i, row := range rows {
		out[i] = reportFromGen(row)
	}
	return out
}

func sessionIDStrings(ids []domain.SessionID) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = string(id)
	}
	return out
}
