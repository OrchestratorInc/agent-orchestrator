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

// CreateAutomation persists a validated automation definition.
func (s *Store) CreateAutomation(ctx context.Context, rec domain.Automation) (domain.Automation, error) {
	if rec.TemplateID == "" {
		rec.TemplateID = domain.AutomationTemplateCustom
	}
	if rec.UseCase == "" {
		rec.UseCase = domain.AutomationUseCaseUnknown
	}
	if rec.Trigger == "" {
		rec.Trigger = domain.AutomationTriggerSchedule
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.InsertAutomation(ctx, automationToInsert(rec)); err != nil {
		return domain.Automation{}, errors.Errorf("insert automation %s: %w", rec.ID, err)
	}
	return rec, nil
}

// GetAutomation returns one automation definition by id.
func (s *Store) GetAutomation(ctx context.Context, id domain.AutomationID) (domain.Automation, bool, error) {
	row, err := s.qr.GetAutomation(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Automation{}, false, nil
	}
	if err != nil {
		return domain.Automation{}, false, errors.Errorf("get automation %s: %w", id, err)
	}
	return automationFromGen(row), true, nil
}

// GetAutomationByHookKey returns the call automation that owns key.
func (s *Store) GetAutomationByHookKey(ctx context.Context, key string) (domain.Automation, bool, error) {
	row, err := s.qr.GetAutomationByHookKey(ctx, nullableString(key))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Automation{}, false, nil
	}
	if err != nil {
		return domain.Automation{}, false, errors.Errorf("get automation by hook key: %w", err)
	}
	return automationFromGen(row), true, nil
}

// ListAutomations returns a stable filtered page and its filtered total.
func (s *Store) ListAutomations(ctx context.Context, filter domain.AutomationFilter) (domain.AutomationPage, error) {
	projectID := domain.ProjectID("")
	if filter.ProjectID != nil {
		projectID = *filter.ProjectID
	}
	enabledFilter := int64(-1)
	if filter.Enabled != nil {
		if *filter.Enabled {
			enabledFilter = 1
		} else {
			enabledFilter = 0
		}
	}
	params := gen.ListAutomationsParams{
		ProjectID: projectID, EnabledFilter: enabledFilter,
		PageLimit: filter.Limit, PageOffset: filter.Offset,
	}
	rows, err := s.qr.ListAutomations(ctx, params)
	if err != nil {
		return domain.AutomationPage{}, errors.Errorf("list automations: %w", err)
	}
	total, err := s.qr.CountAutomations(ctx, gen.CountAutomationsParams{
		ProjectID: projectID, EnabledFilter: enabledFilter,
	})
	if err != nil {
		return domain.AutomationPage{}, errors.Errorf("count automations: %w", err)
	}
	items := make([]domain.Automation, 0, len(rows))
	for _, row := range rows {
		items = append(items, automationFromGen(row))
	}
	return domain.AutomationPage{Items: items, Total: total}, nil
}

// ListLatestAutomationRuns loads at most one newest run per requested
// definition in a single query.
func (s *Store) ListLatestAutomationRuns(ctx context.Context, ids []domain.AutomationID) (map[domain.AutomationID]domain.AutomationRun, error) {
	out := make(map[domain.AutomationID]domain.AutomationRun)
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.qr.ListLatestAutomationRuns(ctx, ids)
	if err != nil {
		return nil, errors.Errorf("list latest automation runs: %w", err)
	}
	for _, row := range rows {
		run := automationRunFromGen(row)
		out[run.AutomationID] = run
	}
	return out, nil
}

// UpdateAutomation persists a complete validated mutable definition. Turning
// off an automation that runs when called fails its queued calls in the same
// transaction.
func (s *Store) UpdateAutomation(ctx context.Context, rec domain.Automation) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var rows int64
	err := s.inTx(ctx, "update automation", func(q *gen.Queries) error {
		var err error
		rows, err = q.UpdateAutomation(ctx, gen.UpdateAutomationParams{
			DisplayName: rec.DisplayName,
			Prompt:      rec.Prompt,
			UseCase:     rec.UseCase,
			Kind:        rec.Kind,
			Harness:     rec.Harness,
			Model:       rec.Model,
			Mode:        rec.Mode,
			Effort:      rec.Effort,
			RruleText:   rec.RRuleText,
			Timezone:    rec.Timezone,
			Enabled:     rec.Enabled,
			NextRunAt:   rec.NextRunAt,
			LastRunAt:   timePtrToNullTime(rec.LastRunAt),
			UpdatedAt:   rec.UpdatedAt,
			ID:          rec.ID,

			HookSecret:          rec.HookSecret,
			HookSignatureHeader: rec.HookSignatureHeader,
			HookFilters:         strings.Join(rec.HookFilters, "\n"),
			HookDedupeKey:       rec.HookDedupeKey,
			ContinueSession:     rec.ContinueSession,
			OwnerID:             rec.OwnerID,
			OwnerName:           rec.OwnerName,
		})
		if err != nil || rows == 0 || rec.Enabled || rec.Trigger != domain.AutomationTriggerCall {
			return err
		}
		_, err = q.FailPendingAutomationRuns(ctx, gen.FailPendingAutomationRunsParams{
			FinishedAt: timePtrToNullTime(&rec.UpdatedAt), ErrorMessage: nullableString("The automation was paused before this call ran"),
			UpdatedAt: rec.UpdatedAt, AutomationID: rec.ID,
		})
		return err
	})
	if err != nil {
		return false, errors.Errorf("update automation %s: %w", rec.ID, err)
	}
	return rows > 0, nil
}

// DeleteAutomation removes a definition. Database foreign keys cascade its
// run history and clear origin links on surviving sessions.
func (s *Store) DeleteAutomation(ctx context.Context, id domain.AutomationID) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.DeleteAutomation(ctx, id)
	if err != nil {
		return false, errors.Errorf("delete automation %s: %w", id, err)
	}
	return rows > 0, nil
}

// ListDueAutomations returns enabled definitions whose durable cursor is due.
// Definitions owned by an archived (removed) project are never due.
func (s *Store) ListDueAutomations(ctx context.Context, now time.Time, limit int64) ([]domain.Automation, error) {
	rows, err := s.qr.ListDueAutomations(ctx, gen.ListDueAutomationsParams{NextRunAt: now, Limit: limit})
	if err != nil {
		return nil, errors.Errorf("list due automations: %w", err)
	}
	items := make([]domain.Automation, 0, len(rows))
	for _, row := range rows {
		items = append(items, automationFromGen(row))
	}
	return items, nil
}

// MaterializeAutomationRuns atomically inserts a bounded occurrence batch and
// advances the definition cursor. expectedNext is a compare-and-swap fence
// against stale or concurrent scheduler passes.
func (s *Store) MaterializeAutomationRuns(
	ctx context.Context,
	id domain.AutomationID,
	expectedNext time.Time,
	runs []domain.AutomationRun,
	lastRunAt time.Time,
	nextRunAt time.Time,
	updatedAt time.Time,
) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	applied := false
	err := s.inTx(ctx, "materialize automation runs", func(q *gen.Queries) error {
		rows, err := q.AdvanceAutomationSchedule(ctx, gen.AdvanceAutomationScheduleParams{
			LastRunAt: timePtrToNullTime(&lastRunAt), NextRunAt: nextRunAt,
			UpdatedAt: updatedAt, ID: id, NextRunAt_2: expectedNext,
		})
		if err != nil {
			return err
		}
		if rows == 0 {
			return nil
		}
		for _, run := range runs {
			if _, err := q.InsertAutomationRun(ctx, automationRunToInsert(run)); err != nil {
				return err
			}
		}
		applied = true
		return nil
	})
	if err != nil {
		return false, errors.Errorf("materialize automation %s: %w", id, err)
	}
	return applied, nil
}

// ClaimNextAutomationRun supersedes stale pending occurrences, then leases
// the globally oldest eligible run among each definition's newest due work.
// The transaction and active-sibling predicate are the durable non-overlap
// boundary for one automation definition.
func (s *Store) ClaimNextAutomationRun(ctx context.Context, now, leaseExpiresAt time.Time) (domain.AutomationRun, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var claimed domain.AutomationRun
	found := false
	err := s.inTx(ctx, "claim automation run", func(q *gen.Queries) error {
		if err := q.SupersedePendingAutomationRuns(ctx, timePtrToNullTime(&now)); err != nil {
			return err
		}
		candidate, err := q.GetNextClaimableAutomationRun(ctx)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		rows, err := q.ClaimAutomationRun(ctx, gen.ClaimAutomationRunParams{
			ClaimedAt: timePtrToNullTime(&now), LeaseExpiresAt: timePtrToNullTime(&leaseExpiresAt),
			UpdatedAt: now, ID: candidate.ID,
		})
		if err != nil || rows == 0 {
			return err
		}
		row, err := q.GetAutomationRun(ctx, candidate.ID)
		if err != nil {
			return err
		}
		claimed, found = automationRunFromGen(row), true
		return nil
	})
	if err != nil {
		return domain.AutomationRun{}, false, errors.Errorf("claim automation run: %w", err)
	}
	return claimed, found, nil
}

func automationToInsert(rec domain.Automation) gen.InsertAutomationParams {
	return gen.InsertAutomationParams{
		TemplateID:  rec.TemplateID,
		ID:          rec.ID,
		ProjectID:   optionalProjectID(rec.ProjectID),
		DisplayName: rec.DisplayName,
		Prompt:      rec.Prompt,
		UseCase:     rec.UseCase,
		Kind:        rec.Kind,
		Harness:     rec.Harness,
		Model:       rec.Model,
		Mode:        rec.Mode,
		Effort:      rec.Effort,
		RruleText:   rec.RRuleText,
		Timezone:    rec.Timezone,
		Enabled:     rec.Enabled,
		NextRunAt:   rec.NextRunAt,
		LastRunAt:   timePtrToNullTime(rec.LastRunAt),
		CreatedAt:   rec.CreatedAt,
		UpdatedAt:   rec.UpdatedAt,

		TriggerKind:         rec.Trigger,
		HookKey:             nullableString(rec.HookKey),
		HookSecret:          rec.HookSecret,
		HookSignatureHeader: rec.HookSignatureHeader,
		HookFilters:         strings.Join(rec.HookFilters, "\n"),
		HookDedupeKey:       rec.HookDedupeKey,
		ContinueSession:     rec.ContinueSession,
		OwnerID:             rec.OwnerID,
		OwnerName:           rec.OwnerName,
	}
}

func automationFromGen(row gen.Automation) domain.Automation {
	return domain.Automation{
		ID:          row.ID,
		ProjectID:   projectIDValue(row.ProjectID),
		DisplayName: row.DisplayName,
		Prompt:      row.Prompt,
		TemplateID:  row.TemplateID,
		UseCase:     row.UseCase,
		Kind:        row.Kind,
		Harness:     row.Harness,
		Model:       row.Model,
		Mode:        row.Mode,
		Effort:      row.Effort,
		RRuleText:   row.RruleText,
		Timezone:    row.Timezone,
		Enabled:     row.Enabled,
		NextRunAt:   row.NextRunAt,
		LastRunAt:   nullTimeToTimePtr(row.LastRunAt),
		CreatedAt:   row.CreatedAt,
		UpdatedAt:   row.UpdatedAt,

		Trigger:             row.TriggerKind,
		HookKey:             row.HookKey.String,
		HookSecret:          row.HookSecret,
		HookSignatureHeader: row.HookSignatureHeader,
		HookFilters:         splitLines(row.HookFilters),
		HookDedupeKey:       row.HookDedupeKey,
		ContinueSession:     row.ContinueSession,
		OwnerID:             row.OwnerID,
		OwnerName:           row.OwnerName,
	}
}

func splitLines(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(s, "\n")
}

// InsertCalledAutomationRun queues one hook-called run unless a run with the
// same dedupe key was created since dedupeSince, maxPending runs already
// wait, or the automation is off.
func (s *Store) InsertCalledAutomationRun(ctx context.Context, run domain.AutomationRun, dedupeSince time.Time, maxPending int64) (domain.AutomationCallStatus, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	status := domain.AutomationCallAccepted
	err := s.inTx(ctx, "insert called automation run", func(q *gen.Queries) error {
		a, err := q.GetAutomation(ctx, run.AutomationID)
		if err != nil {
			return err
		}
		if !a.Enabled {
			status = domain.AutomationCallDisabled
			return nil
		}
		if run.DedupeKey != "" {
			dup, err := q.AutomationRunDedupeExists(ctx, gen.AutomationRunDedupeExistsParams{
				AutomationID: run.AutomationID, DedupeKey: nullableString(run.DedupeKey), CreatedAt: dedupeSince,
			})
			if err != nil {
				return err
			}
			if dup {
				status = domain.AutomationCallDuplicate
				return nil
			}
		}
		pending, err := q.CountPendingAutomationRuns(ctx, run.AutomationID)
		if err != nil {
			return err
		}
		if pending >= maxPending {
			status = domain.AutomationCallQueueFull
			return nil
		}
		for range 8 {
			rows, err := q.InsertAutomationRun(ctx, automationRunToInsert(run))
			if err != nil || rows > 0 {
				return err
			}
			run.ScheduledFor = run.ScheduledFor.Add(time.Microsecond)
		}
		return errors.Errorf("no free occurrence slot near %s", run.ScheduledFor)
	})
	if err != nil {
		return "", errors.Errorf("insert called automation run %s: %w", run.AutomationID, err)
	}
	return status, nil
}

// InsertManualAutomationRun queues one Run now run unless the automation
// already has a run waiting, starting or running. It then returns that run
// with inserted=false. The check and the insert share one transaction, so two
// Run now requests cannot both queue.
func (s *Store) InsertManualAutomationRun(ctx context.Context, run domain.AutomationRun) (domain.AutomationRun, bool, error) {
	run.Manual = true
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var open domain.AutomationRun
	inserted := false
	err := s.inTx(ctx, "insert manual automation run", func(q *gen.Queries) error {
		row, err := q.GetOpenAutomationRun(ctx, run.AutomationID)
		if err == nil {
			open = automationRunFromGen(row)
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		// A scheduled occurrence may already hold this instant; take the next free one.
		for range 8 {
			rows, err := q.InsertAutomationRun(ctx, automationRunToInsert(run))
			if err != nil {
				return err
			}
			if rows > 0 {
				open, inserted = run, true
				return nil
			}
			run.ScheduledFor = run.ScheduledFor.Add(time.Microsecond)
		}
		return errors.Errorf("no free occurrence slot near %s", run.ScheduledFor)
	})
	if err != nil {
		return domain.AutomationRun{}, false, errors.Errorf("insert manual automation run %s: %w", run.AutomationID, err)
	}
	return open, inserted, nil
}

// MarkAutomationRunManual turns a waiting scheduled run into a Run now.
func (s *Store) MarkAutomationRunManual(ctx context.Context, id domain.AutomationRunID, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.MarkAutomationRunManual(ctx, gen.MarkAutomationRunManualParams{UpdatedAt: now, ID: id})
	if err != nil {
		return false, errors.Errorf("mark automation run %s manual: %w", id, err)
	}
	return rows > 0, nil
}

// CreateAutomationRun inserts one logical occurrence. When the occurrence was
// already materialized it returns the existing row with created=false.
func (s *Store) CreateAutomationRun(ctx context.Context, rec domain.AutomationRun) (domain.AutomationRun, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	rows, err := s.qw.InsertAutomationRun(ctx, automationRunToInsert(rec))
	if err != nil {
		return domain.AutomationRun{}, false, errors.Errorf("insert automation run %s: %w", rec.ID, err)
	}
	if rows > 0 {
		return rec, true, nil
	}
	row, err := s.qw.GetAutomationRunByOccurrence(ctx, gen.GetAutomationRunByOccurrenceParams{
		AutomationID: rec.AutomationID,
		ScheduledFor: rec.ScheduledFor,
	})
	if err != nil {
		return domain.AutomationRun{}, false, errors.Errorf("read existing automation run occurrence: %w", err)
	}
	return automationRunFromGen(row), false, nil
}

// GetAutomationRun returns one durable occurrence by id.
func (s *Store) GetAutomationRun(ctx context.Context, id domain.AutomationRunID) (domain.AutomationRun, bool, error) {
	row, err := s.qr.GetAutomationRun(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.AutomationRun{}, false, nil
	}
	if err != nil {
		return domain.AutomationRun{}, false, errors.Errorf("get automation run %s: %w", id, err)
	}
	return automationRunFromGen(row), true, nil
}

// ListActiveAutomationRuns returns spawning and running rows in occurrence order.
func (s *Store) ListActiveAutomationRuns(ctx context.Context) ([]domain.AutomationRun, error) {
	rows, err := s.qr.ListActiveAutomationRuns(ctx)
	if err != nil {
		return nil, errors.Errorf("list active automation runs: %w", err)
	}
	return automationRunsFromGen(rows), nil
}

func automationRunsFromGen(rows []gen.AutomationRun) []domain.AutomationRun {
	items := make([]domain.AutomationRun, 0, len(rows))
	for _, row := range rows {
		items = append(items, automationRunFromGen(row))
	}
	return items
}

// MarkAutomationRunRunning links the unique spawned session.
func (s *Store) MarkAutomationRunRunning(ctx context.Context, id domain.AutomationRunID, sessionID domain.SessionID, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.MarkAutomationRunRunning(ctx, gen.MarkAutomationRunRunningParams{
		SessionID: &sessionID, StartedAt: timePtrToNullTime(&now), UpdatedAt: now, ID: id,
	})
	if err != nil {
		return false, errors.Errorf("mark automation run %s running: %w", id, err)
	}
	return rows > 0, nil
}

// RecordAutomationRunOutcome stores, on a running run, the failure it takes
// when its session ends. An empty failure means the run completes.
func (s *Store) RecordAutomationRunOutcome(ctx context.Context, id domain.AutomationRunID, failure string, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.RecordAutomationRunOutcome(ctx, gen.RecordAutomationRunOutcomeParams{ErrorMessage: nullableString(failure), UpdatedAt: now, ID: id})
	if err != nil {
		return false, errors.Errorf("record automation run %s outcome: %w", id, err)
	}
	return rows > 0, nil
}

// CompleteAutomationRun projects durable session termination into run history.
func (s *Store) CompleteAutomationRun(ctx context.Context, id domain.AutomationRunID, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.CompleteAutomationRun(ctx, gen.CompleteAutomationRunParams{FinishedAt: timePtrToNullTime(&now), UpdatedAt: now, ID: id})
	if err != nil {
		return false, errors.Errorf("complete automation run %s: %w", id, err)
	}
	return rows > 0, nil
}

// FailAutomationRunIfTurnFailed atomically fails a running run when its latest
// Chat retry attempt is still failed and no completion fence holds it.
func (s *Store) FailAutomationRunIfTurnFailed(ctx context.Context, runID domain.AutomationRunID, sessionID domain.SessionID, turnOnly bool, now time.Time, format func(string) string) (string, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var (
		message string
		failed  bool
	)
	err := s.inTx(ctx, "fail automation run if turn failed", func(q *gen.Queries) error {
		turn, err := q.GetAutomationSessionFailedTurn(ctx, gen.GetAutomationSessionFailedTurnParams{
			RunID: string(runID), TurnOnly: turnOnly, SessionID: sessionID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return errors.Errorf("read automation session failed turn %s: %w", sessionID, err)
		}
		turnRow, err := q.SelectConversationTurnByID(ctx, turn.ID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return errors.Errorf("read conversation turn %s: %w", turn.ID, err)
		}
		var lineageSettledID, lineageHoldID string
		latest, err := q.SelectLatestSettledConversationTurn(ctx, turnRow.ConversationID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("read latest settled turn %s: %w", turnRow.ConversationID, err)
		}
		if err == nil && latest.State == domain.TurnStateFailed {
			lineageSettledID = latest.ID
		}
		hold, err := q.SelectConversationQueueHoldTurn(ctx, turnRow.ConversationID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return errors.Errorf("read queue hold turn %s: %w", turnRow.ConversationID, err)
		}
		if err == nil {
			lineageHoldID = hold.ID
		}
		message = turn.ErrorMessage
		if format != nil {
			message = format(message)
		}
		rows, err := q.FailAutomationRunIfSessionTurnFailed(ctx, gen.FailAutomationRunIfSessionTurnFailedParams{
			Now:                  timePtrToNullTime(&now),
			ErrorMessage:         nullableString(message),
			RunID:                runID,
			SessionID:            &sessionID,
			TurnID:               turn.ID,
			TurnOnly:             turnOnly,
			LineageSettledTurnID: lineageSettledID,
			LineageHoldTurnID:    lineageHoldID,
		})
		if err != nil {
			return errors.Errorf("fail automation run %s on failed turn: %w", runID, err)
		}
		failed = rows > 0
		return nil
	})
	if err != nil {
		return "", false, err
	}
	if !failed {
		return "", false, nil
	}
	return message, true, nil
}

// FailAutomationRun terminally records a bounded permanent dispatch error.
func (s *Store) FailAutomationRun(ctx context.Context, id domain.AutomationRunID, message string, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.FailAutomationRun(ctx, gen.FailAutomationRunParams{
		FinishedAt: timePtrToNullTime(&now), ErrorMessage: nullableString(message), UpdatedAt: now, ID: id,
	})
	if err != nil {
		return false, errors.Errorf("fail automation run %s: %w", id, err)
	}
	return rows > 0, nil
}

// ReleaseAutomationRun returns a transiently failed claim to pending.
func (s *Store) ReleaseAutomationRun(ctx context.Context, id domain.AutomationRunID, message string, now time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.ReleaseAutomationRun(ctx, gen.ReleaseAutomationRunParams{ErrorMessage: nullableString(message), UpdatedAt: now, ID: id})
	if err != nil {
		return false, errors.Errorf("release automation run %s: %w", id, err)
	}
	return rows > 0, nil
}

func automationRunToInsert(rec domain.AutomationRun) gen.InsertAutomationRunParams {
	return gen.InsertAutomationRunParams{
		ID:             rec.ID,
		AutomationID:   rec.AutomationID,
		ScheduledFor:   rec.ScheduledFor,
		SessionID:      rec.SessionID,
		Status:         rec.Status,
		AttemptCount:   rec.AttemptCount,
		ClaimedAt:      timePtrToNullTime(rec.ClaimedAt),
		LeaseExpiresAt: timePtrToNullTime(rec.LeaseExpiresAt),
		StartedAt:      timePtrToNullTime(rec.StartedAt),
		FinishedAt:     timePtrToNullTime(rec.FinishedAt),
		ErrorMessage:   nullableString(rec.ErrorMessage),
		CreatedAt:      rec.CreatedAt,
		UpdatedAt:      rec.UpdatedAt,
		Prompt:         nullableString(rec.Prompt),
		DedupeKey:      nullableString(rec.DedupeKey),
		Manual:         rec.Manual,
	}
}

func automationRunFromGen(row gen.AutomationRun) domain.AutomationRun {
	return domain.AutomationRun{
		ID:             row.ID,
		AutomationID:   row.AutomationID,
		ScheduledFor:   row.ScheduledFor,
		SessionID:      row.SessionID,
		Status:         row.Status,
		AttemptCount:   row.AttemptCount,
		ClaimedAt:      nullTimeToTimePtr(row.ClaimedAt),
		LeaseExpiresAt: nullTimeToTimePtr(row.LeaseExpiresAt),
		StartedAt:      nullTimeToTimePtr(row.StartedAt),
		FinishedAt:     nullTimeToTimePtr(row.FinishedAt),
		ErrorMessage:   row.ErrorMessage.String,
		CreatedAt:      row.CreatedAt,
		UpdatedAt:      row.UpdatedAt,
		Prompt:         row.Prompt.String,
		DedupeKey:      row.DedupeKey.String,
		Manual:         row.Manual,
	}
}

// ListAutomationRuns returns newest-first history and its filtered total.
func (s *Store) ListAutomationRuns(ctx context.Context, filter domain.AutomationRunFilter) (domain.AutomationRunPage, error) {
	status := domain.AutomationRunStatus("")
	if filter.Status != nil {
		status = *filter.Status
	}
	rows, err := s.qr.ListAutomationRuns(ctx, gen.ListAutomationRunsParams{
		AutomationID: filter.AutomationID,
		StatusFilter: status,
		PageLimit:    filter.Limit,
		PageOffset:   filter.Offset,
	})
	if err != nil {
		return domain.AutomationRunPage{}, errors.Errorf("list automation runs: %w", err)
	}
	total, err := s.qr.CountAutomationRuns(ctx, gen.CountAutomationRunsParams{
		AutomationID: filter.AutomationID,
		StatusFilter: status,
	})
	if err != nil {
		return domain.AutomationRunPage{}, errors.Errorf("count automation runs: %w", err)
	}
	items := make([]domain.AutomationRun, 0, len(rows))
	for _, row := range rows {
		items = append(items, automationRunFromGen(row))
	}
	return domain.AutomationRunPage{Items: items, Total: total}, nil
}

// AutomationSessionReadyToComplete reads durable completion evidence. Idle
// workers with no successful outcome, unsettled turns, or open PRs stay active.
// A Chat run that sent its prompt under its own id is judged by that turn,
// following retry_of_turn_id to the latest attempt.
// turnOnly asks only whether the turn finished.
func (s *Store) AutomationSessionReadyToComplete(ctx context.Context, id domain.SessionID, runID domain.AutomationRunID, turnOnly bool, now time.Time) (bool, error) {
	ready, err := s.qr.AutomationSessionReadyToComplete(ctx, gen.AutomationSessionReadyToCompleteParams{SessionID: id, RunID: string(runID), TurnOnly: turnOnly, Now: timePtrToNullTime(&now)})
	if err != nil {
		return false, errors.Errorf("read automation session completion: %w", err)
	}
	return ready, nil
}

// LatestAutomationRunSessionID returns the session of the newest run that has one.
func (s *Store) LatestAutomationRunSessionID(ctx context.Context, id domain.AutomationID) (domain.SessionID, bool, error) {
	sessionID, err := s.qr.GetLatestAutomationRunSessionID(ctx, id)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && sessionID == nil) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errors.Errorf("latest automation run session %s: %w", id, err)
	}
	return *sessionID, true, nil
}
