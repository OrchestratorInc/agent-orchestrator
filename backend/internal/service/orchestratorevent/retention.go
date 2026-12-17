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
	// RetentionCheckInterval is how often Start looks whether a run is due or the setting changed.
	RetentionCheckInterval = time.Hour
	RetentionBatch         = 500
	// retentionMaxBatches bounds one run; the next run picks up where it stopped.
	retentionMaxBatches = 200
)

// RetentionStore is what report retention reads and deletes.
type RetentionStore interface {
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
	ListRetainableReportIDs(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) ([]string, error)
	DeleteDeliveredReports(ctx context.Context, ids []string) (int, error)
	DeleteDeliveredOrchestratorDigestItems(ctx context.Context, projectID domain.ProjectID, cutoff time.Time, limit int) (int, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListSessions(ctx context.Context, projectID domain.ProjectID) ([]domain.SessionRecord, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
}

// RetentionSetting reports whether report retention is on and how many days a delivered report is kept.
type RetentionSetting func(context.Context) (enabled bool, days int, err error)

type retentionPolicy struct {
	enabled bool
	days    int
}

// Retention deletes delivered reports and digest items older than the retention setting, once a day.
// A project's retention.reportsDays, when set, replaces the setting's days for that project.
type Retention struct {
	store RetentionStore
	// exclusive runs each delete with report delivery paused, so a delete never races a claim.
	exclusive func(context.Context, func()) error
	// protected lists reports a wake still waiting for its outcome refers to.
	protected  func() map[string]bool
	setting    RetentionSetting
	logger     *slog.Logger
	last       time.Time
	lastPolicy retentionPolicy
	batch      int
}

// NewRetention constructs Retention. protected, setting and logger are optional; without a setting retention is on with the default days.
func NewRetention(store RetentionStore, exclusive func(context.Context, func()) error, protected func() map[string]bool, setting RetentionSetting, logger *slog.Logger) *Retention {
	if logger == nil {
		logger = slog.Default()
	}
	if exclusive == nil {
		exclusive = func(_ context.Context, fn func()) error { fn(); return nil }
	}
	if setting == nil {
		setting = func(context.Context) (bool, int, error) { return true, domain.DefaultReportsDays, nil }
	}
	return &Retention{store: store, exclusive: exclusive, protected: protected, setting: setting, logger: logger, batch: RetentionBatch}
}

// Start runs Tick now and then every RetentionCheckInterval until ctx ends.
func (r *Retention) Start(ctx context.Context, now func() time.Time) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(RetentionCheckInterval)
		defer ticker.Stop()
		for {
			if err := r.Tick(ctx, now()); err != nil && ctx.Err() == nil {
				r.logger.Warn("report retention", "error", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	return done
}

// Tick runs retention when a day has passed since the last run or the setting changed since then.
func (r *Retention) Tick(ctx context.Context, now time.Time) error {
	policy, err := r.policy(ctx)
	if err != nil {
		return err
	}
	if !r.last.IsZero() && policy == r.lastPolicy && now.Sub(r.last) < RetentionInterval {
		return nil
	}
	if !policy.enabled {
		r.last, r.lastPolicy = now, policy
		return nil
	}
	projects, err := r.store.ListProjects(ctx)
	if err != nil {
		return err
	}
	r.last, r.lastPolicy = now, policy
	return r.run(ctx, projects, policy.days, now)
}

// Run deletes old delivered rows of every project in small batches, unless retention is off.
func (r *Retention) Run(ctx context.Context, projects []domain.ProjectRecord, now time.Time) error {
	policy, err := r.policy(ctx)
	if err != nil || !policy.enabled {
		return err
	}
	return r.run(ctx, projects, policy.days, now)
}

func (r *Retention) policy(ctx context.Context) (retentionPolicy, error) {
	enabled, days, err := r.setting(ctx)
	if err != nil {
		return retentionPolicy{}, errors.Errorf("read report retention setting: %w", err)
	}
	return retentionPolicy{enabled: enabled, days: days}, nil
}

func (r *Retention) run(ctx context.Context, projects []domain.ProjectRecord, defaultDays int, now time.Time) error {
	var errs []error
	for _, project := range projects {
		days := defaultDays
		if project.Config.Retention.ReportsDays != 0 {
			days = project.Config.Retention.ReportsDaysOrDefault()
		}
		reports, digest, err := r.runProject(ctx, project, now.Add(-time.Duration(days)*24*time.Hour))
		if err != nil {
			errs = append(errs, errors.Errorf("retention of project %s: %w", project.ID, err))
		}
		if reports > 0 || digest > 0 {
			r.logger.Info("report retention", "projectID", project.ID, "reportsDeleted", reports, "digestItemsDeleted", digest, "reportsDays", days)
		}
	}
	return errors.Join(errs...)
}

func (r *Retention) runProject(ctx context.Context, project domain.ProjectRecord, cutoff time.Time) (int, int, error) {
	projectID := domain.ProjectID(project.ID)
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
