package store

import (
	"context"
	"database/sql"
	"sort"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// CreateReport atomically persists one validated report and all outputs.
func (s *Store) CreateReport(ctx context.Context, rec domain.ReportRecord) (domain.ReportRecord, error) {
	if err := rec.Validate(); err != nil {
		return domain.ReportRecord{}, err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var row gen.Report
	err := s.inTx(ctx, "create report", func(q *gen.Queries) error {
		var err error
		row, err = q.CreateReport(ctx, gen.CreateReportParams{
			ID: rec.ID, SessionID: string(rec.SessionID), ProjectID: string(rec.ProjectID),
			State: string(rec.State), Note: rec.Note, Message: rec.Message,
			CreatedAt: rec.CreatedAt, AvailableAt: rec.AvailableAt,
			SettlementDeadline: nullTime(rec.SettlementDeadline), RepeatCount: rec.RepeatCount,
			TargetSessionID: string(rec.TargetSessionID),
			DeliveryState:   string(rec.DeliveryState),
			FollowUpID:      rec.FollowUpID,
		})
		if err != nil {
			return err
		}
		for i, output := range rec.Outputs {
			if err := q.CreateReportOutput(ctx, gen.CreateReportOutputParams{
				ReportID: rec.ID, Position: int64(i), Kind: string(output.Kind),
				Reference: output.Reference, Label: output.Label,
			}); err != nil {
				return err
			}
		}
		cause := domain.DeliveryCauseEmitted
		if rec.DeliveryState == domain.ReportAbandoned {
			cause = domain.DeliveryCauseAbandoned
		}
		return recordReportDeliveryEvents(ctx, q, []gen.Report{row}, "", cause, "", rec.CreatedAt)
	})
	if err != nil {
		return domain.ReportRecord{}, errors.Errorf("create report %s: %w", rec.ID, err)
	}
	created := reportFromGen(row)
	created.Outputs = append([]domain.ReportOutput(nil), rec.Outputs...)
	return created, nil
}

// GetReport returns one report by durable ID with its ordered outputs.
func (s *Store) GetReport(ctx context.Context, id string) (domain.ReportRecord, bool, error) {
	row, err := s.qr.GetReport(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ReportRecord{}, false, nil
	}
	if err != nil {
		return domain.ReportRecord{}, false, errors.Errorf("get report %s: %w", id, err)
	}
	rec, err := s.reportWithOutputs(ctx, row)
	if err != nil {
		return domain.ReportRecord{}, false, err
	}
	return rec, true, nil
}

// ListReportsBySession returns a worker's reports in creation order.
func (s *Store) ListReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListReportsBySession(ctx, string(id))
	if err != nil {
		return nil, errors.Errorf("list reports: %w", err)
	}
	return s.reportsWithOutputs(ctx, rows)
}

// ListReportedPRURLs returns only a worker's structured created-PR outputs.
func (s *Store) ListReportedPRURLs(ctx context.Context, id domain.SessionID) ([]string, error) {
	urls, err := s.qr.ListReportedPRURLs(ctx, string(id))
	if err != nil {
		return nil, errors.Errorf("list reported PR URLs for %s: %w", id, err)
	}
	return urls, nil
}

// ListReportsByProject is the read-only persisted report projection. Consumers
// such as Project Summary do not participate in the delivery claim lifecycle.
func (s *Store) ListReportsByProject(ctx context.Context, id domain.ProjectID) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListReportsByProject(ctx, string(id))
	if err != nil {
		return nil, errors.Errorf("list project reports: %w", err)
	}
	return s.reportsWithOutputs(ctx, rows)
}

// ListPendingReportSchedule returns the earliest pending work regardless of
// availability so a coordinator can restore the original deadline after restart.
func (s *Store) ListPendingReportSchedule(ctx context.Context, limit int64) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListPendingReportSchedule(ctx, limit)
	if err != nil {
		return nil, errors.Errorf("list report schedule: %w", err)
	}
	return s.reportsWithOutputs(ctx, rows)
}

// ListPendingReportsOfDoneProjects returns every pending report of each lane
// that has a pending done report, regardless of its settlement deadline, in
// claim order per lane. The coordinator uses it to flush a done batch early
// once the project's other workers have stopped.
func (s *Store) ListPendingReportsOfDoneProjects(ctx context.Context) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListPendingReportsOfDoneProjects(ctx)
	if err != nil {
		return nil, errors.Errorf("list pending reports of done projects: %w", err)
	}
	out := make([]domain.ReportRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, reportFromGen(row))
	}
	return out, nil
}

// ClaimPendingReportBatch atomically claims every pending report in a lane.
// A due, attention, or piggyback trigger therefore includes earlier batch work.
func (s *Store) ClaimPendingReportBatch(ctx context.Context, lane domain.ReportLane, token string, at time.Time) ([]domain.ReportRecord, error) {
	if (lane.ProjectID == "" && lane.Target == "") || token == "" || at.IsZero() {
		return nil, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var rows []gen.Report
	err := s.inTx(ctx, "claim project report batch", func(q *gen.Queries) error {
		scheduled, err := q.ListPendingReportsByProjectSchedule(ctx, gen.ListPendingReportsByProjectScheduleParams{
			ProjectID: string(lane.ProjectID), TargetSessionID: string(lane.Target), Limit: 1,
		})
		if err != nil || len(scheduled) == 0 {
			return err
		}
		batchID := scheduled[0].DeliveryBatchID
		if batchID == "" {
			batchID = "report-batch:" + scheduled[0].ID
			if err := q.AssignPendingReportsToBatch(ctx, gen.AssignPendingReportsToBatchParams{
				DeliveryBatchID: batchID, ProjectID: string(lane.ProjectID), TargetSessionID: string(lane.Target),
			}); err != nil {
				return err
			}
		}
		rows, err = q.ClaimPendingReportsByBatch(ctx, gen.ClaimPendingReportsByBatchParams{
			ProjectID: string(lane.ProjectID), DeliveryBatchID: batchID,
			ClaimToken: token, ClaimedAt: nullTime(at),
		})
		if err != nil {
			return err
		}
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportPending, domain.DeliveryCauseClaimed, "", at)
	})
	if err != nil {
		return nil, errors.Errorf("claim project report batch: %w", err)
	}
	return s.reportsWithOutputs(ctx, orderedReportRows(rows))
}

// AcknowledgeReportBatch completes only the project batch holding token, and records turnID on the watches its reports fired.
func (s *Store) AcknowledgeReportBatch(ctx context.Context, projectID domain.ProjectID, token string, at time.Time, turnID string) (int, error) {
	if token == "" || at.IsZero() {
		return 0, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	acknowledged := 0
	err := s.inTx(ctx, "acknowledge project report batch", func(q *gen.Queries) error {
		rows, err := q.AcknowledgeReportBatch(ctx, gen.AcknowledgeReportBatchParams{
			ProjectID: string(projectID), ClaimToken: token, AcknowledgedAt: nullTime(at), DeliveredTurnID: turnID,
		})
		if err != nil {
			return err
		}
		acknowledged = len(rows)
		if err := recordReportDeliveryEvents(ctx, q, rows, domain.ReportClaimed, domain.DeliveryCauseAcknowledged, turnID, at); err != nil {
			return err
		}
		if turnID == "" || len(rows) == 0 {
			return nil
		}
		ids := make([]string, len(rows))
		for i, row := range rows {
			ids[i] = row.ID
		}
		return q.SetReportWatchesFiredTurn(ctx, gen.SetReportWatchesFiredTurnParams{FiredTurnID: turnID, ReportIds: ids})
	})
	if err != nil {
		return 0, err
	}
	return acknowledged, nil
}

// ReleaseReportBatch returns the matching project batch to pending without
// moving any report's original deadline later.
func (s *Store) ReleaseReportBatch(ctx context.Context, projectID domain.ProjectID, token string, at time.Time, lastError string) (int, error) {
	if token == "" || at.IsZero() {
		return 0, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var count int
	err := s.inTx(ctx, "release project report batch", func(q *gen.Queries) error {
		rows, err := q.ReleaseReportBatch(ctx, gen.ReleaseReportBatchParams{
			ProjectID: string(projectID), ClaimToken: token, AvailableAt: at, LastError: lastError,
		})
		if err != nil {
			return err
		}
		count = len(rows)
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportClaimed, domain.DeliveryCauseReleased, lastError, at)
	})
	if err != nil {
		return 0, errors.Errorf("release project report batch: %w", err)
	}
	return count, nil
}

// DeferReportBatch coalesces a throttled urgent retry until it may request the
// next interruption. Unlike failure release, this intentionally moves its
// delivery availability later.
func (s *Store) DeferReportBatch(ctx context.Context, projectID domain.ProjectID, token string, at time.Time, lastError string) (int, error) {
	if token == "" || at.IsZero() {
		return 0, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var count int
	err := s.inTx(ctx, "defer project report batch", func(q *gen.Queries) error {
		rows, err := q.DeferReportBatch(ctx, gen.DeferReportBatchParams{
			ProjectID: string(projectID), ClaimToken: token, AvailableAt: at, LastError: lastError,
		})
		if err != nil {
			return err
		}
		count = len(rows)
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportClaimed, domain.DeliveryCauseDeferred, lastError, time.Now())
	})
	if err != nil {
		return 0, errors.Errorf("defer project report batch: %w", err)
	}
	return count, nil
}

// FailReportBatch marks the matching project batch permanently failed after reaching the attempt limit.
func (s *Store) FailReportBatch(ctx context.Context, projectID domain.ProjectID, token string, at time.Time, lastError string) (int, error) {
	if token == "" || at.IsZero() {
		return 0, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var count int
	err := s.inTx(ctx, "fail project report batch", func(q *gen.Queries) error {
		rows, err := q.FailReportBatch(ctx, gen.FailReportBatchParams{
			ProjectID: string(projectID), ClaimToken: token, LastError: lastError,
		})
		if err != nil {
			return err
		}
		count = len(rows)
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportClaimed, domain.DeliveryCauseFailed, lastError, at)
	})
	if err != nil {
		return 0, errors.Errorf("fail project report batch: %w", err)
	}
	return count, nil
}

// RetryUnacknowledgedReportBatch atomically records a submitted-but-unobserved
// attempt and either defers the batch or fails it at the durable attempt limit.
// The returned count includes only reports transitioned to failed.
func (s *Store) RetryUnacknowledgedReportBatch(ctx context.Context, projectID domain.ProjectID, token string, retryAt time.Time, limit int, lastError string) (int, error) {
	if token == "" || retryAt.IsZero() || limit <= 0 {
		return 0, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	failed := 0
	err := s.inTx(ctx, "retry unacknowledged report batch", func(q *gen.Queries) error {
		attempts, err := q.IncrementUnacknowledgedReportBatch(ctx, gen.IncrementUnacknowledgedReportBatchParams{
			ProjectID: string(projectID), ClaimToken: token,
		})
		if err != nil || len(attempts) == 0 {
			return err
		}
		now := time.Now().UTC()
		for _, count := range attempts {
			if count >= int64(limit) {
				rows, err := q.FailReportBatch(ctx, gen.FailReportBatchParams{
					ProjectID: string(projectID), ClaimToken: token, LastError: lastError,
				})
				if err != nil {
					return err
				}
				failed = len(rows)
				return recordReportDeliveryEvents(ctx, q, rows, domain.ReportClaimed, domain.DeliveryCauseFailed, lastError, now)
			}
		}
		rows, err := q.DeferReportBatch(ctx, gen.DeferReportBatchParams{
			ProjectID: string(projectID), ClaimToken: token, AvailableAt: retryAt, LastError: lastError,
		})
		if err != nil {
			return err
		}
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportClaimed, domain.DeliveryCauseDeferred, lastError, now)
	})
	if err != nil {
		return 0, errors.Errorf("retry unacknowledged report batch: %w", err)
	}
	return failed, nil
}

// AbandonReportBatch aliases FailReportBatch for callers referencing abandonment.
func (s *Store) AbandonReportBatch(ctx context.Context, projectID domain.ProjectID, token string, at time.Time, lastError string) (int, error) {
	return s.FailReportBatch(ctx, projectID, token, at, lastError)
}

// AcquireReportInterrupt durably enforces the per-worker interruption window.
func (s *Store) AcquireReportInterrupt(ctx context.Context, sessionID domain.SessionID, at time.Time, window time.Duration) (bool, time.Time, error) {
	if sessionID == "" || at.IsZero() || window <= 0 {
		return false, time.Time{}, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	acquired := false
	next := at
	err := s.inTx(ctx, "acquire report interrupt", func(q *gen.Queries) error {
		last, err := q.GetReportInterrupt(ctx, string(sessionID))
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && last.After(at.Add(-window)) {
			next = last.Add(window)
			return nil
		}
		if err := q.PutReportInterrupt(ctx, gen.PutReportInterruptParams{SessionID: string(sessionID), LastInterruptedAt: at}); err != nil {
			return err
		}
		acquired = true
		return nil
	})
	return acquired, next, err
}

// ListPendingReports returns reports eligible for a later delivery batch.
func (s *Store) ListPendingReports(ctx context.Context, at time.Time, limit int64) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListPendingReports(ctx, gen.ListPendingReportsParams{AvailableAt: at, Limit: limit})
	if err != nil {
		return nil, errors.Errorf("list pending reports: %w", err)
	}
	return s.reportsWithOutputs(ctx, rows)
}

// ClaimReport atomically fences one pending report to a delivery attempt token.
func (s *Store) ClaimReport(ctx context.Context, id, token string, at time.Time) (domain.ReportRecord, bool, error) {
	return s.updateReportClaim(ctx, id, token, at, "claim", domain.ReportPending, domain.DeliveryCauseClaimed, "", at, func(q *gen.Queries) (gen.Report, error) {
		return q.ClaimReport(ctx, gen.ClaimReportParams{ID: id, ClaimToken: token, ClaimedAt: nullTime(at)})
	})
}

// AcknowledgeReport completes only the delivery attempt holding the current token.
func (s *Store) AcknowledgeReport(ctx context.Context, id, token string, at time.Time) (domain.ReportRecord, bool, error) {
	return s.updateReportClaim(ctx, id, token, at, "acknowledge", domain.ReportClaimed, domain.DeliveryCauseAcknowledged, "", at, func(q *gen.Queries) (gen.Report, error) {
		return q.AcknowledgeReport(ctx, gen.AcknowledgeReportParams{ID: id, ClaimToken: token, AcknowledgedAt: nullTime(at)})
	})
}

// ReleaseReport returns the matching token's claim to pending with retry metadata.
func (s *Store) ReleaseReport(ctx context.Context, id, token string, availableAt time.Time, lastError string) (domain.ReportRecord, bool, error) {
	return s.updateReportClaim(ctx, id, token, availableAt, "release", domain.ReportClaimed, domain.DeliveryCauseReleased, lastError, time.Now(), func(q *gen.Queries) (gen.Report, error) {
		return q.ReleaseReport(ctx, gen.ReleaseReportParams{ID: id, ClaimToken: token, AvailableAt: availableAt, LastError: lastError})
	})
}

func (s *Store) updateReportClaim(ctx context.Context, id, token string, at time.Time, action string, from domain.ReportDeliveryState, cause domain.ReportDeliveryCause, reason string, occurredAt time.Time, update func(*gen.Queries) (gen.Report, error)) (domain.ReportRecord, bool, error) {
	if id == "" || token == "" || at.IsZero() {
		return domain.ReportRecord{}, false, domain.ErrInvalidReport
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var row gen.Report
	found := false
	err := s.inTx(ctx, action+" report", func(q *gen.Queries) error {
		var err error
		row, err = update(q)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		return recordReportDeliveryEvents(ctx, q, []gen.Report{row}, from, cause, reason, occurredAt)
	})
	if err != nil {
		return domain.ReportRecord{}, false, errors.Errorf("%s report %s: %w", action, id, err)
	}
	if !found {
		return domain.ReportRecord{}, false, nil
	}
	rec, err := s.reportWithOutputs(ctx, row)
	return rec, err == nil, err
}

// RequeueClaimedReports atomically recovers claims owned by a prior daemon process.
func (s *Store) RequeueClaimedReports(ctx context.Context) (int64, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var count int64
	err := s.inTx(ctx, "requeue claimed reports", func(q *gen.Queries) error {
		rows, err := q.RequeueClaimedReports(ctx)
		if err != nil {
			return err
		}
		count = int64(len(rows))
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportClaimed, domain.DeliveryCauseRestartRequeue, "delivery claim recovered after daemon restart", time.Now())
	})
	if err != nil {
		return 0, errors.Errorf("requeue claimed reports: %w", err)
	}
	return count, nil
}

func (s *Store) reportWithOutputs(ctx context.Context, row gen.Report) (domain.ReportRecord, error) {
	outputs, err := s.qr.ListReportOutputs(ctx, row.ID)
	if err != nil {
		return domain.ReportRecord{}, errors.Errorf("list report %s outputs: %w", row.ID, err)
	}
	rec := reportFromGen(row)
	rec.Outputs = make([]domain.ReportOutput, len(outputs))
	for i, output := range outputs {
		rec.Outputs[i] = domain.ReportOutput{Kind: domain.ReportOutputKind(output.Kind), Reference: output.Reference, Label: output.Label}
	}
	return rec, nil
}

func (s *Store) reportsWithOutputs(ctx context.Context, rows []gen.Report) ([]domain.ReportRecord, error) {
	out := make([]domain.ReportRecord, 0, len(rows))
	for _, row := range rows {
		rec, err := s.reportWithOutputs(ctx, row)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, nil
}

func orderedReportRows(rows []gen.Report) []gen.Report {
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].CreatedAt.Equal(rows[j].CreatedAt) {
			return rows[i].ID < rows[j].ID
		}
		return rows[i].CreatedAt.Before(rows[j].CreatedAt)
	})
	return rows
}

func reportFromGen(r gen.Report) domain.ReportRecord {
	return domain.ReportRecord{
		ID: r.ID, SessionID: domain.SessionID(r.SessionID), ProjectID: domain.ProjectID(r.ProjectID),
		State: domain.ReportState(r.State), Note: r.Note, Message: r.Message, CreatedAt: r.CreatedAt,
		DeliveryState: domain.ReportDeliveryState(r.DeliveryState), AvailableAt: r.AvailableAt,
		SettlementDeadline: timeFromNull(r.SettlementDeadline), RepeatCount: r.RepeatCount,
		ClaimToken: r.ClaimToken, ClaimedAt: timeFromNull(r.ClaimedAt), DeliveryAttempts: r.DeliveryAttempts,
		AcknowledgedAt: timeFromNull(r.AcknowledgedAt), LastError: r.LastError,
		DeliveryBatchID: r.DeliveryBatchID, TargetSessionID: domain.SessionID(r.TargetSessionID),
		DeliveredTurnID: r.DeliveredTurnID,
		FilterDecision:  domain.ReportFilterDecision(r.FilterDecision.String), FilterReason: r.FilterReason.String,
		FollowUpID: r.FollowUpID, WakeKey: r.WakeKey.String,
	}
}

// ListPendingReportsBySession returns a worker's undelivered reports in creation order.
func (s *Store) ListPendingReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListPendingReportsBySession(ctx, string(id))
	if err != nil {
		return nil, errors.Errorf("list pending reports of %s: %w", id, err)
	}
	return s.reportsWithOutputs(ctx, rows)
}

// GetLatestReportBySession returns a worker's newest report.
func (s *Store) GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error) {
	row, err := s.qr.GetLatestReportBySession(ctx, string(id))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ReportRecord{}, false, nil
	}
	if err != nil {
		return domain.ReportRecord{}, false, errors.Errorf("latest report of %s: %w", id, err)
	}
	return reportFromGen(row), true, nil
}

// SetReportFilterDecision records the wake filter's decision on a pending report.
func (s *Store) SetReportFilterDecision(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, availableAt time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.SetReportFilterDecision(ctx, gen.SetReportFilterDecisionParams{
		FilterDecision: nullString(string(decision)), FilterReason: nullString(reason), AvailableAt: availableAt.UTC(), ID: id,
	})
	if err != nil {
		return false, errors.Errorf("set filter decision of report %s: %w", id, err)
	}
	return n > 0, nil
}

// RetireFilteredReport marks a pending report handled without delivering it.
func (s *Store) RetireFilteredReport(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	retired := false
	err := s.inTx(ctx, "retire report", func(q *gen.Queries) error {
		rows, err := q.RetireFilteredReport(ctx, retireParams(id, decision, reason, at))
		if err != nil || len(rows) == 0 {
			return err
		}
		retired = true
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportPending, domain.DeliveryCauseRetired, reason, at)
	})
	if err != nil {
		return false, errors.Errorf("retire report %s: %w", id, err)
	}
	return retired, nil
}

// AbsorbRepeatReport counts repeat in kept's repeat_count and retires repeat; false when kept is no longer pending.
func (s *Store) AbsorbRepeatReport(ctx context.Context, kept, repeat domain.ReportRecord, reason string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	absorbed := false
	err := s.inTx(ctx, "absorb repeat report", func(q *gen.Queries) error {
		n, err := q.AddReportRepeats(ctx, gen.AddReportRepeatsParams{Repeats: repeat.RepeatCount, ID: kept.ID})
		if err != nil || n == 0 {
			return err
		}
		rows, err := q.RetireFilteredReport(ctx, retireParams(repeat.ID, domain.ReportFilterHold, reason, at))
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return errRepeatNotPending
		}
		if err := recordReportDeliveryEvents(ctx, q, rows, domain.ReportPending, domain.DeliveryCauseRetired, reason, at); err != nil {
			return err
		}
		absorbed = true
		return nil
	})
	if errors.Is(err, errRepeatNotPending) {
		return false, nil
	}
	if err != nil {
		return false, errors.Errorf("absorb report %s into %s: %w", repeat.ID, kept.ID, err)
	}
	return absorbed, nil
}

var errRepeatNotPending = errors.New("repeat report is no longer pending")

// RecentDeliveredReport returns a worker's newest report in state delivered to the orchestrator at or after since.
func (s *Store) RecentDeliveredReport(ctx context.Context, id domain.SessionID, state domain.ReportState, since time.Time) (domain.ReportRecord, bool, error) {
	row, err := s.qr.GetRecentDeliveredReportBySessionState(ctx, gen.GetRecentDeliveredReportBySessionStateParams{
		SessionID: string(id), State: string(state), Since: nullTime(since.UTC()),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ReportRecord{}, false, nil
	}
	if err != nil {
		return domain.ReportRecord{}, false, errors.Errorf("recent delivered %s report of %s: %w", state, id, err)
	}
	return reportFromGen(row), true, nil
}

// HoldRepeatReport makes report ride along with repeats more counted on it and retires the held repeats it replaces.
func (s *Store) HoldRepeatReport(ctx context.Context, report domain.ReportRecord, repeats int64, replaced []string, reason string, availableAt, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	held := false
	err := s.inTx(ctx, "hold repeat report", func(q *gen.Queries) error {
		n, err := q.SetReportFilterDecision(ctx, gen.SetReportFilterDecisionParams{
			FilterDecision: nullString(string(domain.ReportFilterRideAlong)), FilterReason: nullString(reason), AvailableAt: availableAt.UTC(), ID: report.ID,
		})
		if err != nil || n == 0 {
			return err
		}
		if repeats > 0 {
			if _, err := q.AddReportRepeats(ctx, gen.AddReportRepeatsParams{Repeats: repeats, ID: report.ID}); err != nil {
				return err
			}
		}
		for _, id := range replaced {
			rows, err := q.RetireFilteredReport(ctx, retireParams(id, domain.ReportFilterHold, "superseded by "+report.ID, at))
			if err != nil {
				return err
			}
			if err := recordReportDeliveryEvents(ctx, q, rows, domain.ReportPending, domain.DeliveryCauseRetired, "superseded by "+report.ID, at); err != nil {
				return err
			}
		}
		held = true
		return nil
	})
	if err != nil {
		return false, errors.Errorf("hold repeat report %s: %w", report.ID, err)
	}
	return held, nil
}

// FireReportWatches closes event watches for a report and wakes it now, together.
func (s *Store) FireReportWatches(ctx context.Context, reportID string, followUpIDs []string, reason string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	fired := false
	err := s.inTx(ctx, "fire report watches", func(q *gen.Queries) error {
		n, err := q.SetReportFilterDecision(ctx, gen.SetReportFilterDecisionParams{
			FilterDecision: nullString(string(domain.ReportFilterWake)), FilterReason: nullString(reason), AvailableAt: at.UTC(), ID: reportID,
		})
		if err != nil || n == 0 {
			return err
		}
		for _, id := range followUpIDs {
			if _, err := q.CloseOrchestratorFollowUp(ctx, gen.CloseOrchestratorFollowUpParams{
				Status: string(domain.FollowUpFired), ClosedAt: nullTime(at.UTC()), FiredReportID: reportID, ID: id,
			}); err != nil {
				return err
			}
		}
		fired = true
		return nil
	})
	if err != nil {
		return false, errors.Errorf("fire watches for report %s: %w", reportID, err)
	}
	return fired, nil
}

// ListRideAlongReportsCreatedBefore returns pending ride-along reports created at or before cutoff that are not held for a pause, with only ID and ProjectID set.
func (s *Store) ListRideAlongReportsCreatedBefore(ctx context.Context, cutoff time.Time) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListRideAlongReportsCreatedBefore(ctx, gen.ListRideAlongReportsCreatedBeforeParams{
		Cutoff: cutoff.UTC(), HeldReason: nullString(domain.ReportHeldPaused),
	})
	if err != nil {
		return nil, errors.Errorf("list ride-along reports: %w", err)
	}
	out := make([]domain.ReportRecord, len(rows))
	for i, row := range rows {
		out[i] = domain.ReportRecord{ID: row.ID, ProjectID: domain.ProjectID(row.ProjectID)}
	}
	return out, nil
}

// HoldPendingProjectReports holds a project's pending orchestrator reports for a pause and puts them in one batch.
func (s *Store) HoldPendingProjectReports(ctx context.Context, projectID domain.ProjectID) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.HoldPendingProjectReports(ctx, gen.HoldPendingProjectReportsParams{
		FilterReason: nullString(domain.ReportHeldPaused), CooldownPattern: nullString(domain.ReportStuckCooldownPrefix + "%"),
		AvailableAt: domain.ReportHeldUntil, ProjectID: string(projectID),
	})
	if err != nil {
		return 0, errors.Errorf("hold reports of project %s: %w", projectID, err)
	}
	return int(n), nil
}

// ListHeldReports returns pending reports held for a pause, by project.
func (s *Store) ListHeldReports(ctx context.Context) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListHeldReports(ctx, nullString(domain.ReportHeldPaused))
	if err != nil {
		return nil, errors.Errorf("list held reports: %w", err)
	}
	return s.reportsWithOutputs(ctx, rows)
}

// ListReportIDsByProjectSince returns the ids of a project's reports created after since.
func (s *Store) ListReportIDsByProjectSince(ctx context.Context, projectID domain.ProjectID, since time.Time) ([]string, error) {
	ids, err := s.qr.ListReportIDsByProjectSince(ctx, gen.ListReportIDsByProjectSinceParams{ProjectID: string(projectID), CreatedAt: since.UTC()})
	if err != nil {
		return nil, errors.Errorf("list reports of project %s: %w", projectID, err)
	}
	return ids, nil
}

// ListWaitingDoneReports returns pending done reports the wake filter set to ride along.
func (s *Store) ListWaitingDoneReports(ctx context.Context) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListWaitingDoneReports(ctx)
	if err != nil {
		return nil, errors.Errorf("list waiting done reports: %w", err)
	}
	return s.reportsWithOutputs(ctx, rows)
}

func retireParams(id string, decision domain.ReportFilterDecision, reason string, at time.Time) gen.RetireFilteredReportParams {
	return gen.RetireFilteredReportParams{
		ClaimToken: "filter:" + id, RetiredAt: nullTime(at.UTC()),
		FilterDecision: nullString(string(decision)), FilterReason: nullString(reason), ID: id,
	}
}

func nullString(v string) sql.NullString {
	return sql.NullString{String: v, Valid: v != ""}
}

// AbandonSubagentReports drops what subagents had for a session that was stopped or has ended.
func (s *Store) AbandonSubagentReports(ctx context.Context, target domain.SessionID) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err := s.inTx(ctx, "abandon subagent reports", func(q *gen.Queries) error {
		rows, err := q.AbandonSubagentReports(ctx, string(target))
		if err != nil {
			return err
		}
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportPending, domain.DeliveryCauseAbandoned, "target session ended", time.Now())
	})
	if err != nil {
		return errors.Errorf("abandon subagent reports for %s: %w", target, err)
	}
	return nil
}

// AbandonReportsFrom drops a session's undelivered reports in state.
func (s *Store) AbandonReportsFrom(ctx context.Context, id domain.SessionID, state domain.ReportState) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err := s.inTx(ctx, "abandon reports from session", func(q *gen.Queries) error {
		rows, err := q.AbandonReportsFrom(ctx, gen.AbandonReportsFromParams{SessionID: string(id), State: string(state)})
		if err != nil {
			return err
		}
		return recordReportDeliveryEvents(ctx, q, rows, domain.ReportPending, domain.DeliveryCauseAbandoned, "", time.Now())
	})
	if err != nil {
		return errors.Errorf("abandon reports from %s: %w", id, err)
	}
	return nil
}

// ListStuckReportCandidates returns failed reports and pending or claimed reports past delivery thresholds.
func (s *Store) ListStuckReportCandidates(ctx context.Context, attemptThreshold int64, overdueCutoff, ageCutoff time.Time) ([]domain.ReportRecord, error) {
	rows, err := s.qr.ListStuckReportCandidates(ctx, gen.ListStuckReportCandidatesParams{
		AttemptThreshold: attemptThreshold,
		OverdueCutoff:    overdueCutoff.UTC(),
		AgeCutoff:        ageCutoff.UTC(),
	})
	if err != nil {
		return nil, errors.Errorf("list stuck report candidates: %w", err)
	}
	out := make([]domain.ReportRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, reportFromGen(row))
	}
	return out, nil
}

// GetReportDeliverySummary aggregates report delivery state counts since the given cutoff.
func (s *Store) GetReportDeliverySummary(ctx context.Context, since time.Time, windowDays int) (domain.ReportDeliverySummary, error) {
	rows, err := s.qr.ListReportDeliveryStateCountsSince(ctx, since.UTC())
	if err != nil {
		return domain.ReportDeliverySummary{}, errors.Errorf("report delivery summary: %w", err)
	}
	summary := domain.ReportDeliverySummary{WindowDays: windowDays}
	for _, row := range rows {
		summary.Total += row.ReportCount
		switch domain.ReportDeliveryState(row.DeliveryState) {
		case domain.ReportAcknowledged:
			summary.Acknowledged += row.ReportCount
		case domain.ReportPending:
			summary.Pending += row.ReportCount
		case domain.ReportClaimed:
			summary.Claimed += row.ReportCount
		case domain.ReportFailed:
			summary.Failed += row.ReportCount
		case domain.ReportAbandoned:
			summary.Abandoned += row.ReportCount
		}
	}
	return summary, nil
}

// ListReportDeliveryEvents returns matching report delivery events in chronological order.
func (s *Store) ListReportDeliveryEvents(ctx context.Context, filter domain.ReportDeliveryEventFilter) ([]domain.ReportDeliveryEvent, error) {
	limit := filter.Limit
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.qr.ListReportDeliveryEvents(ctx, gen.ListReportDeliveryEventsParams{
		ReportID:  filter.ReportID,
		SessionID: string(filter.SessionID),
		ProjectID: string(filter.ProjectID),
		RowLimit:  int64(limit),
	})
	if err != nil {
		return nil, errors.Errorf("list report delivery events: %w", err)
	}
	out := make([]domain.ReportDeliveryEvent, len(rows))
	for i := range rows {
		row := rows[len(rows)-1-i]
		out[i] = domain.ReportDeliveryEvent{
			ID:         row.ID,
			ReportID:   row.ReportID,
			SessionID:  domain.SessionID(row.SessionID),
			ProjectID:  domain.ProjectID(row.ProjectID),
			FromState:  domain.ReportDeliveryState(row.FromState),
			ToState:    domain.ReportDeliveryState(row.ToState),
			Cause:      domain.ReportDeliveryCause(row.Cause),
			Reason:     row.Reason,
			OccurredAt: row.OccurredAt,
		}
	}
	return out, nil
}

func recordReportDeliveryEvents(ctx context.Context, q *gen.Queries, rows []gen.Report, from domain.ReportDeliveryState, cause domain.ReportDeliveryCause, reason string, at time.Time) error {
	ts := at.UTC()
	for _, row := range rows {
		if err := q.InsertReportDeliveryEvent(ctx, gen.InsertReportDeliveryEventParams{
			ReportID:   row.ID,
			SessionID:  row.SessionID,
			ProjectID:  row.ProjectID,
			FromState:  string(from),
			ToState:    row.DeliveryState,
			Cause:      string(cause),
			Reason:     reason,
			OccurredAt: ts,
		}); err != nil {
			return err
		}
	}
	return nil
}

// AwaitsSubagents reports whether a session has a subagent still at work, or a result on its way to it.
func (s *Store) AwaitsSubagents(ctx context.Context, id domain.SessionID) (bool, error) {
	awaits, err := s.qr.AwaitsSubagents(ctx, &id)
	if err != nil {
		return false, errors.Errorf("read subagents of %s: %w", id, err)
	}
	return awaits.Bool, nil
}

// SubagentOutcomes lists a subagent's turns, oldest first.
func (s *Store) SubagentOutcomes(ctx context.Context, id domain.SessionID) ([]domain.SubagentOutcome, error) {
	rows, err := s.qr.ListSubagentOutcomes(ctx, &id)
	if err != nil {
		return nil, errors.Errorf("read outcomes of %s: %w", id, err)
	}
	out := make([]domain.SubagentOutcome, len(rows))
	for i, row := range rows {
		out[i] = domain.SubagentOutcome{
			TurnID: row.ID, State: row.State, ErrorMessage: row.ErrorMessage, FinalMessage: row.FinalMessage, FromUser: row.FromUser != 0,
		}
	}
	return out, nil
}

// PendingInteractions lists the approvals and questions a chat waits on.
func (s *Store) PendingInteractions(ctx context.Context, id domain.SessionID) ([]domain.PendingInteraction, error) {
	rows, err := s.qr.ListPendingInteractions(ctx, &id)
	if err != nil {
		return nil, errors.Errorf("list pending interactions of %s: %w", id, err)
	}
	out := make([]domain.PendingInteraction, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.PendingInteraction{ID: row.ID, Kind: row.Kind, Summary: row.Summary})
	}
	return out, nil
}
