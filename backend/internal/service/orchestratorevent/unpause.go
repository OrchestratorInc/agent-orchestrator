package orchestratorevent

import (
	"context"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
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
	if h.external != nil {
		events, err := h.external.ListHeldExternalEvents(ctx)
		if err != nil {
			return err
		}
		for _, e := range events {
			candidates[e.ProjectID] = true
		}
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
	var payload domain.UnpausedPayload
	payload.Reports = summarizeHeld(held)
	followUps, err := h.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return err
	}
	payload.Watches = matchedWatches(followUps, held)
	matched := map[string]bool{}
	for _, w := range payload.Watches {
		matched[w.FollowUpID] = true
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
		case d.expired:
			if err := h.recordMissed(ctx, d, projectID, t); err != nil {
				return err
			}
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
	// A routine worker that cannot start retries on the next tick; it must not hold back the unpause wake.
	var workerErr error
	if len(workers) > 0 {
		workerErr = h.startRoutineWorkers(ctx, projectID, workers, t)
	}
	if h.external != nil {
		if _, err := h.external.HoldPendingProjectExternalEvents(ctx, projectID); err != nil {
			return errors.Join(err, workerErr)
		}
		events, err := h.external.ListHeldExternalEvents(ctx)
		if err != nil {
			return errors.Join(err, workerErr)
		}
		payload.External = summarizeHeldExternal(events, projectID)
	}
	if payload.Empty() {
		delete(h.wasPaused, projectID)
		return workerErr
	}
	if len(payload.External) > 0 {
		// Released held events wake now, so the unpause wake carries them; if it fails they still go out on their own.
		if _, err := h.external.ReleaseHeldExternalEvents(ctx, projectID, "held while paused", t.now); err != nil {
			return errors.Join(err, workerErr)
		}
	}
	if err := h.handle(ctx, domain.UnpausedEvent(projectID, payload, t.now)); err != nil {
		return errors.Join(err, workerErr)
	}
	delete(h.wasPaused, projectID)
	errs := []error{workerErr}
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
			if f.Kind != domain.FollowUpEventWatch || f.Status != domain.FollowUpOpen || f.External() {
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

// summarizeHeld counts held reports per worker and state, repeats included; confirmations are named by their watch instead.
func summarizeHeld(held []domain.ReportRecord) []domain.HeldReportSummary {
	var out []domain.HeldReportSummary
	index := map[[2]string]int{}
	for _, rec := range held {
		if rec.State == domain.ReportCheckpoint || rec.State == "" {
			continue
		}
		count := max(int(rec.RepeatCount), 1)
		key := [2]string{string(rec.SessionID), string(rec.State)}
		if i, ok := index[key]; ok {
			out[i].Count += count
			continue
		}
		index[key] = len(out)
		out = append(out, domain.HeldReportSummary{SessionID: rec.SessionID, State: rec.State, Count: count})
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

// summarizeHeldExternal counts a project's held external events per item.
func summarizeHeldExternal(events []domain.ExternalEvent, projectID domain.ProjectID) []domain.HeldExternalSummary {
	var out []domain.HeldExternalSummary
	index := map[string]int{}
	for _, e := range events {
		if e.ProjectID != projectID {
			continue
		}
		if i, ok := index[e.Subject]; ok {
			out[i].Count++
			continue
		}
		index[e.Subject] = len(out)
		out = append(out, domain.HeldExternalSummary{Subject: e.Subject, Count: 1})
	}
	return out
}
