package orchestratorevent

import (
	"cmp"
	"context"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// PausedCheck reports, from the store on every call, whether a project's V2 orchestrator is paused.
func PausedCheck(store interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
}, mode func(context.Context) domain.OrchestratorMode) func(context.Context, domain.ProjectID) bool {
	return func(ctx context.Context, id domain.ProjectID) bool {
		if mode == nil || mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
			return false
		}
		project, ok, err := store.GetProject(ctx, string(id))
		return err == nil && ok && project.Config.Paused
	}
}

// unpause sends each unpaused project that has something held its one wake, before any other check runs for it.
func (h *HealthLoop) unpause(ctx context.Context, t *tickState) error {
	held, err := h.store.ListHeldReports(ctx)
	if err != nil {
		return err
	}
	candidates := map[domain.ProjectID]bool{}
	for id := range h.wasPaused {
		candidates[id] = true
	}
	for _, rec := range held {
		candidates[rec.ProjectID] = true
	}
	for _, project := range t.projects {
		for _, r := range project.Config.Routines {
			// A held run counts only while it would still run: not paused since, and a slot still due.
			if t.runs[r.ID].LastResult == domain.RoutineRunHeldPaused && h.stillDue(r, t.runs[r.ID], t.now) {
				candidates[domain.ProjectID(project.ID)] = true
			}
		}
	}
	var errs []error
	for _, project := range t.projects {
		projectID := domain.ProjectID(project.ID)
		if !candidates[projectID] || t.paused[projectID] || !t.orchestrated[projectID] {
			continue
		}
		t.skip[projectID] = true
		if err := h.unpauseProject(ctx, project, t); err != nil {
			errs = append(errs, errors.Errorf("project %s unpause: %w", projectID, err))
		}
	}
	for id := range h.wasPaused {
		if !slices.ContainsFunc(t.projects, func(p domain.ProjectRecord) bool { return domain.ProjectID(p.ID) == id }) {
			delete(h.wasPaused, id)
		}
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) unpauseProject(ctx context.Context, project domain.ProjectRecord, t *tickState) error {
	projectID := domain.ProjectID(project.ID)
	if _, err := h.store.HoldPendingProjectReports(ctx, projectID); err != nil {
		return err
	}
	all, err := h.store.ListHeldReports(ctx)
	if err != nil {
		return err
	}
	var held []domain.ReportRecord
	for _, rec := range all {
		if rec.ProjectID == projectID {
			held = append(held, rec)
		}
	}
	// A wake carries one batch: naming only its reports keeps a retried wake's key and leaves the rest for their own wake.
	batch := slices.DeleteFunc(slices.Clone(held), func(rec domain.ReportRecord) bool { return rec.DeliveryBatchID != held[0].DeliveryBatchID })
	var payload domain.UnpausedPayload
	payload.Reports = summarizeHeld(batch, false)
	followUps, err := h.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return err
	}
	payload.Watches = matchedWatches(followUps, batch)
	matched := map[string]bool{}
	for _, w := range matchedWatches(followUps, held) {
		matched[w.FollowUpID] = true
	}
	// Checkpoints alone need no wake, but a batch of them must not keep back a later one that does.
	if payload.Empty() && (len(matched) > 0 || len(summarizeHeld(held, false)) > 0) {
		payload.Reports = summarizeHeld(batch, true)
	}
	due, err := h.dueFollowUps(ctx, t.now)
	if err != nil {
		return err
	}
	for _, f := range due {
		if f.ProjectID == projectID && !matched[f.ID] {
			payload.FollowUps = append(payload.FollowUps, domain.FollowUpDuePayloadOf(f))
		}
	}
	routines, err := h.dueRoutines(ctx, project, t)
	if err != nil {
		return err
	}
	var waking, workers []dueRoutine
	for _, d := range routines {
		if d.due.LateBecause != "" {
			d.due.LateBecause = domain.RoutineLatePaused
		}
		switch {
		case !d.changed:
			if err := h.recordRoutine(ctx, d, projectID, domain.RoutineRunSkippedUnchanged, t); err != nil {
				return err
			}
		case h.runsAsWorker(d.routine):
			workers = append(workers, d)
		default:
			waking = append(waking, d)
			payload.Routines = append(payload.Routines, d.due)
		}
	}
	// A brief's digest goes out before it runs; a failed digest must not hold back the unpause wake either.
	digestErr := h.deliverBriefDigest(ctx, projectID, workers, waking)
	// A routine worker that cannot start retries on the next tick; it must not hold back the unpause wake.
	var workerErr error
	if len(workers) > 0 {
		workerErr = h.startRoutineWorkers(ctx, projectID, workers, t)
	}
	workerErr = errors.Join(digestErr, workerErr)
	if payload.Empty() {
		delete(h.wasPaused, projectID)
		return workerErr
	}
	err = h.handle(ctx, domain.UnpausedEvent(projectID, payload, t.now))
	switch {
	case errors.Is(err, reportsvc.ErrDeliveryUnclear):
		// It can never be repeated, so holding the project for it would hold it for good. Its watches stay open.
		payload.Watches = nil
		if errors.Is(err, reportsvc.ErrFailureNotSaved) {
			workerErr = errors.Join(workerErr, err)
		}
	case err != nil:
		return errors.Join(err, workerErr)
	}
	delete(h.wasPaused, projectID)
	errs := []error{workerErr}
	if len(payload.Watches) > 0 {
		// A report filed meanwhile can take this wake, so a watch whose report is still held waits for the wake that carries it.
		still, err := h.store.ListHeldReports(ctx)
		errs = append(errs, err)
		payload.Watches = slices.DeleteFunc(payload.Watches, func(w domain.FiredWatch) bool {
			return err != nil || slices.ContainsFunc(still, func(rec domain.ReportRecord) bool { return rec.ID == w.ReportID })
		})
	}
	for _, w := range payload.Watches {
		if _, err := h.store.FireOrchestratorFollowUp(ctx, w.FollowUpID, w.ReportID, t.now); err != nil {
			errs = append(errs, err)
		}
	}
	for _, d := range waking {
		errs = append(errs, h.recordRoutine(ctx, d, projectID, domain.RoutineRunWoke, t))
	}
	return errors.Join(errs...)
}

// pausedConfirmation is a report held for a pause that fires watch: the unpause wake reports it, so it never times out.
func pausedConfirmation(watch domain.OrchestratorFollowUp, reports []domain.ReportRecord) (domain.ReportRecord, bool) {
	for _, rec := range reports {
		if rec.FilterReason == domain.ReportHeldPaused && !rec.CreatedAt.Before(watch.CreatedAt) &&
			(rec.DeliveryState == domain.ReportPending || rec.DeliveryState == domain.ReportClaimed || rec.DeliveryState == domain.ReportAcknowledged) && watch.Matches(rec) {
			return rec, true
		}
	}
	return domain.ReportRecord{}, false
}

// fireDeliveredPausedWatches fires open watches whose held confirmation was already delivered, so a failed fire after an unpause wake is retried.
func (h *HealthLoop) fireDeliveredPausedWatches(ctx context.Context, t *tickState) error {
	var errs []error
	for _, project := range t.projects {
		projectID := domain.ProjectID(project.ID)
		if t.skip[projectID] {
			continue
		}
		followUps, err := h.store.ListOrchestratorFollowUps(ctx, projectID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, f := range followUps {
			if f.Kind != domain.FollowUpEventWatch || f.Status != domain.FollowUpOpen || f.ForPR() {
				continue
			}
			reports, err := h.store.ListReportsBySession(ctx, f.TargetSessionID)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if rec, ok := pausedConfirmation(f, reports); ok && rec.DeliveryState == domain.ReportAcknowledged {
				if _, err := h.store.FireOrchestratorFollowUp(ctx, f.ID, rec.ID, t.now); err != nil {
					errs = append(errs, errors.Errorf("follow-up %s: %w", f.ID, err))
				}
			}
		}
	}
	return errors.Join(errs...)
}

// summarizeHeld counts held reports per worker and state, repeats included. Checkpoints wake nobody, so they count only when asked for.
func summarizeHeld(held []domain.ReportRecord, checkpoints bool) []domain.HeldReportSummary {
	var out []domain.HeldReportSummary
	index := map[[2]string]int{}
	for _, rec := range held {
		state := cmp.Or(rec.State, domain.ReportCheckpoint)
		if state == domain.ReportCheckpoint && !checkpoints {
			continue
		}
		count := max(int(rec.RepeatCount), 1)
		key := [2]string{string(rec.SessionID), string(state)}
		if i, ok := index[key]; ok {
			out[i].Count += count
			continue
		}
		index[key] = len(out)
		out = append(out, domain.HeldReportSummary{SessionID: rec.SessionID, State: state, Count: count})
	}
	return out
}

// matchedWatches pairs each open event watch with the first held report it matches.
func matchedWatches(followUps []domain.OrchestratorFollowUp, held []domain.ReportRecord) []domain.FiredWatch {
	var out []domain.FiredWatch
	for _, f := range followUps {
		if f.Status != domain.FollowUpOpen || f.ForUser() || (f.Kind != domain.FollowUpEventWatch && f.Kind != domain.FollowUpTimer) {
			continue
		}
		for _, rec := range held {
			if rec.SessionID == f.TargetSessionID && (f.Matches(rec) && f.Kind == domain.FollowUpEventWatch || f.TimerMatches(rec)) {
				out = append(out, domain.FiredWatch{
					FollowUpID: f.ID, SessionID: rec.SessionID, ReportID: rec.ID, ReportState: rec.State,
					Instruction: f.Instruction, Conditional: f.Conditional(),
				})
				break
			}
		}
	}
	return out
}
