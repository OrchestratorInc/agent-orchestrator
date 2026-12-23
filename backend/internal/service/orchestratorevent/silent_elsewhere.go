package orchestratorevent

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// SilentStore is what SilentElsewhere reads and writes.
type SilentStore interface {
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	HasQueuedTurn(ctx context.Context, id domain.SessionID) (bool, error)
	CreateReport(ctx context.Context, rec domain.ReportRecord) (domain.ReportRecord, error)
}

// SilentElsewhere notes the silent stops of the workers here whose orchestrator
// runs in another place, by the rules for workers of an orchestrator here. The
// settings of that orchestrator's project decide what comes of a note, so it is
// made whatever this computer's mode and settings are.
type SilentElsewhere struct {
	store  SilentStore
	linked LinkedProjects
	// exclusive keeps a worker's own report from landing between the check and the note.
	exclusive func(context.Context, func()) error
	last      time.Time
	awake     time.Time
}

// NewSilentElsewhere constructs a SilentElsewhere.
func NewSilentElsewhere(store SilentStore, linked LinkedProjects, exclusive func(context.Context, func()) error) *SilentElsewhere {
	return &SilentElsewhere{store: store, linked: linked, exclusive: exclusive}
}

// HealthTick implements TickHook.
func (s *SilentElsewhere) HealthTick(ctx context.Context, _ []domain.ProjectRecord, _ []domain.SessionRecord, now time.Time) error {
	// The monotonic clock stands still while the computer sleeps, so compare the wall clock.
	now = now.Round(0)
	if now.Sub(s.last) > 3*HealthInterval {
		s.awake = now
	}
	s.last = now
	links, err := s.linked.LinkedProjects(ctx)
	if err != nil || len(links) == 0 || now.Sub(s.awake) < SilentStopAfter {
		return err
	}
	turns, err := s.store.ListWorkerTurns(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, link := range links {
		sessions, err := s.store.ListSessions(ctx, link.ProjectID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, rec := range sessions {
			turn := turns[rec.ID]
			if turn.EndedAt.After(link.LinkedAt) && idleAfterTurn(rec, turn, map[domain.ProjectID]bool{link.ProjectID: true}) {
				errs = append(errs, s.check(ctx, rec, turn, now))
			}
		}
	}
	return errors.Join(errs...)
}

func (s *SilentElsewhere) check(ctx context.Context, rec domain.SessionRecord, turn domain.WorkerTurn, now time.Time) error {
	orchestrator, err := s.linked.OrchestratorElsewhere(ctx, rec)
	if err != nil || orchestrator == nil {
		return err
	}
	if queued, err := s.store.HasQueuedTurn(ctx, rec.ID); err != nil || queued {
		return err
	}
	var failed error
	err = s.exclusive(ctx, func() {
		latest, found, err := s.store.GetLatestReportBySession(ctx, rec.ID)
		if err != nil {
			failed = err
			return
		}
		if found && latest.State != domain.ReportSilent {
			// The note takes the place of the last report on the card.
			if fetched, err := s.linked.ReportFetched(ctx, rec, latest.ID, orchestrator.Place); err != nil || !fetched {
				failed = err
				return
			}
		}
		note := ""
		if found && !latest.CreatedAt.Before(turn.StartedAt) {
			if until := latest.WaitingUntil(); !until.IsZero() && !now.Before(until) {
				note = overdueNote(latest, now)
			}
		} else if pastSilentGrace(rec, turn, now) && !sameIdleStretch(rec, latest, found) {
			note = silentNote(turn, now)
		}
		if note == "" {
			return
		}
		report := silentReport(rec, note, now)
		report.DeliveryState = domain.ReportAbandoned
		if _, failed = s.store.CreateReport(ctx, report); failed == nil {
			s.linked.ProjectChanged(rec.ProjectID)
		}
	})
	return errors.Join(err, failed)
}
