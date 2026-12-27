package orchestratorevent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/cron"
)

type dueRoutine struct {
	routine     domain.OrchestratorRoutine
	run         domain.OrchestratorRoutineRun
	due         domain.RoutineDue
	fingerprint string
	changed     bool
	// worker is the routine worker this run started.
	worker domain.SessionID
	// missed counts the earlier scheduled times this one catch-up run stands for.
	missed int64
}

func (h *HealthLoop) routineRuns(ctx context.Context) (map[string]domain.OrchestratorRoutineRun, error) {
	runs, err := h.store.ListOrchestratorRoutineRuns(ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[string]domain.OrchestratorRoutineRun, len(runs))
	for _, run := range runs {
		out[run.RoutineID] = run
	}
	return out, nil
}

// dueRoutines returns a project's routines with a scheduled time since their last run, at most once each however many were missed.
// A missed run is never dropped for being too late: it runs once when Orchestrator is back, marked late.
func (h *HealthLoop) dueRoutines(ctx context.Context, project domain.ProjectRecord, t *tickState) ([]dueRoutine, error) {
	projectID := domain.ProjectID(project.ID)
	var due []dueRoutine
	var errs []error
	fingerprint := ""
	for _, r := range project.Config.Routines {
		if r.Paused {
			continue
		}
		schedule, err := r.Cron()
		if err != nil {
			errs = append(errs, errors.Errorf("routine %s: %w", r.ID, err))
			continue
		}
		run := t.runs[r.ID]
		since := run.LastRunAt
		if since.IsZero() {
			since = r.CreatedAt
		}
		if r.ResumedAt.After(since) {
			since = r.ResumedAt
		}
		if since.IsZero() {
			since = t.now.Add(-HealthInterval)
		}
		loc := r.Location(h.loc)
		dueAt, slots := schedule.Slots(since.In(loc), t.now.In(loc))
		if slots == 0 {
			continue
		}
		d := dueRoutine{
			routine: r, run: run, missed: int64(slots - 1),
			due: domain.RoutineDue{RoutineID: r.ID, Name: r.Name, Instruction: r.Instruction, DueAt: dueAt.UTC(), ScheduledFor: scheduledText(dueAt, t.now, loc)},
		}
		if t.now.Sub(dueAt) > domain.RoutineLateAfter {
			d.due.LateBecause = domain.RoutineLateNotRunning
		}
		if fingerprint == "" {
			if fingerprint, err = h.fingerprint(ctx, projectID, t); err != nil {
				return nil, err
			}
		}
		changed := !r.ChangesOnly() || run.LastFingerprint == "" || run.LastFingerprint != fingerprint
		if !changed && !run.LastRunAt.IsZero() {
			ids, err := h.store.ListReportIDsByProjectSince(ctx, projectID, run.LastRunAt)
			if err != nil {
				return nil, err
			}
			changed = len(ids) > 0
		}
		d.fingerprint, d.changed = fingerprint, changed
		due = append(due, d)
	}
	return due, errors.Join(errs...)
}

// stillDue reports whether a routine would run now: not paused, with a scheduled time since its last run or resume.
func (h *HealthLoop) stillDue(r domain.OrchestratorRoutine, run domain.OrchestratorRoutineRun, now time.Time) bool {
	if r.Paused {
		return false
	}
	schedule, err := r.Cron()
	if err != nil {
		return false
	}
	since := run.LastRunAt
	if since.IsZero() {
		since = r.CreatedAt
	}
	if r.ResumedAt.After(since) {
		since = r.ResumedAt
	}
	if since.IsZero() {
		since = now.Add(-HealthInterval)
	}
	loc := r.Location(h.loc)
	_, slots := schedule.Slots(since.In(loc), now.In(loc))
	return slots > 0
}

// scheduledText writes a run's time as the user reads it, with the day when it is not today.
func scheduledText(at, now time.Time, loc *time.Location) string {
	local, today := at.In(loc), now.In(loc)
	if local.YearDay() == today.YearDay() && local.Year() == today.Year() {
		return cron.ClockText(local)
	}
	return local.Format("Mon 2 Jan") + ", " + cron.ClockText(local)
}

// fingerprint sums the project state a routine's onlyIfChanged compares: each worker's latest report and the open follow-ups.
func (h *HealthLoop) fingerprint(ctx context.Context, projectID domain.ProjectID, t *tickState) (string, error) {
	var parts []string
	for _, rec := range t.sessions {
		// A routine's own hidden workers are left out, or each run would count as a change for the next.
		if rec.ProjectID != projectID || rec.Kind != domain.KindWorker || rec.RequestedOutput == domain.RequestedOutputRoutine {
			continue
		}
		latest, ok, err := h.store.GetLatestReportBySession(ctx, rec.ID)
		if err != nil {
			return "", err
		}
		if ok {
			parts = append(parts, "report\x00"+string(rec.ID)+"\x00"+latest.ID+"\x00"+string(latest.State))
		}
	}
	followUps, err := h.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return "", err
	}
	for _, f := range followUps {
		if f.Status == domain.FollowUpOpen {
			parts = append(parts, "follow-up\x00"+f.ID)
		}
	}
	sort.Strings(parts)
	sum := sha256.Sum256([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:]), nil
}

func (h *HealthLoop) recordRoutine(ctx context.Context, d dueRoutine, projectID domain.ProjectID, result domain.RoutineRunResult, t *tickState) error {
	run := domain.OrchestratorRoutineRun{
		RoutineID: d.routine.ID, ProjectID: projectID, LastRunAt: d.run.LastRunAt, LastFingerprint: d.run.LastFingerprint,
		LastResult: result, WorkerSessionID: d.run.WorkerSessionID, UpdatedAt: t.now,
	}
	if d.worker != "" {
		run.WorkerSessionID = d.worker
	}
	switch result {
	case domain.RoutineRunWoke, domain.RoutineRunSkippedUnchanged:
		run.LastRunAt, run.LastFingerprint = t.now, d.fingerprint
		run.MissedCount = d.run.MissedCount + d.missed
	default:
		run.MissedCount = d.run.MissedCount
	}
	if err := h.store.PutOrchestratorRoutineRun(ctx, run); err != nil {
		return err
	}
	t.runs[run.RoutineID] = run
	return nil
}

// deliverBriefDigest sends the project's waiting digest before any routine about to run that is a brief (deliversDigest).
func (h *HealthLoop) deliverBriefDigest(ctx context.Context, projectID domain.ProjectID, workers, wake []dueRoutine) error {
	if h.digest == nil || !slices.ContainsFunc(append(slices.Clone(workers), wake...), func(d dueRoutine) bool { return d.routine.DeliversDigest }) {
		return nil
	}
	return h.digest(ctx, projectID, "brief routine")
}

func (h *HealthLoop) runRoutines(ctx context.Context, t *tickState) error {
	var errs []error
	for _, project := range t.projects {
		projectID := domain.ProjectID(project.ID)
		if len(project.Config.Routines) == 0 || !t.orchestrated[projectID] || (t.skip[projectID] && !t.paused[projectID]) {
			continue
		}
		due, err := h.dueRoutines(ctx, project, t)
		if err != nil {
			errs = append(errs, err)
		}
		var wake, workers []dueRoutine
		for _, d := range due {
			switch {
			case t.paused[projectID]:
				if d.run.LastResult != domain.RoutineRunHeldPaused {
					errs = append(errs, h.recordRoutine(ctx, d, projectID, domain.RoutineRunHeldPaused, t))
				}
			case !t.inTurn[projectID] && t.now.Before(d.due.DueAt.Add(domain.WakeGatherWindow)):
			case !d.changed:
				errs = append(errs, h.recordRoutine(ctx, d, projectID, domain.RoutineRunSkippedUnchanged, t))
			case h.runsAsWorker(d.routine):
				workers = append(workers, d)
			default:
				wake = append(wake, d)
			}
		}
		if err := h.deliverBriefDigest(ctx, projectID, workers, wake); err != nil {
			// A brief runs only after its digest, so it waits for a later tick to deliver it.
			errs = append(errs, err)
			brief := func(d dueRoutine) bool { return d.routine.DeliversDigest }
			workers, wake = slices.DeleteFunc(workers, brief), slices.DeleteFunc(wake, brief)
		}
		if len(workers) > 0 {
			errs = append(errs, h.startRoutineWorkers(ctx, projectID, workers, t))
		}
		if len(wake) == 0 {
			continue
		}
		routines := make([]domain.RoutineDue, len(wake))
		for i, d := range wake {
			routines[i] = d.due
		}
		result := domain.RoutineRunWoke
		if err := h.handle(ctx, domain.ScheduledTickEvent(projectID, routines, t.now)); err != nil {
			errs = append(errs, errors.Errorf("project %s routines: %w", projectID, err))
			result = domain.RoutineRunFailed
		}
		for _, d := range wake {
			errs = append(errs, h.recordRoutine(ctx, d, projectID, result, t))
		}
	}
	return errors.Join(errs...)
}
