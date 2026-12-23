package budget

import (
	"context"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorbudget"
)

// sessions fills in what each session used in the last 24 hours and whether it
// holds an agent process now.
func (s *Service) sessions(ctx context.Context, projectID domain.ProjectID, in *orchestratorbudget.Readings) error {
	report, err := s.deps.Usage.Report(ctx, 1, 0, "UTC", projectID)
	if err != nil {
		return errors.Errorf("read usage: %w", err)
	}
	in.Since = report.Since
	var records []domain.SessionRecord
	if projectID == "" {
		records, err = s.deps.Store.ListAllSessions(ctx)
	} else {
		records, err = s.deps.Store.ListSessions(ctx, projectID)
	}
	if err != nil {
		return errors.Errorf("list sessions: %w", err)
	}
	used := map[domain.SessionID]domain.UsageReportSession{}
	for _, session := range report.Sessions {
		used[session.SessionID] = session
	}
	records = slices.DeleteFunc(records, func(r domain.SessionRecord) bool {
		_, worked := used[r.ID]
		return r.IsTaskPreparation || !worked && r.IsTerminated && r.Activity.LastActivityAt.Before(report.Since)
	})
	ids := make([]domain.SessionID, len(records))
	for i, record := range records {
		ids[i] = record.ID
	}
	spans, err := s.deps.Store.ListTurnSpans(ctx, ids, report.Since)
	if err != nil {
		return err
	}
	turns := map[domain.SessionID][]orchestratorbudget.Turn{}
	for _, span := range spans {
		turn := orchestratorbudget.Turn{StartedAt: span.StartedAt}
		if !span.EndedAt.IsZero() {
			turn.EndedAt = &span.EndedAt
		}
		turns[span.SessionID] = append(turns[span.SessionID], turn)
	}

	holds := map[domain.SessionID]bool{}
	processes, err := s.deps.Processes.ListMemory(ctx, projectID)
	if err != nil {
		// No process table on this platform, or it could not be read now.
		in.Unknown = append(in.Unknown, orchestratorbudget.UnknownProcesses)
	}
	for _, process := range processes {
		holds[process.SessionID] = err == nil
	}

	for _, record := range records {
		session := orchestratorbudget.SessionReading{
			SessionID: string(record.ID), ProjectID: string(record.ProjectID), Title: record.DisplayName, Kind: string(record.Kind), Harness: string(record.Harness),
			Turns: turns[record.ID], Activity: string(record.Activity.State), LastActiveAt: record.Activity.LastActivityAt, Ended: record.IsTerminated,
		}
		if row, ok := used[record.ID]; ok {
			session.Tokens = &row.Tokens
			delete(used, record.ID)
		}
		if holds[record.ID] {
			session.Holds = orchestratorbudget.HoldsProcess
			last, ok, err := s.deps.Store.GetLatestReportBySession(ctx, record.ID)
			if err != nil {
				return errors.Errorf("read the last report of %s: %w", record.ID, err)
			}
			if ok && last.State == domain.ReportDone {
				session.DoneAt = &last.CreatedAt
			}
		}
		in.Sessions = append(in.Sessions, session)
	}
	// Used tokens, but its session was deleted since.
	for _, row := range report.Sessions {
		if _, left := used[row.SessionID]; left {
			in.Sessions = append(in.Sessions, orchestratorbudget.SessionReading{
				SessionID: string(row.SessionID), ProjectID: string(row.ProjectID), Title: row.Title, Harness: string(row.Harness), Tokens: &row.Tokens, Ended: true,
			})
		}
	}
	return nil
}
