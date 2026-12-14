package orchestratorevent

import (
	"context"
	"log/slog"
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
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error)
	CreateReport(ctx context.Context, rec domain.ReportRecord) (domain.ReportRecord, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	ListDueOrchestratorTimers(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	ListTimedOutOrchestratorWatches(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	NextFollowUpDueAt(ctx context.Context) (time.Time, bool, error)
	CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
	ListRideAlongReportsCreatedBefore(ctx context.Context, cutoff time.Time) ([]string, error)
	RetireFilteredReport(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, at time.Time) (bool, error)
	ListWaitingDoneReports(ctx context.Context) ([]domain.ReportRecord, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
}

// HealthLoop turns silent stops, idle projects and due follow-ups into events for the filter.
type HealthLoop struct {
	store  HealthStore
	handle func(context.Context, domain.OrchestratorEvent) error
	mode   func(context.Context) domain.OrchestratorMode
	now    func() time.Time
	logger *slog.Logger
	poke   chan struct{}
}

// NewHealthLoop constructs a HealthLoop. now defaults to time.Now; logger to slog.Default.
func NewHealthLoop(store HealthStore, handle func(context.Context, domain.OrchestratorEvent) error, mode func(context.Context) domain.OrchestratorMode, now func() time.Time, logger *slog.Logger) *HealthLoop {
	if now == nil {
		now = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &HealthLoop{store: store, handle: handle, mode: mode, now: now, logger: logger, poke: make(chan struct{}, 1)}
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

// Tick runs one pass of the health checks.
func (h *HealthLoop) Tick(ctx context.Context) error {
	now := h.now().UTC()
	sweepErr := h.sweepRideAlong(ctx, now)
	if h.mode == nil || h.mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return sweepErr
	}
	sessions, err := h.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Join(sweepErr, err)
	}
	orchestrated := map[domain.ProjectID]bool{}
	inTurn := map[domain.ProjectID]bool{}
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && !rec.IsTerminated && rec.Activity.State != domain.ActivityExited {
			orchestrated[rec.ProjectID] = true
			inTurn[rec.ProjectID] = inTurn[rec.ProjectID] || rec.Activity.State != domain.ActivityIdle
		}
	}
	return errors.Join(sweepErr, h.checkSilentStops(ctx, sessions, orchestrated, now), h.fireTimers(ctx, orchestrated, inTurn, now),
		h.checkWorkersIdle(ctx, sessions, orchestrated, now))
}

func (h *HealthLoop) sweepRideAlong(ctx context.Context, now time.Time) error {
	ids, err := h.store.ListRideAlongReportsCreatedBefore(ctx, now.Add(-RideAlongLimit))
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := h.store.RetireFilteredReport(ctx, id, domain.ReportFilterHold, "no wake picked it up within a day", now); err != nil {
			return err
		}
	}
	return nil
}

// checkSilentStops reports each turn that ended mid-task without a report; the silent report itself ends the match.
func (h *HealthLoop) checkSilentStops(ctx context.Context, sessions []domain.SessionRecord, orchestrated map[domain.ProjectID]bool, now time.Time) error {
	turns, err := h.store.ListWorkerTurns(ctx)
	if err != nil {
		return err
	}
	modes := map[domain.ProjectID]domain.SilentWorkersMode{}
	var errs []error
	for _, rec := range sessions {
		turn, ok := turns[rec.ID]
		if !ok || !h.stoppedSilently(rec, turn, orchestrated, now) {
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
		mode, cached := modes[rec.ProjectID]
		if !cached {
			project, found, err := h.store.GetProject(ctx, string(rec.ProjectID))
			if err != nil {
				errs = append(errs, err)
				continue
			}
			mode = domain.SilentWorkersLog
			if found {
				mode = project.Config.SilentWorkers.WithDefault()
			}
			modes[rec.ProjectID] = mode
		}
		if mode == domain.SilentWorkersOff {
			continue
		}
		if err := h.reportSilentStop(ctx, rec, turn, now); err != nil {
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

// fireTimers wakes each project with a due follow-up, after the gather window when its orchestrator is idle; the wake carries and closes all due ones.
func (h *HealthLoop) fireTimers(ctx context.Context, orchestrated, inTurn map[domain.ProjectID]bool, now time.Time) error {
	timers, err := h.store.ListDueOrchestratorTimers(ctx, now)
	if err != nil {
		return err
	}
	watches, err := h.store.ListTimedOutOrchestratorWatches(ctx, now)
	if err != nil {
		return err
	}
	fired := map[domain.ProjectID]bool{}
	var errs []error
	for _, f := range append(timers, watches...) {
		if !orchestrated[f.ProjectID] || fired[f.ProjectID] || (!inTurn[f.ProjectID] && f.DueAt.Add(domain.WakeGatherWindow).After(now)) {
			continue
		}
		fired[f.ProjectID] = true
		if err := h.handle(ctx, domain.FollowUpDueEvent(f, now)); err != nil {
			errs = append(errs, errors.Errorf("follow-up %s: %w", f.ID, err))
		}
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) checkWorkersIdle(ctx context.Context, sessions []domain.SessionRecord, orchestrated map[domain.ProjectID]bool, now time.Time) error {
	waiting, err := h.store.ListWaitingDoneReports(ctx)
	if err != nil {
		return err
	}
	byProject := map[domain.ProjectID][]domain.ReportRecord{}
	for _, rec := range waiting {
		byProject[rec.ProjectID] = append(byProject[rec.ProjectID], rec)
	}
	working := map[domain.ProjectID]bool{}
	for _, rec := range sessions {
		if rec.Kind == domain.KindWorker && !rec.IsTerminated && !rec.IsTaskPreparation &&
			(rec.Activity.State == domain.ActivityActive || rec.ProvisionState.IsProvisioning()) {
			working[rec.ProjectID] = true
		}
	}
	var errs []error
	for projectID, done := range byProject {
		last := done[len(done)-1]
		if !orchestrated[projectID] || working[projectID] || now.Sub(last.CreatedAt) < domain.ReportEarlyFlushDebounce {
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
		if err := h.handle(ctx, domain.WorkersIdleEvent(projectID, last.ID, len(done), now)); err != nil {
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
