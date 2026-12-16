package orchestratorevent

import (
	"context"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Retention timing.
const (
	RetentionInterval = 24 * time.Hour
	RetentionBatch    = 500
	// retentionMaxBatches bounds one run; the next run picks up where it stopped.
	retentionMaxBatches = 200
)

// RetentionStore is what report retention reads and deletes.
type RetentionStore interface {
	ListRetainableReportIDs(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) ([]string, error)
	DeleteDeliveredReports(ctx context.Context, ids []string) (int, error)
	DeleteDeliveredOrchestratorDigestItems(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) (int, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListSessions(ctx context.Context, projectID domain.ProjectID) ([]domain.SessionRecord, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	ListRetainableExternalEventIDs(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) ([]string, error)
	DeleteDeliveredExternalEvents(ctx context.Context, ids []string) (int, error)
}

// Retention deletes delivered V2 reports, digest items and external events older than each project's retention.reportsDays, once a day.
type Retention struct {
	store RetentionStore
	// exclusive runs each delete with report delivery paused, so a delete never races a claim.
	exclusive func(context.Context, func()) error
	// protected lists reports a wake still waiting for its outcome refers to.
	protected func() map[string]bool
	logger    *slog.Logger
	last      time.Time
	batch     int
}

// NewRetention constructs Retention. protected and logger are optional.
func NewRetention(store RetentionStore, exclusive func(context.Context, func()) error, protected func() map[string]bool, logger *slog.Logger) *Retention {
	if logger == nil {
		logger = slog.Default()
	}
	if exclusive == nil {
		exclusive = func(_ context.Context, fn func()) error { fn(); return nil }
	}
	return &Retention{store: store, exclusive: exclusive, protected: protected, logger: logger, batch: RetentionBatch}
}

// HealthTick runs retention when a day has passed since the last run.
func (r *Retention) HealthTick(ctx context.Context, projects []domain.ProjectRecord, _ []domain.SessionRecord, now time.Time) error {
	if !r.last.IsZero() && now.Sub(r.last) < RetentionInterval {
		return nil
	}
	r.last = now
	return r.Run(ctx, projects, now)
}

// Run deletes old delivered rows of every project in small batches.
func (r *Retention) Run(ctx context.Context, projects []domain.ProjectRecord, now time.Time) error {
	var errs []error
	for _, project := range projects {
		reports, digest, err := r.runProject(ctx, project, now)
		if err != nil {
			errs = append(errs, errors.Errorf("retention of project %s: %w", project.ID, err))
		}
		external, err := r.runExternal(ctx, project, now)
		if err != nil {
			errs = append(errs, errors.Errorf("external event retention of project %s: %w", project.ID, err))
		}
		if reports > 0 || digest > 0 || external > 0 {
			r.logger.Info("orchestrator retention", "projectID", project.ID, "reportsDeleted", reports, "digestItemsDeleted", digest,
				"externalEventsDeleted", external, "reportsDays", project.Config.Retention.ReportsDaysOrDefault())
		}
	}
	return errors.Join(errs...)
}

func (r *Retention) runProject(ctx context.Context, project domain.ProjectRecord, now time.Time) (int, int, error) {
	projectID := domain.ProjectID(project.ID)
	cutoff := now.Add(-time.Duration(project.Config.Retention.ReportsDaysOrDefault()) * 24 * time.Hour)
	keep, err := r.kept(ctx, projectID)
	if err != nil {
		return 0, 0, err
	}
	reports := 0
	for range retentionMaxBatches {
		ids, err := r.store.ListRetainableReportIDs(ctx, projectID, cutoff, r.batch+len(keep))
		if err != nil {
			return reports, 0, err
		}
		var doomed []string
		for _, id := range ids {
			if !keep[id] && len(doomed) < r.batch {
				doomed = append(doomed, id)
			}
		}
		if len(doomed) == 0 {
			break
		}
		var n int
		var deleteErr error
		if err := r.exclusive(ctx, func() { n, deleteErr = r.store.DeleteDeliveredReports(ctx, doomed) }); err != nil {
			return reports, 0, err
		}
		if deleteErr != nil {
			return reports, 0, deleteErr
		}
		reports += n
		if len(ids) < r.batch+len(keep) {
			break
		}
	}
	digest := 0
	for range retentionMaxBatches {
		n, err := r.store.DeleteDeliveredOrchestratorDigestItems(ctx, projectID, cutoff, r.batch)
		if err != nil {
			return reports, digest, err
		}
		digest += n
		if n < r.batch {
			break
		}
	}
	return reports, digest, nil
}

// kept lists the project's reports an open follow-up or a wake waiting for its outcome still refers to.
func (r *Retention) kept(ctx context.Context, projectID domain.ProjectID) (map[string]bool, error) {
	keep := map[string]bool{}
	if r.protected != nil {
		for id := range r.protected() {
			keep[id] = true
		}
	}
	followUps, err := r.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return nil, err
	}
	for _, f := range followUps {
		if f.Status != domain.FollowUpOpen {
			continue
		}
		for _, ref := range []string{f.FiredReportID, f.RelatedRef} {
			if ref != "" {
				keep[ref] = true
			}
		}
	}
	// A session's latest report says how its last turn ended; without it the silent-stop check would flag it.
	sessions, err := r.store.ListSessions(ctx, projectID)
	if err != nil {
		return nil, err
	}
	for _, rec := range sessions {
		if rec.IsTerminated {
			continue
		}
		latest, ok, err := r.store.GetLatestReportBySession(ctx, rec.ID)
		if err != nil {
			return nil, err
		}
		if ok {
			keep[latest.ID] = true
		}
	}
	return keep, nil
}

// runExternal deletes a project's delivered or retired external events older than the reports window; pending and held ones stay.
func (r *Retention) runExternal(ctx context.Context, project domain.ProjectRecord, now time.Time) (int, error) {
	projectID := domain.ProjectID(project.ID)
	cutoff := now.Add(-time.Duration(project.Config.Retention.ReportsDaysOrDefault()) * 24 * time.Hour)
	deleted := 0
	for range retentionMaxBatches {
		ids, err := r.store.ListRetainableExternalEventIDs(ctx, projectID, cutoff, r.batch)
		if err != nil || len(ids) == 0 {
			return deleted, err
		}
		var n int
		var deleteErr error
		if err := r.exclusive(ctx, func() { n, deleteErr = r.store.DeleteDeliveredExternalEvents(ctx, ids) }); err != nil {
			return deleted, err
		}
		if deleteErr != nil {
			return deleted, deleteErr
		}
		deleted += n
		if len(ids) < r.batch {
			break
		}
	}
	return deleted, nil
}
