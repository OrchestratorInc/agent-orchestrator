package orchestratorevent

import (
	"context"
	"log/slog"
	"maps"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Health loop timing.
const (
	HealthInterval = time.Minute
	// SilentStopAfter is how long a turn must be over, and the user quiet, before a stop counts as silent.
	SilentStopAfter = 10 * time.Minute
)

// HealthStore is what the health loop reads, with no model or network call.
type HealthStore interface {
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error)
	CreateReport(ctx context.Context, rec domain.ReportRecord) (domain.ReportRecord, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	ListPendingReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error)
	ListDueOrchestratorTimers(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	ListTimedOutOrchestratorWatches(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	NextFollowUpDueAt(ctx context.Context) (time.Time, bool, error)
	CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
	FireOrchestratorFollowUp(ctx context.Context, id, reportID string, at time.Time) (bool, error)
	ListRideAlongReportsCreatedBefore(ctx context.Context, cutoff time.Time) ([]domain.ReportRecord, error)
	RetireFilteredReport(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, at time.Time) (bool, error)
	ListWaitingDoneReports(ctx context.Context) ([]domain.ReportRecord, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error)
	HoldPendingProjectReports(ctx context.Context, projectID domain.ProjectID) (int, error)
	ListHeldReports(ctx context.Context) ([]domain.ReportRecord, error)
	ListReportIDsByProjectSince(ctx context.Context, projectID domain.ProjectID, since time.Time) ([]string, error)
	ListOrchestratorRoutineRuns(ctx context.Context) ([]domain.OrchestratorRoutineRun, error)
	PutOrchestratorRoutineRun(ctx context.Context, run domain.OrchestratorRoutineRun) error
}

// HealthLoop turns silent stops, idle projects, due follow-ups, due routines and unpauses into events for the filter.
type HealthLoop struct {
	store  HealthStore
	handle func(context.Context, domain.OrchestratorEvent) error
	mode   func(context.Context) domain.OrchestratorMode
	now    func() time.Time
	loc    *time.Location
	logger *slog.Logger
	// wasPaused holds projects seen paused whose unpause wake has not gone out.
	wasPaused map[domain.ProjectID]bool
	poke      chan struct{}
	workers   RoutineWorkers
	// told holds, per routine worker, the waiting spell the orchestrator was woken for.
	told map[domain.SessionID]time.Time
}

// NewHealthLoop constructs a HealthLoop. now defaults to time.Now; logger to slog.Default.
func NewHealthLoop(store HealthStore, handle func(context.Context, domain.OrchestratorEvent) error, mode func(context.Context) domain.OrchestratorMode, now func() time.Time, logger *slog.Logger) *HealthLoop {
	if now == nil {
		now = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &HealthLoop{store: store, handle: handle, mode: mode, now: now, loc: time.Local, logger: logger, wasPaused: map[domain.ProjectID]bool{}, poke: make(chan struct{}, 1), told: map[domain.SessionID]time.Time{}}
}

// SetLocation sets the time zone routine schedules are read in; the default is the machine's.
func (h *HealthLoop) SetLocation(loc *time.Location) {
	if loc != nil {
		h.loc = loc
	}
}

// Start runs a tick every HealthInterval until ctx ends, and returns its completion signal.
func (h *HealthLoop) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if err := h.Tick(ctx); err != nil && ctx.Err() == nil {
				h.logger.Warn("orchestrator health loop", "error", err)
			}
			timer := time.NewTimer(h.NextWait(ctx))
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			case <-h.poke:
				timer.Stop()
			}
		}
	}()
	return done
}

// Poke makes the loop look again now, such as after a follow-up was set.
func (h *HealthLoop) Poke() {
	select {
	case h.poke <- struct{}{}:
	default:
	}
}

// NextWait is how long until the next pass: HealthInterval, or sooner when the next follow-up is due or its gather window ends.
func (h *HealthLoop) NextWait(ctx context.Context) time.Duration {
	due, ok, err := h.store.NextFollowUpDueAt(ctx)
	if err != nil || !ok {
		return HealthInterval
	}
	now := h.now()
	for _, at := range []time.Time{due, due.Add(domain.WakeGatherWindow)} {
		if wait := at.Sub(now); wait > 0 {
			return min(wait, HealthInterval)
		}
	}
	return HealthInterval
}

type tickState struct {
	now          time.Time
	projects     []domain.ProjectRecord
	sessions     []domain.SessionRecord
	orchestrated map[domain.ProjectID]bool
	// inTurn holds projects whose orchestrator is working now, so a due follow-up need not wait the gather window.
	inTurn map[domain.ProjectID]bool
	paused map[domain.ProjectID]bool
	// skip holds projects the regular checks leave alone this tick: paused, or given their unpause wake.
	skip map[domain.ProjectID]bool
	runs map[string]domain.OrchestratorRoutineRun
}

func (t *tickState) project(id domain.ProjectID) (domain.ProjectRecord, bool) {
	for _, p := range t.projects {
		if domain.ProjectID(p.ID) == id {
			return p, true
		}
	}
	return domain.ProjectRecord{}, false
}

// Tick runs one pass of the health checks.
func (h *HealthLoop) Tick(ctx context.Context) error {
	now := h.now().UTC()
	v2 := h.mode != nil && h.mode(ctx).WithDefault() == domain.OrchestratorModeV2
	projects, err := h.store.ListProjects(ctx)
	if err != nil {
		return err
	}
	paused := map[domain.ProjectID]bool{}
	for _, p := range projects {
		if v2 && p.Config.Paused {
			paused[domain.ProjectID(p.ID)] = true
		}
	}
	if !v2 {
		return h.sweepRideAlong(ctx, paused, now)
	}
	sessions, err := h.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	runs, err := h.routineRuns(ctx)
	if err != nil {
		return err
	}
	t := &tickState{now: now, projects: projects, sessions: sessions, orchestrated: map[domain.ProjectID]bool{}, inTurn: map[domain.ProjectID]bool{}, paused: paused, skip: map[domain.ProjectID]bool{}, runs: runs}
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && !rec.IsTerminated && rec.Activity.State != domain.ActivityExited {
			t.orchestrated[rec.ProjectID] = true
			t.inTurn[rec.ProjectID] = t.inTurn[rec.ProjectID] || rec.Activity.State != domain.ActivityIdle
		}
	}
	for id := range paused {
		h.wasPaused[id] = true
		t.skip[id] = true
	}
	silentErr := h.checkSilentStops(ctx, t)
	unpauseErr := h.unpause(ctx, t)
	keep := maps.Clone(t.skip)
	for id := range h.wasPaused {
		keep[id] = true
	}
	return errors.Join(silentErr, unpauseErr, h.sweepRideAlong(ctx, keep, now), h.fireDeliveredPausedWatches(ctx, t), h.fireTimers(ctx, t), h.checkWorkersIdle(ctx, t), h.runRoutines(ctx, t), h.checkRoutineWorkers(ctx, t))
}

// sweepRideAlong retires waiting checkpoints no wake picked up within a day, except in projects in keep.
func (h *HealthLoop) sweepRideAlong(ctx context.Context, keep map[domain.ProjectID]bool, now time.Time) error {
	reports, err := h.store.ListRideAlongReportsCreatedBefore(ctx, now.Add(-RideAlongLimit))
	if err != nil {
		return err
	}
	for _, rec := range reports {
		if keep[rec.ProjectID] {
			continue
		}
		if _, err := h.store.RetireFilteredReport(ctx, rec.ID, domain.ReportFilterHold, "no wake picked it up within a day", now); err != nil {
			return err
		}
	}
	return nil
}

// checkSilentStops reports each turn that ended mid-task without a report; the silent report itself ends the match.
// In a paused project the filter holds the report like any other.
func (h *HealthLoop) checkSilentStops(ctx context.Context, t *tickState) error {
	turns, err := h.store.ListWorkerTurns(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, rec := range t.sessions {
		turn, ok := turns[rec.ID]
		if !ok || !h.stoppedSilently(rec, turn, t.orchestrated, t.now) {
			continue
		}
		latest, found, err := h.store.GetLatestReportBySession(ctx, rec.ID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if found && !latest.CreatedAt.Before(turn.StartedAt) {
			// A silent report the filter never decided on failed to filter: replay it.
			if latest.State == domain.ReportSilent && latest.DeliveryState == domain.ReportPending && latest.FilterDecision == "" {
				if err := h.handleReport(ctx, latest); err != nil {
					errs = append(errs, errors.Errorf("worker %s silent stop: %w", rec.ID, err))
				}
			}
			continue
		}
		mode := domain.SilentWorkersLog
		if project, found := t.project(rec.ProjectID); found {
			mode = project.Config.SilentWorkers.WithDefault()
		}
		if mode == domain.SilentWorkersOff {
			continue
		}
		if err := h.reportSilentStop(ctx, rec, turn, t.now); err != nil {
			errs = append(errs, errors.Errorf("worker %s silent stop: %w", rec.ID, err))
		}
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) stoppedSilently(rec domain.SessionRecord, turn domain.WorkerTurn, orchestrated map[domain.ProjectID]bool, now time.Time) bool {
	if rec.Kind != domain.KindWorker || rec.IsTerminated || rec.IsTaskPreparation || rec.ProvisionState.IsProvisioning() ||
		!orchestrated[rec.ProjectID] || rec.Activity.State != domain.ActivityIdle {
		return false
	}
	if turn.StartedAt.IsZero() || turn.EndedAt.IsZero() || now.Sub(turn.EndedAt) < SilentStopAfter {
		return false
	}
	prompt := rec.Metadata.LatestUserPromptAt
	return prompt.IsZero() || now.Sub(prompt) >= SilentStopAfter
}

func (h *HealthLoop) reportSilentStop(ctx context.Context, rec domain.SessionRecord, turn domain.WorkerTurn, now time.Time) error {
	created, err := h.store.CreateReport(ctx, domain.ReportRecord{
		ID: "rpt_" + uuid.NewString(), SessionID: rec.ID, ProjectID: rec.ProjectID, State: domain.ReportSilent,
		Note:      "Stopped mid-task without reporting; its turn ended " + shortDuration(now.Sub(turn.EndedAt)) + " ago.",
		CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now.Add(RideAlongLimit + time.Hour), RepeatCount: 1,
	})
	if err != nil {
		return err
	}
	return h.handleReport(ctx, created)
}

func (h *HealthLoop) handleReport(ctx context.Context, rec domain.ReportRecord) error {
	event, err := domain.EventFromReport(rec)
	if err != nil {
		return err
	}
	return h.handle(ctx, event)
}

func (h *HealthLoop) dueFollowUps(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error) {
	timers, err := h.store.ListDueOrchestratorTimers(ctx, now)
	if err != nil {
		return nil, err
	}
	watches, err := h.store.ListTimedOutOrchestratorWatches(ctx, now)
	if err != nil {
		return nil, err
	}
	return append(timers, watches...), nil
}

// fireTimers wakes each project with a due follow-up, after the gather window when its orchestrator is idle; the wake carries and closes all due ones.
func (h *HealthLoop) fireTimers(ctx context.Context, t *tickState) error {
	due, err := h.dueFollowUps(ctx, t.now)
	if err != nil {
		return err
	}
	fired := map[domain.ProjectID]bool{}
	var errs []error
	for _, f := range due {
		if !t.orchestrated[f.ProjectID] || t.skip[f.ProjectID] || fired[f.ProjectID] ||
			(!t.inTurn[f.ProjectID] && f.DueAt.Add(domain.WakeGatherWindow).After(t.now)) {
			continue
		}
		fired[f.ProjectID] = true
		if err := h.handle(ctx, domain.FollowUpDueEvent(f, t.now)); err != nil {
			errs = append(errs, errors.Errorf("follow-up %s: %w", f.ID, err))
		}
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) checkWorkersIdle(ctx context.Context, t *tickState) error {
	waiting, err := h.store.ListWaitingDoneReports(ctx)
	if err != nil {
		return err
	}
	byProject := map[domain.ProjectID][]domain.ReportRecord{}
	for _, rec := range waiting {
		byProject[rec.ProjectID] = append(byProject[rec.ProjectID], rec)
	}
	working := map[domain.ProjectID]bool{}
	for _, rec := range t.sessions {
		if rec.Kind == domain.KindWorker && !rec.IsTerminated && !rec.IsTaskPreparation && rec.RequestedOutput != domain.RequestedOutputRoutine &&
			(rec.Activity.State == domain.ActivityActive || rec.ProvisionState.IsProvisioning()) {
			working[rec.ProjectID] = true
		}
	}
	var errs []error
	for projectID, done := range byProject {
		last := done[len(done)-1]
		if !t.orchestrated[projectID] || t.skip[projectID] || working[projectID] || t.now.Sub(last.CreatedAt) < domain.ReportEarlyFlushDebounce {
			continue
		}
		scheduled, err := h.timerSet(ctx, projectID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if scheduled {
			continue
		}
		if err := h.handle(ctx, domain.WorkersIdleEvent(projectID, last.ID, len(done), t.now)); err != nil {
			errs = append(errs, errors.Errorf("project %s workers idle: %w", projectID, err))
		}
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) timerSet(ctx context.Context, projectID domain.ProjectID) (bool, error) {
	followUps, err := h.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return false, err
	}
	for _, f := range followUps {
		if f.Kind == domain.FollowUpTimer && f.Status == domain.FollowUpOpen {
			return true, nil
		}
	}
	return false, nil
}
