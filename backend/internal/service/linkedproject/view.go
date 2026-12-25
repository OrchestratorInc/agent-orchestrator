package linkedproject

import (
	"context"
	"maps"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// Project is a linked project with what runs of it in other places.
type Project struct {
	ProjectID      domain.ProjectID       `json:"projectId"`
	OrgID          string                 `json:"orgId"`
	CloudProjectID string                 `json:"cloudProjectId"`
	LinkedAt       time.Time              `json:"linkedAt"`
	SyncedAt       time.Time              `json:"syncedAt" description:"When AO Cloud last answered for this project."`
	Places         []Place                `json:"places"`
	Sessions       []domain.RemoteSession `json:"sessions"`
}

// Place is another place a linked project runs in.
type Place struct {
	Place          string     `json:"place" description:"cloud, or a computer's hostId."`
	Name           string     `json:"name"`
	LocalProjectID string     `json:"localProjectId,omitempty" description:"The project's id on that computer."`
	SyncedAt       *time.Time `json:"syncedAt,omitempty" description:"When its state was last known. Absent when that computer has not synced yet."`
	Reachable      bool       `json:"reachable" description:"False when that computer, or this one, has been quiet. Its sessions may still be running."`
}

// quietAfter is how many missed timed syncs make a place not reachable. A
// computer's last sync is read at this one's, so both may be one behind.
const quietAfter = 3

// List describes the linked projects, or the one named.
func (s *Service) List(ctx context.Context, project domain.ProjectID) ([]Project, error) {
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return nil, err
	}
	out := []Project{}
	for _, link := range links {
		if project != "" && link.ProjectID != project {
			continue
		}
		sessions, err := s.remoteSessions(ctx, link)
		if err != nil {
			return nil, err
		}
		view := Project{
			ProjectID: link.ProjectID, OrgID: link.OrgID, CloudProjectID: link.CloudProjectID,
			LinkedAt: link.LinkedAt, SyncedAt: link.SyncedAt,
			Places: s.places(link), Sessions: sessions,
		}
		out = append(out, view)
	}
	return out, nil
}

// RunsOn reports a project that is linked with the computer.
func (s *Service) RunsOn(ctx context.Context, project domain.ProjectID, hostID string) bool {
	links, err := s.d.Store.ProjectLinks(ctx)
	return err == nil && slices.ContainsFunc(links, func(link domain.ProjectLink) bool {
		return link.ProjectID == project && slices.ContainsFunc(link.Computers, func(c domain.ProjectComputer) bool { return c.HostID == hostID })
	})
}

// RemoteSessions lists a project's sessions in other places, none when it is
// not linked.
func (s *Service) RemoteSessions(ctx context.Context, project domain.ProjectID) ([]domain.RemoteSession, error) {
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return nil, err
	}
	for _, link := range links {
		if link.ProjectID == project {
			return s.remoteSessions(ctx, link)
		}
	}
	return nil, nil
}

// Running counts the sessions that the linked projects, or the one named, run
// in other places.
func (s *Service) Running(ctx context.Context, project domain.ProjectID) (int, error) {
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return 0, err
	}
	running := 0
	for _, link := range links {
		if project != "" && link.ProjectID != project {
			continue
		}
		cards, err := s.d.Store.RemoteSessionCards(ctx, link.ProjectID)
		if err != nil {
			return 0, err
		}
		for _, card := range cards {
			if !card.Ended {
				running++
			}
		}
	}
	return running, nil
}

// LinkedProjects lists the projects that also run in other places.
func (s *Service) LinkedProjects(ctx context.Context) ([]domain.ProjectLink, error) {
	return s.d.Store.ProjectLinks(ctx)
}

// ReportHandled records that the session's latest report reached the
// orchestrator here.
func (s *Service) ReportHandled(ctx context.Context, project domain.ProjectID, session domain.RemoteSession) error {
	return s.d.Store.SetHandledRemoteReport(ctx, project, session.SessionCard, s.d.Now().UTC())
}

func (s *Service) remoteSessions(ctx context.Context, link domain.ProjectLink) ([]domain.RemoteSession, error) {
	cards, err := s.d.Store.RemoteSessionCards(ctx, link.ProjectID)
	if err != nil {
		return nil, err
	}
	handled, err := s.d.Store.HandledRemoteReports(ctx, link.ProjectID)
	if err != nil {
		return nil, err
	}
	reportsHere := s.reportsHere(link.ProjectID)
	started, err := s.d.Store.WorkersElsewhere(ctx, link.ProjectID)
	if err != nil {
		return nil, err
	}
	places := s.places(link)
	out := make([]domain.RemoteSession, 0, len(cards))
	for _, card := range cards {
		row := domain.RemoteSession{SessionCard: card, PlaceName: card.Place}
		for _, place := range places {
			if place.Place == card.Place {
				row.PlaceName, row.SyncedAt, row.Reachable = place.Name, place.SyncedAt, place.Reachable
			}
		}
		ref := domain.SessionRef{Place: card.Place, SessionID: card.ID}
		if last, ok := handled[ref]; ok {
			row.Handled = &last
		}
		if report := row.NewReport(); report != nil && started[ref] && report.Text == "" {
			// AO Cloud drops the text of a report once its orchestrator has read
			// it, and this worker came here with that orchestrator.
			row.Handled = &domain.HandledRemoteReport{ID: report.ID, State: domain.ReportState(report.State), At: report.At, HandledAt: report.At}
		}
		if row.ReportsHere, err = reportsHere(ctx, card); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, nil
}

// reportsHere tells which of a project's sessions in other places report to
// its orchestrator here.
func (s *Service) reportsHere(project domain.ProjectID) func(context.Context, domain.SessionCard) (bool, error) {
	// ours holds the workers that moved away from here or were started from here.
	var ours map[domain.SessionRef]bool
	return func(ctx context.Context, card domain.SessionCard) (here bool, err error) {
		switch {
		case card.Kind != domain.KindWorker:
			return false, nil
		case card.Parent != nil:
			return s.orchestrates(ctx, project, *card.Parent)
		}
		if ours == nil {
			if ours, err = s.movedAway(ctx, project); err != nil {
				return false, err
			}
			started, err := s.d.Store.WorkersElsewhere(ctx, project)
			if err != nil {
				return false, err
			}
			maps.Copy(ours, started)
		}
		return ours[domain.SessionRef{Place: card.Place, SessionID: card.ID}], nil
	}
}

// markOldReports counts as dealt with what a session had reported before cards
// makes it one that reports here: the orchestrator it left heard that.
func (s *Service) markOldReports(ctx context.Context, link domain.ProjectLink, cards []domain.SessionCard) error {
	if len(cards) == 0 {
		return nil
	}
	before, err := s.d.Store.RemoteSessionCards(ctx, link.ProjectID)
	if err != nil {
		return err
	}
	reportsHere := s.reportsHere(link.ProjectID)
	started, err := s.d.Store.WorkersElsewhere(ctx, link.ProjectID)
	if err != nil {
		return err
	}
	for _, card := range cards {
		if started[domain.SessionRef{Place: card.Place, SessionID: card.ID}] {
			continue
		}
		i := slices.IndexFunc(before, func(old domain.SessionCard) bool { return old.Place == card.Place && old.ID == card.ID })
		if i < 0 || card.LastReport == nil || before[i].LastReport == nil || before[i].LastReport.ID != card.LastReport.ID {
			continue
		}
		did, err := reportsHere(ctx, before[i])
		if err != nil {
			return err
		}
		does, err := reportsHere(ctx, card)
		if err != nil {
			return err
		}
		if does && !did {
			if err := s.d.Store.SetHandledRemoteReport(ctx, link.ProjectID, card, s.d.Now().UTC()); err != nil {
				return err
			}
		}
	}
	return nil
}

// keepUnheard puts a report that the orchestrator here has not heard back in
// place of a later note that its worker went silent. The note comes with the
// next list, so kept asks for one.
func (s *Service) keepUnheard(ctx context.Context, link domain.ProjectLink, cards []domain.SessionCard) (kept bool, err error) {
	if !slices.ContainsFunc(cards, func(card domain.SessionCard) bool {
		return card.LastReport != nil && card.LastReport.State == string(domain.ReportSilent)
	}) {
		return false, nil
	}
	before, err := s.remoteSessions(ctx, link)
	if err != nil {
		return false, err
	}
	for i, card := range cards {
		if card.LastReport == nil || card.LastReport.State != string(domain.ReportSilent) {
			continue
		}
		for _, old := range before {
			if old.Place != card.Place || old.ID != card.ID || !old.ReportsHere || old.NewReport() == nil {
				continue
			}
			switch domain.ReportState(old.LastReport.State) {
			case domain.ReportDone, domain.ReportNeedsInput, domain.ReportStuck, domain.ReportBlocked:
				cards[i].LastReport, kept = old.LastReport, true
			}
		}
	}
	return kept, nil
}

// parent is the session that a worker here reports to. orchestrator is the
// project's running one here: it hears of every worker that has no other parent
// and that the user did not start themselves, also when the worker that started
// this one moved away.
func (s *Service) parent(ctx context.Context, rec domain.SessionRecord, orchestrator domain.SessionID, elsewhere []domain.SessionCard) (*domain.SessionRef, error) {
	if rec.ParentSessionID != "" {
		parent, found, err := s.d.Store.GetSession(ctx, rec.ParentSessionID)
		if err != nil {
			return nil, err
		}
		if found {
			at, err := s.whereNow(ctx, parent)
			if err != nil || at.Place == s.d.HostID {
				return &at, err
			}
			// Once a moved orchestrator runs there no more, one here has its workers.
			if parent.Kind == domain.KindOrchestrator && (orchestrator == "" || orchestratorAt(elsewhere, &at) != nil) {
				return &at, nil
			}
		}
	}
	if rec.CloudOrigin != nil && rec.CloudOrigin.SessionID != "" {
		return &domain.SessionRef{Place: domain.PlaceCloud, SessionID: rec.CloudOrigin.SessionID}, nil
	}
	stayed, err := s.d.Store.SessionParentElsewhere(ctx, rec.ID)
	if err != nil {
		return nil, err
	}
	switch {
	case rec.StartedByUser, orchestratorAt(elsewhere, stayed) != nil:
		return stayed, nil
	case orchestrator != "":
		return &domain.SessionRef{Place: s.d.HostID, SessionID: string(orchestrator)}, nil
	case stayed != nil:
		return stayed, nil
	}
	return s.orchestratorMovedTo(ctx, rec.ProjectID)
}

// orchestratorMovedTo is where the project's latest orchestrator here went in
// AO Cloud, nil when it did not. It still hears of the workers here.
func (s *Service) orchestratorMovedTo(ctx context.Context, project domain.ProjectID) (*domain.SessionRef, error) {
	latest, found, err := s.d.Store.LatestOrchestrator(ctx, project)
	if err != nil || !found || latest.MovedTo == nil {
		return nil, err
	}
	return &domain.SessionRef{Place: domain.PlaceCloud, SessionID: latest.MovedTo.SessionID}, nil
}

// OrchestratorNow is where an orchestrator that moved from here to AO Cloud
// runs now, nil once the list from there shows that it ended. It may have moved
// on to another computer. Until the project synced after the move, and when it
// is not linked, it counts as running where it went.
func (s *Service) OrchestratorNow(ctx context.Context, project domain.ProjectID, move domain.SessionMove) (*domain.SessionRef, error) {
	at := &domain.SessionRef{Place: domain.PlaceCloud, SessionID: move.SessionID}
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return nil, err
	}
	i := slices.IndexFunc(links, func(link domain.ProjectLink) bool { return link.ProjectID == project })
	if i < 0 || !links[i].SyncedAt.After(move.At) {
		return at, nil
	}
	cards, err := s.d.Store.RemoteSessionCards(ctx, project)
	if err != nil || orchestratorAt(cards, at) != nil {
		return at, err
	}
	for _, card := range cards {
		if card.Kind == domain.KindOrchestrator && !card.Ended {
			return &domain.SessionRef{Place: card.Place, SessionID: card.ID}, nil
		}
	}
	return nil, nil
}

// RunsElsewhere reports whether another place runs the orchestrator of a project here.
func (s *Service) RunsElsewhere(ctx context.Context, project domain.ProjectID) (bool, error) {
	cards, err := s.d.Store.RemoteSessionCards(ctx, project)
	return slices.ContainsFunc(cards, func(card domain.SessionCard) bool {
		return card.Kind == domain.KindOrchestrator && !card.Ended
	}), err
}

// orchestratorAt is the running orchestrator that hears of the sessions of
// parent, nil when parent is in no other place or none runs there. A computer
// gives a session's reports to whichever orchestrator its project has; Cloud
// only to the parent itself.
func orchestratorAt(elsewhere []domain.SessionCard, parent *domain.SessionRef) *domain.SessionCard {
	if parent == nil {
		return nil
	}
	for i, card := range elsewhere {
		if card.Kind == domain.KindOrchestrator && !card.Ended && card.Place == parent.Place &&
			(card.Place != domain.PlaceCloud || card.ID == parent.SessionID) {
			return &elsewhere[i]
		}
	}
	return nil
}

// OrchestratorElsewhere returns the orchestrator that a worker here reports to
// when that runs in another place, else nil. None here hears of the worker then.
func (s *Service) OrchestratorElsewhere(ctx context.Context, worker domain.SessionRecord) (*domain.RemoteSession, error) {
	if worker.Kind != domain.KindWorker {
		return nil, nil
	}
	parent, err := s.parent(ctx, worker, "", nil)
	if err != nil {
		return nil, err
	}
	return s.OrchestratorOf(ctx, worker.ProjectID, parent)
}

// OrchestratorOf returns the orchestrator in another place that hears of the
// sessions of parent, nil when there is none.
func (s *Service) OrchestratorOf(ctx context.Context, project domain.ProjectID, parent *domain.SessionRef) (*domain.RemoteSession, error) {
	if parent == nil || parent.Place == s.d.HostID {
		return nil, nil
	}
	sessions, err := s.RemoteSessions(ctx, project)
	if err != nil {
		return nil, err
	}
	for i, session := range sessions {
		if orchestratorAt([]domain.SessionCard{session.SessionCard}, parent) != nil {
			return &sessions[i], nil
		}
	}
	return nil, nil
}

// OrchestratorAddress is what `ao send --session` takes to reach the
// orchestrator in another place that a worker here reports to, or empty.
func (s *Service) OrchestratorAddress(ctx context.Context, worker domain.SessionRecord) (string, error) {
	orchestrator, err := s.OrchestratorElsewhere(ctx, worker)
	if err != nil || orchestrator == nil {
		return "", err
	}
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return "", err
	}
	at := remoteSession{card: orchestrator.SessionCard}
	for _, link := range links {
		if link.ProjectID == worker.ProjectID {
			at.link = link
		}
	}
	return shellQuote(at.card.ID) + " --place " + shellQuote(flagValue(at)), nil
}

// LeftElsewhere says that the reports of a worker here are not for the
// orchestrator here: one in another place hears them, or none runs on either
// side and the worker's card still names one there.
func (s *Service) LeftElsewhere(ctx context.Context, worker domain.SessionRecord) (bool, error) {
	if orchestrator, err := s.OrchestratorElsewhere(ctx, worker); err != nil || orchestrator != nil {
		return orchestrator != nil, err
	}
	if here, err := s.orchestratorHere(ctx, worker.ProjectID); err != nil || here != "" {
		return false, err
	}
	parent, err := s.ParentForMove(ctx, worker.ID)
	return parent != nil && parent.Place != s.d.HostID, err
}

func (s *Service) orchestratorHere(ctx context.Context, project domain.ProjectID) (id domain.SessionID, err error) {
	sessions, err := s.d.Store.ListSessions(ctx, project)
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && !rec.IsTerminated && rec.MovedTo == nil {
			id = rec.ID
		}
	}
	return id, err
}

// ParentForMove is the session that a worker of a linked project keeps
// reporting to after it moved to another place, nil when there is none.
func (s *Service) ParentForMove(ctx context.Context, id domain.SessionID) (*domain.SessionRef, error) {
	rec, found, err := s.d.Store.GetSession(ctx, id)
	if err != nil || !found || rec.Kind != domain.KindWorker {
		return nil, err
	}
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil || !slices.ContainsFunc(links, func(link domain.ProjectLink) bool { return link.ProjectID == rec.ProjectID }) {
		return nil, err
	}
	orchestrator, err := s.orchestratorHere(ctx, rec.ProjectID)
	if err != nil {
		return nil, err
	}
	elsewhere, err := s.d.Store.RemoteSessionCards(ctx, rec.ProjectID)
	if err != nil {
		return nil, err
	}
	return s.parent(ctx, rec, orchestrator, elsewhere)
}

// MovedHere records the session that one which moved here still reports to.
func (s *Service) MovedHere(ctx context.Context, id domain.SessionID, parent *domain.SessionRef) error {
	if parent == nil || parent.Place == s.d.HostID || !validName(parent.Place) || !validName(parent.SessionID) {
		return nil
	}
	return s.d.Store.SetSessionParentElsewhere(ctx, id, *parent)
}

// StartedElsewhere records a session in another place that was started for the
// project's orchestrator here. It reports here until its card names another
// parent.
func (s *Service) StartedElsewhere(ctx context.Context, project domain.ProjectID, session domain.SessionRef) error {
	if session.Place == s.d.HostID || !validName(session.Place) || !validName(session.SessionID) {
		return apierr.Invalid("INVALID_WORKER", "place must be cloud or another computer's hostId, and sessionId a session there", nil)
	}
	if found, err := s.hasProject(ctx, project); err != nil {
		return err
	} else if !found {
		return apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if err := s.d.Store.AddWorkerElsewhere(ctx, project, session, s.d.Now()); err != nil {
		return err
	}
	if s.onCards != nil {
		s.onCards()
	}
	return nil
}

// ParentInCloud is the session that a Cloud session of the project reports to, or nil.
func (s *Service) ParentInCloud(ctx context.Context, project domain.ProjectID, cloudSession string) (*domain.SessionRef, error) {
	cards, err := s.d.Store.RemoteSessionCards(ctx, project)
	if err != nil {
		return nil, err
	}
	for _, card := range cards {
		if card.Place == domain.PlaceCloud && card.ID == cloudSession {
			return card.Parent, nil
		}
	}
	return nil, nil
}

// orchestrates reports a parent that is this project's orchestrator here, or
// one of its workers.
func (s *Service) orchestrates(ctx context.Context, project domain.ProjectID, parent domain.SessionRef) (bool, error) {
	if parent.Place != s.d.HostID {
		return false, nil
	}
	rec, found, err := s.d.Store.GetSession(ctx, domain.SessionID(parent.SessionID))
	if err != nil || !found || rec.ProjectID != project {
		return false, err
	}
	return rec.Kind == domain.KindOrchestrator || (rec.Kind == domain.KindWorker && !rec.StartedByUser), nil
}

// movedAway holds where the workers of the project's orchestrator here went.
func (s *Service) movedAway(ctx context.Context, project domain.ProjectID) (map[domain.SessionRef]bool, error) {
	toComputers, err := s.d.Store.ListMovedSessionIDs(ctx)
	if err != nil {
		return nil, err
	}
	sessions, err := s.d.Store.ListSessions(ctx, project)
	if err != nil {
		return nil, err
	}
	out := map[domain.SessionRef]bool{}
	for _, rec := range sessions {
		if rec.Kind != domain.KindWorker || rec.StartedByUser || rec.CloudOrigin != nil || (rec.MovedTo == nil && !toComputers[rec.ID]) {
			continue
		}
		at, err := s.whereNow(ctx, rec)
		if err != nil {
			return nil, err
		}
		out[at] = true
	}
	return out, nil
}

func (s *Service) places(link domain.ProjectLink) []Place {
	fresh := func(at *time.Time) bool {
		return at != nil && s.d.Now().Sub(*at) < quietAfter*link.SyncAfter
	}
	out := make([]Place, 0, 1+len(link.Computers))
	out = append(out, Place{Place: domain.PlaceCloud, Name: cloudName, SyncedAt: &link.SyncedAt, Reachable: fresh(&link.SyncedAt)})
	for _, computer := range link.Computers {
		out = append(out, Place{
			Place: computer.HostID, Name: placeName(computer.HostID, link.Computers), LocalProjectID: computer.LocalProjectID,
			SyncedAt: computer.LastSyncedAt, Reachable: fresh(computer.LastSyncedAt),
		})
	}
	return out
}
