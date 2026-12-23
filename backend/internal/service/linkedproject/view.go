package linkedproject

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
func (s *Service) LinkedProjects(ctx context.Context) ([]domain.ProjectID, error) {
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]domain.ProjectID, len(links))
	for i, link := range links {
		out[i] = link.ProjectID
	}
	return out, nil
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
	var movedAway map[domain.SessionRef]bool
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
		switch {
		case card.Kind != domain.KindWorker:
		case card.Parent != nil:
			if row.ReportsHere, err = s.orchestrates(ctx, link.ProjectID, *card.Parent); err != nil {
				return nil, err
			}
		default:
			if movedAway == nil {
				if movedAway, err = s.movedAway(ctx, link.ProjectID); err != nil {
					return nil, err
				}
			}
			row.ReportsHere = movedAway[ref]
		}
		out = append(out, row)
	}
	return out, nil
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
	out := []Place{{Place: domain.PlaceCloud, Name: cloudName, SyncedAt: &link.SyncedAt, Reachable: fresh(&link.SyncedAt)}}
	for _, computer := range link.Computers {
		out = append(out, Place{
			Place: computer.HostID, Name: placeName(computer.HostID, link.Computers), LocalProjectID: computer.LocalProjectID,
			SyncedAt: computer.LastSyncedAt, Reachable: fresh(computer.LastSyncedAt),
		})
	}
	return out
}
