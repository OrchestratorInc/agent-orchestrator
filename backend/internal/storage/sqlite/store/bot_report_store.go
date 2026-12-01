package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// botReportOutput is one output as stored in bot_reports.outputs.
type botReportOutput struct {
	Kind      domain.ReportOutputKind `json:"kind"`
	Reference string                  `json:"reference"`
	Label     string                  `json:"label,omitempty"`
}

// InsertBotReport persists a report from a bot's worker.
func (s *Store) InsertBotReport(ctx context.Context, report domain.BotReport) error {
	outputs := make([]botReportOutput, 0, len(report.Outputs))
	for _, output := range report.Outputs {
		outputs = append(outputs, botReportOutput(output))
	}
	encoded, err := json.Marshal(outputs)
	if err != nil {
		return fmt.Errorf("encode bot report outputs: %w", err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.InsertBotReport(ctx, gen.InsertBotReportParams{
		ID:          report.ID,
		BotID:       report.BotID,
		SessionID:   report.SessionID,
		State:       report.State,
		Note:        report.Note,
		Message:     report.Message,
		Outputs:     string(encoded),
		CreatedAt:   report.CreatedAt.UTC(),
		AvailableAt: report.AvailableAt.UTC(),
	}); err != nil {
		return fmt.Errorf("insert bot report %s: %w", report.ID, err)
	}
	return nil
}

// ListDueBotReports returns, for each bot with an undelivered report
// available by now, all of its undelivered reports, so checkpoints still
// waiting go out with it. Grouped by bot, oldest first within each bot.
func (s *Store) ListDueBotReports(ctx context.Context, now time.Time) ([]domain.BotReport, error) {
	rows, err := s.qr.ListDueBotReports(ctx, now.UTC())
	if err != nil {
		return nil, fmt.Errorf("list due bot reports: %w", err)
	}
	return botReportsFromGen(rows)
}

// ListBotReportsBySession returns one worker's reports, oldest first.
func (s *Store) ListBotReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.BotReport, error) {
	rows, err := s.qr.ListBotReportsBySession(ctx, id)
	if err != nil {
		return nil, fmt.Errorf("list bot reports of session %s: %w", id, err)
	}
	return botReportsFromGen(rows)
}

// MarkBotReportDelivered records that the home session has the report.
func (s *Store) MarkBotReportDelivered(ctx context.Context, id string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.qw.MarkBotReportDelivered(ctx, gen.MarkBotReportDeliveredParams{
		DeliveredAt: sql.NullTime{Time: at.UTC(), Valid: true},
		ID:          id,
	}); err != nil {
		return fmt.Errorf("mark bot report %s delivered: %w", id, err)
	}
	return nil
}

// DeferBotReport puts an undelivered report off until next, recording why.
func (s *Store) DeferBotReport(ctx context.Context, id string, next time.Time, cause string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.qw.DeferBotReport(ctx, gen.DeferBotReportParams{AvailableAt: next.UTC(), LastError: cause, ID: id}); err != nil {
		return fmt.Errorf("defer bot report %s: %w", id, err)
	}
	return nil
}

func botReportsFromGen(rows []gen.BotReport) ([]domain.BotReport, error) {
	out := make([]domain.BotReport, 0, len(rows))
	for _, row := range rows {
		var outputs []botReportOutput
		if err := json.Unmarshal([]byte(row.Outputs), &outputs); err != nil {
			return nil, fmt.Errorf("decode outputs of bot report %s: %w", row.ID, err)
		}
		report := domain.BotReport{
			ID: row.ID, BotID: row.BotID, SessionID: row.SessionID, State: row.State,
			Note: row.Note, Message: row.Message, CreatedAt: row.CreatedAt, AvailableAt: row.AvailableAt,
			Attempts: row.Attempts, LastError: row.LastError,
		}
		if row.DeliveredAt.Valid {
			report.DeliveredAt = row.DeliveredAt.Time
		}
		for _, output := range outputs {
			report.Outputs = append(report.Outputs, domain.ReportOutput(output))
		}
		out = append(out, report)
	}
	return out, nil
}
