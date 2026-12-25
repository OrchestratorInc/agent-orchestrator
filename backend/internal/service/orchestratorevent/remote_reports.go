package orchestratorevent

import (
	"cmp"
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// LinkedProjects knows the projects that also run in other places.
type LinkedProjects interface {
	LinkedProjects(ctx context.Context) ([]domain.ProjectLink, error)
	RemoteSessions(ctx context.Context, project domain.ProjectID) ([]domain.RemoteSession, error)
	ReportHandled(ctx context.Context, project domain.ProjectID, session domain.RemoteSession) error
	// OrchestratorElsewhere returns the orchestrator in another place that a worker here reports to, or nil.
	OrchestratorElsewhere(ctx context.Context, worker domain.SessionRecord) (*domain.RemoteSession, error)
	// ReportFetched says that place has the latest report of a session here.
	ReportFetched(ctx context.Context, session domain.SessionRecord, report, place string) (bool, error)
	ProjectChanged(project domain.ProjectID)
}

// RemoteReports brings the reports of workers in other places to the
// orchestrator they work for, by the rules the reports of workers here follow.
type RemoteReports struct {
	store interface {
		GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
		ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	}
	remote LinkedProjects
	waker  Waker
	mode   func(context.Context) domain.OrchestratorMode
}

// NewRemoteReports constructs RemoteReports.
func NewRemoteReports(store FilterStore, remote LinkedProjects, waker Waker, mode func(context.Context) domain.OrchestratorMode) *RemoteReports {
	return &RemoteReports{store: store, remote: remote, waker: waker, mode: mode}
}

type remoteReport struct {
	from  domain.RemoteSession
	wakes bool
}

// DueEvents renders the reports that came in since the last wake; each counts
// as handled once its message is sent.
func (r *RemoteReports) DueEvents(ctx context.Context, project domain.ProjectID, at time.Time) ([]reportsvc.DueEvent, error) {
	reports, err := r.waiting(ctx, project, at)
	if err != nil {
		return nil, err
	}
	out := make([]reportsvc.DueEvent, 0, len(reports))
	for _, report := range reports {
		from, last := report.from, report.from.LastReport
		event := reportsvc.DueEvent{
			Key: "remote-report:" + from.Place + ":" + from.ID + ":" + last.ID,
			Text: fmt.Sprintf("Worker %q (session %s, runs %s) reported %s:\n> %s",
				from.Title, from.ID, from.Where(), cmp.Or(last.State, "information"), strings.ReplaceAll(last.Text, "\n", "\n> ")),
			Commit: func(ctx context.Context) error { return r.remote.ReportHandled(ctx, project, from) },
		}
		if report.wakes {
			state := domain.ReportState(last.State)
			what := fmt.Sprintf("%q (%s) %s", from.Title, from.Where(), stateVerb(state))
			event.Why = what + "."
			switch state {
			case domain.ReportNeedsInput, domain.ReportStuck, domain.ReportBlocked:
				event.Facts = []string{what + factSuffix(last.Text)}
			}
		}
		out = append(out, event)
	}
	return out, nil
}

// HealthTick wakes each orchestrator that has a report to act on. One that is
// paused, busy or gone keeps it for a later pass.
func (r *RemoteReports) HealthTick(ctx context.Context, _ []domain.ProjectRecord, _ []domain.SessionRecord, now time.Time) error {
	links, err := r.remote.LinkedProjects(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, link := range links {
		reports, err := r.waiting(ctx, link.ProjectID, now)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, report := range reports {
			if !report.wakes {
				continue
			}
			err := r.waker.DeliverWake(ctx, link.ProjectID, reportsvc.WakeTrigger{Kind: domain.WakeTriggerWorkerReport}, "")
			if !errors.Is(err, reportsvc.ErrOrchestratorPaused) && !errors.Is(err, reportsvc.ErrNoActiveOrchestrator) && !errors.Is(err, reportsvc.ErrOrchestratorBusy) {
				errs = append(errs, err)
			}
			break
		}
	}
	return errors.Join(errs...)
}

func (r *RemoteReports) waiting(ctx context.Context, id domain.ProjectID, now time.Time) ([]remoteReport, error) {
	sessions, err := r.remote.RemoteSessions(ctx, id)
	if err != nil || len(sessions) == 0 {
		return nil, err
	}
	v2 := r.mode != nil && r.mode(ctx).WithDefault() == domain.OrchestratorModeV2
	project, _, err := r.store.GetProject(ctx, string(id))
	if err != nil {
		return nil, err
	}
	var out []remoteReport
	for _, from := range sessions {
		last, usersOwn := from.NewReport(), v2 && from.UsersOwn()
		if !(from.ReportsHere || usersOwn) || last == nil {
			continue
		}
		if domain.ReportState(last.State) == domain.ReportSilent && (usersOwn || !heedsSilent(v2, project, from)) {
			if err := r.remote.ReportHandled(ctx, id, from); err != nil {
				return nil, err
			}
			continue
		}
		wakes := !v2
		if v2 && !usersOwn { // As here, those of the user's own only go along with a turn.
			if wakes, err = r.wakes(ctx, project, from, sessions, now); err != nil {
				return nil, err
			}
		}
		if wakes || now.Sub(last.At) < RideAlongLimit {
			out = append(out, remoteReport{from: from, wakes: wakes})
		}
	}
	return out, nil
}

// heedsSilent reports whether the orchestrator here is to learn that a worker stopped without reporting: V1 never,
// V2 by the project's setting, and not once the worker went on.
func heedsSilent(v2 bool, project domain.ProjectRecord, from domain.RemoteSession) bool {
	return v2 && project.Config.SilentWorkers.WithDefault() != domain.SilentWorkersOff &&
		from.Status != string(domain.StatusWorking) && from.Status != string(domain.StatusNeedsInput)
}

// wakes is what the filter decides for a worker here.
func (r *RemoteReports) wakes(ctx context.Context, project domain.ProjectRecord, from domain.RemoteSession, all []domain.RemoteSession, now time.Time) (bool, error) {
	last := from.LastReport
	switch state := domain.ReportState(last.State); state {
	case domain.ReportNeedsInput:
		return true, nil
	case domain.ReportStuck, domain.ReportBlocked:
		before := from.Handled
		return before == nil || before.State != state || before.Text != last.Text || now.Sub(before.HandledAt) >= StuckCooldown, nil
	case domain.ReportSilent:
		return project.Config.SilentWorkers.WithDefault() == domain.SilentWorkersWake, nil
	case domain.ReportDone:
		if project.Config.DoneReports.WithDefault() == domain.DoneReportsWake || now.Sub(last.At) >= domain.DigestDoneMaxAge {
			return true, nil
		}
		for _, other := range all {
			if other.ReportsHere && other.Working() {
				return false, nil
			}
		}
		here, err := r.store.ListSessions(ctx, domain.ProjectID(project.ID))
		if err != nil {
			return false, err
		}
		for _, rec := range here {
			if busy, err := busyHere(ctx, r.remote, rec); err != nil || busy {
				return false, err
			}
		}
		return true, nil
	default:
		return false, nil
	}
}

func workingHere(rec domain.SessionRecord) bool {
	return rec.Kind == domain.KindWorker && !rec.IsTerminated && !rec.IsTaskPreparation && rec.RequestedOutput != domain.RequestedOutputRoutine &&
		(rec.Activity.State == domain.ActivityActive || rec.ProvisionState.IsProvisioning())
}

// busyHere reports a worker at work that the orchestrator here waits for: not
// one that reports to an orchestrator in another place.
func busyHere(ctx context.Context, linked LinkedProjects, rec domain.SessionRecord) (bool, error) {
	if linked == nil || !workingHere(rec) {
		return workingHere(rec), nil
	}
	orchestrator, err := linked.OrchestratorElsewhere(ctx, rec)
	return err == nil && orchestrator == nil, err
}

// DueEventSources lists the due events of several sources.
type DueEventSources []reportsvc.DueEventSource

// DueEvents implements report.DueEventSource.
func (s DueEventSources) DueEvents(ctx context.Context, project domain.ProjectID, at time.Time) ([]reportsvc.DueEvent, error) {
	var out []reportsvc.DueEvent
	for _, source := range s {
		events, err := source.DueEvents(ctx, project, at)
		if err != nil {
			return nil, err
		}
		out = append(out, events...)
	}
	return out, nil
}
