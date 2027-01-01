package orchestratorevent

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Routine worker timing.
const (
	// RoutineWorkerTimeout is how long a routine worker may run without a done report before it is stopped.
	RoutineWorkerTimeout = 6 * time.Hour
	// RoutineWorkerKeep is how long a finished routine worker stays, so the orchestrator can read it.
	RoutineWorkerKeep = time.Hour
)

// RoutineWorkers starts, stops and removes the hidden workers routines run in.
type RoutineWorkers interface {
	Start(ctx context.Context, projectID domain.ProjectID, orchestratorID domain.SessionID, r domain.OrchestratorRoutine, due domain.RoutineDue) (domain.SessionID, error)
	Stop(ctx context.Context, id domain.SessionID) error
	Remove(ctx context.Context, id domain.SessionID) error
}

// SetRoutineWorkers lets routines with runAs worker start workers; without it every routine wakes the orchestrator.
func (h *HealthLoop) SetRoutineWorkers(w RoutineWorkers) {
	h.workers = w
}

func (h *HealthLoop) runsAsWorker(r domain.OrchestratorRoutine) bool {
	return h.workers != nil && r.RunAs.WithDefault() == domain.RoutineRunAsWorker
}

func newestOrchestrator(t *tickState, projectID domain.ProjectID) (domain.SessionID, bool) {
	var newest domain.SessionRecord
	for _, rec := range t.sessions {
		if rec.ProjectID != projectID || rec.Kind != domain.KindOrchestrator || rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
			continue
		}
		if newest.ID == "" || rec.CreatedAt.After(newest.CreatedAt) {
			newest = rec
		}
	}
	return newest.ID, newest.ID != ""
}

// workerRunning reports whether a routine's last worker is still doing the work: not ended, not failed to start, and no result yet.
// A finished one stays only so the orchestrator can read it, and a failed one is stopped.
func (h *HealthLoop) workerRunning(ctx context.Context, t *tickState, id domain.SessionID) (bool, error) {
	if id == "" {
		return false, nil
	}
	for _, rec := range t.sessions {
		if rec.ID != id {
			continue
		}
		if rec.IsTerminated {
			return false, nil
		}
		if rec.ProvisionState == domain.SessionProvisionFailed {
			return false, nil
		}
		latest, found, err := h.store.GetLatestReportBySession(ctx, id)
		if err != nil {
			return false, err
		}
		return !found || (latest.State != domain.ReportDone && latest.State != domain.ReportSilent), nil
	}
	return false, nil
}

// startRoutineWorkers starts one hidden worker per due routine; a run that comes due while the last worker still runs is left to it.
func (h *HealthLoop) startRoutineWorkers(ctx context.Context, projectID domain.ProjectID, due []dueRoutine, t *tickState) error {
	orchestrator, ok := newestOrchestrator(t, projectID)
	if !ok {
		return nil
	}
	var errs []error
	for _, d := range due {
		running, err := h.workerRunning(ctx, t, d.run.WorkerSessionID)
		if err != nil {
			errs = append(errs, errors.Errorf("routine %s worker: %w", d.routine.ID, err))
			continue
		}
		if running {
			d.worker = d.run.WorkerSessionID
			errs = append(errs, h.recordRoutine(ctx, d, projectID, domain.RoutineRunWoke, t))
			continue
		}
		id, err := h.workers.Start(ctx, projectID, orchestrator, d.routine, d.due)
		if err != nil {
			errs = append(errs, errors.Errorf("routine %s worker: %w", d.routine.ID, err), h.recordRoutine(ctx, d, projectID, domain.RoutineRunFailed, t))
			continue
		}
		d.worker = id
		errs = append(errs, h.recordRoutine(ctx, d, projectID, domain.RoutineRunWoke, t))
	}
	return errors.Join(errs...)
}

// checkRoutineWorkers wakes the orchestrator for a routine worker waiting on an answer or running too long,
// stops one an hour after its result was delivered, and removes stopped ones once nothing of theirs is undelivered.
func (h *HealthLoop) checkRoutineWorkers(ctx context.Context, t *tickState) error {
	if h.workers == nil {
		return nil
	}
	var errs []error
	for _, rec := range t.sessions {
		if rec.Kind != domain.KindWorker || rec.RequestedOutput != domain.RequestedOutputRoutine || t.paused[rec.ProjectID] {
			continue
		}
		if err := h.checkRoutineWorker(ctx, rec, t); err != nil {
			errs = append(errs, errors.Errorf("routine worker %s: %w", rec.ID, err))
		}
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) checkRoutineWorker(ctx context.Context, rec domain.SessionRecord, t *tickState) error {
	latest, found, err := h.store.GetLatestReportBySession(ctx, rec.ID)
	if err != nil {
		return err
	}
	resultDelivered := found && latest.State == domain.ReportDone && latest.DeliveryState == domain.ReportAcknowledged
	if rec.IsTerminated {
		pending, err := h.store.ListPendingReportsBySession(ctx, rec.ID)
		if err != nil || len(pending) > 0 {
			return err
		}
		if resultDelivered || t.now.Sub(rec.UpdatedAt) >= RoutineWorkerKeep {
			return h.workers.Remove(ctx, rec.ID)
		}
		return nil
	}
	switch {
	case resultDelivered:
		if t.now.Sub(latest.AcknowledgedAt) >= RoutineWorkerKeep {
			return h.workers.Stop(ctx, rec.ID)
		}
	case found && latest.State == domain.ReportDone:
	case rec.ProvisionState == domain.SessionProvisionFailed:
		if !h.told[rec.ID].Equal(rec.CreatedAt) {
			event := domain.RoutineWorkerEvent(rec.ProjectID, domain.RoutineWorkerPayload{
				SessionID: rec.ID, Name: rec.DisplayName, Reason: domain.RoutineWorkerStartFailed, Since: rec.CreatedAt, Error: rec.ProvisionError,
			}, t.now)
			if err := h.handle(ctx, event); err != nil {
				return err
			}
			h.told[rec.ID] = rec.CreatedAt
		}
		if err := h.workers.Stop(ctx, rec.ID); err != nil {
			return err
		}
		delete(h.told, rec.ID)
		return nil
	case t.now.Sub(rec.CreatedAt) >= RoutineWorkerTimeout:
		event := domain.RoutineWorkerEvent(rec.ProjectID, domain.RoutineWorkerPayload{
			SessionID: rec.ID, Name: rec.DisplayName, Reason: domain.RoutineWorkerTimedOut, Since: rec.CreatedAt,
		}, t.now)
		if err := h.handle(ctx, event); err != nil {
			return err
		}
		return h.workers.Stop(ctx, rec.ID)
	case rec.Activity.State == domain.ActivityWaitingInput && !h.told[rec.ID].Equal(rec.Activity.LastActivityAt):
		event := domain.RoutineWorkerEvent(rec.ProjectID, domain.RoutineWorkerPayload{
			SessionID: rec.ID, Name: rec.DisplayName, Reason: domain.RoutineWorkerWaiting, Since: rec.Activity.LastActivityAt,
		}, t.now)
		if err := h.handle(ctx, event); err != nil {
			return err
		}
		h.told[rec.ID] = rec.Activity.LastActivityAt
	}
	return nil
}
