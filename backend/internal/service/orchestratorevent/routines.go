package orchestratorevent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type dueRoutine struct {
	routine     domain.OrchestratorRoutine
	run         domain.OrchestratorRoutineRun
	due         domain.RoutineDue
	fingerprint string
	changed     bool
	// worker is the routine worker this run started.
	worker domain.SessionID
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
func (h *HealthLoop) dueRoutines(ctx context.Context, project domain.ProjectRecord, t *tickState) ([]dueRoutine, error) {
	projectID := domain.ProjectID(project.ID)
	var due []dueRoutine
	var errs []error
	fingerprint := ""
	for _, r := range project.Config.Routines {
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
		if since.IsZero() {
			since = t.now.Add(-HealthInterval)
		}
		dueAt, ok := schedule.Latest(since.In(h.loc), t.now.In(h.loc))
		if !ok {
			continue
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
		due = append(due, dueRoutine{
			routine: r, run: run, fingerprint: fingerprint, changed: changed,
			due: domain.RoutineDue{RoutineID: r.ID, Name: r.Name, Instruction: r.Instruction, DueAt: dueAt.UTC()},
		})
	}
	return due, errors.Join(errs...)
}

// fingerprint sums the project state a routine's onlyIfChanged compares: each worker's latest report and the open follow-ups.
func (h *HealthLoop) fingerprint(ctx context.Context, projectID domain.ProjectID, t *tickState) (string, error) {
	var parts []string
	for _, rec := range t.sessions {
		if rec.ProjectID != projectID || rec.Kind != domain.KindWorker {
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
	if result == domain.RoutineRunWoke || result == domain.RoutineRunSkippedUnchanged {
		run.LastRunAt = t.now
		run.LastFingerprint = d.fingerprint
	}
	if err := h.store.PutOrchestratorRoutineRun(ctx, run); err != nil {
		return err
	}
	t.runs[run.RoutineID] = run
	return nil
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
			case !d.changed:
				errs = append(errs, h.recordRoutine(ctx, d, projectID, domain.RoutineRunSkippedUnchanged, t))
			case h.runsAsWorker(d.routine):
				workers = append(workers, d)
			default:
				wake = append(wake, d)
			}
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
