package orchestratorevent

import (
	"context"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// TakeOverStore is what TakeOver reads and writes.
type TakeOverStore interface {
	ListReportsLeftElsewhere(ctx context.Context) ([]domain.ReportRecord, error)
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ReopenReport(ctx context.Context, id string) (bool, error)
}

// TakeOver gives the orchestrator here the open question or the result of a
// worker whose orchestrator in another place ended or was unlinked, since nobody
// there may have heard it. While none runs here the report stays where it is,
// for whichever orchestrator comes back first.
type TakeOver struct {
	store     TakeOverStore
	linked    LinkedProjects
	exclusive func(context.Context, func()) error
	created   func(context.Context, domain.ReportRecord)
}

// NewTakeOver constructs a TakeOver; created routes a report as a new one.
func NewTakeOver(store TakeOverStore, linked LinkedProjects, exclusive func(context.Context, func()) error, created func(context.Context, domain.ReportRecord)) *TakeOver {
	return &TakeOver{store: store, linked: linked, exclusive: exclusive, created: created}
}

// HealthTick implements TickHook.
func (t *TakeOver) HealthTick(ctx context.Context, _ []domain.ProjectRecord, _ []domain.SessionRecord, _ time.Time) error {
	reports, err := t.store.ListReportsLeftElsewhere(ctx)
	if err != nil || len(reports) == 0 {
		return err
	}
	turns, err := t.store.ListWorkerTurns(ctx)
	if err != nil {
		return err
	}
	orchestrated := map[domain.ProjectID]bool{}
	var errs []error
	for _, report := range reports {
		// A later turn is the answer.
		if turns[report.SessionID].StartedAt.After(report.CreatedAt) {
			continue
		}
		here, known := orchestrated[report.ProjectID]
		if !known {
			sessions, err := t.store.ListSessions(ctx, report.ProjectID)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			here = slices.ContainsFunc(sessions, func(rec domain.SessionRecord) bool { return rec.Kind == domain.KindOrchestrator && !rec.IsTerminated })
			orchestrated[report.ProjectID] = here
		}
		if here {
			errs = append(errs, t.take(ctx, report))
		}
	}
	return errors.Join(errs...)
}

func (t *TakeOver) take(ctx context.Context, report domain.ReportRecord) error {
	worker, found, err := t.store.GetSession(ctx, report.SessionID)
	if err != nil || !found {
		return err
	}
	if orchestrator, err := t.linked.OrchestratorElsewhere(ctx, worker); err != nil || orchestrator != nil {
		return err
	}
	var failed error
	err = t.exclusive(ctx, func() {
		latest, _, err := t.store.GetLatestReportBySession(ctx, worker.ID)
		if err != nil || latest.ID != report.ID {
			failed = err
			return
		}
		reopened, err := t.store.ReopenReport(ctx, report.ID)
		if failed = err; reopened {
			report.DeliveryState = domain.ReportPending
			t.created(ctx, report)
		}
	})
	return errors.Join(err, failed)
}
