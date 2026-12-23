package orchestratorevent

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// TakeOverStore is what TakeOver reads and writes.
type TakeOverStore interface {
	ListQuestionsLeftElsewhere(ctx context.Context) ([]domain.ReportRecord, error)
	ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ReopenReport(ctx context.Context, id string) (bool, error)
}

// TakeOver gives the orchestrator here the open question of a worker whose
// orchestrator in another place ended or was unlinked, since nobody there may
// have heard it.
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
	questions, err := t.store.ListQuestionsLeftElsewhere(ctx)
	if err != nil || len(questions) == 0 {
		return err
	}
	turns, err := t.store.ListWorkerTurns(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, question := range questions {
		// A later turn is the answer.
		if !turns[question.SessionID].StartedAt.After(question.CreatedAt) {
			errs = append(errs, t.take(ctx, question))
		}
	}
	return errors.Join(errs...)
}

func (t *TakeOver) take(ctx context.Context, question domain.ReportRecord) error {
	worker, found, err := t.store.GetSession(ctx, question.SessionID)
	if err != nil || !found {
		return err
	}
	if orchestrator, err := t.linked.OrchestratorElsewhere(ctx, worker); err != nil || orchestrator != nil {
		return err
	}
	var failed error
	err = t.exclusive(ctx, func() {
		latest, _, err := t.store.GetLatestReportBySession(ctx, worker.ID)
		if err != nil || latest.ID != question.ID {
			failed = err
			return
		}
		reopened, err := t.store.ReopenReport(ctx, question.ID)
		if failed = err; reopened {
			question.DeliveryState = domain.ReportPending
			t.created(ctx, question)
		}
	})
	return errors.Join(err, failed)
}
