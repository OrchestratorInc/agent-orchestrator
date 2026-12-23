package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ProjectLinks lists the projects that AO Cloud links to a Cloud project.
func (s *Store) ProjectLinks(ctx context.Context) ([]domain.ProjectLink, error) {
	rows, err := s.qr.ListProjectLinks(ctx)
	if err != nil {
		return nil, errors.Errorf("list project links: %w", err)
	}
	out := make([]domain.ProjectLink, len(rows))
	for i, row := range rows {
		if out[i], err = projectLinkFromGen(row); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// SaveProjectLink stores AO Cloud's latest answer for a link. A link to another
// Cloud project than before replaces the old one and its cards. Nil cards keep
// the stored ones; any other list replaces them. The reports a place already
// had when it first sent its cards count as handled.
func (s *Store) SaveProjectLink(ctx context.Context, link domain.ProjectLink, cards []domain.SessionCard) error {
	computers, err := json.Marshal(link.Computers)
	if err != nil {
		return errors.Errorf("encode linked computers: %w", err)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "save project link", func(q *gen.Queries) error {
		known := map[string]bool{}
		row, err := q.GetProjectLink(ctx, link.ProjectID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil {
			old, err := projectLinkFromGen(row)
			if err != nil {
				return err
			}
			if old.OrgID != link.OrgID || old.CloudProjectID != link.CloudProjectID {
				if err := q.DeleteProjectLink(ctx, link.ProjectID); err != nil {
					return err
				}
			} else {
				known[domain.PlaceCloud] = true
				for _, computer := range old.Computers {
					known[computer.HostID] = computer.LastSyncedAt != nil
				}
			}
		}
		if err := q.UpsertProjectLink(ctx, gen.UpsertProjectLinkParams{
			ProjectID: link.ProjectID, OrgID: link.OrgID, CloudProjectID: link.CloudProjectID,
			SentRevision: link.SentRevision, SentHash: link.SentHash, Version: link.Version, Computers: string(computers),
			SyncAfterSeconds: int64(link.SyncAfter / time.Second), LinkedAt: link.LinkedAt, SyncedAt: link.SyncedAt,
		}); err != nil {
			return err
		}
		if cards == nil {
			return nil
		}
		if err := q.DeleteRemoteSessionCards(ctx, link.ProjectID); err != nil {
			return err
		}
		for i, card := range cards {
			encoded, err := json.Marshal(card)
			if err != nil {
				return errors.Errorf("encode session card: %w", err)
			}
			if err := q.InsertRemoteSessionCard(ctx, gen.InsertRemoteSessionCardParams{
				ProjectID: link.ProjectID, Place: card.Place, SessionID: card.ID, Position: int64(i), Card: string(encoded),
			}); err != nil {
				return err
			}
			if card.LastReport == nil || known[card.Place] {
				continue
			}
			if err := q.SetRemoteSessionReport(ctx, remoteReportParams(link.ProjectID, card, link.SyncedAt)); err != nil {
				return err
			}
		}
		return nil
	})
}

// SetProjectLinkRevision records the number of a session list about to be sent.
func (s *Store) SetProjectLinkRevision(ctx context.Context, project domain.ProjectID, revision int64) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.SetProjectLinkRevision(ctx, gen.SetProjectLinkRevisionParams{SentRevision: revision, ProjectID: project})
}

// DeleteProjectLink forgets a link and everything the other places sent for it.
func (s *Store) DeleteProjectLink(ctx context.Context, project domain.ProjectID) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.DeleteProjectLink(ctx, project)
}

// RemoteSessionCards lists a linked project's sessions in other places.
func (s *Store) RemoteSessionCards(ctx context.Context, project domain.ProjectID) ([]domain.SessionCard, error) {
	rows, err := s.qr.ListRemoteSessionCards(ctx, project)
	if err != nil {
		return nil, errors.Errorf("list remote sessions of %s: %w", project, err)
	}
	out := make([]domain.SessionCard, len(rows))
	for i, row := range rows {
		if err := json.Unmarshal([]byte(row), &out[i]); err != nil {
			return nil, errors.Errorf("read session card: %w", err)
		}
	}
	return out, nil
}

// HandledRemoteReports maps each remote session of a project to its last handled report.
func (s *Store) HandledRemoteReports(ctx context.Context, project domain.ProjectID) (map[domain.SessionRef]domain.HandledRemoteReport, error) {
	rows, err := s.qr.ListRemoteSessionReports(ctx, project)
	if err != nil {
		return nil, errors.Errorf("list handled remote reports of %s: %w", project, err)
	}
	out := make(map[domain.SessionRef]domain.HandledRemoteReport, len(rows))
	for _, row := range rows {
		out[domain.SessionRef{Place: row.Place, SessionID: row.SessionID}] = domain.HandledRemoteReport{
			ID: row.ReportID, State: domain.ReportState(row.State), Text: row.Text, HandledAt: row.HandledAt,
		}
	}
	return out, nil
}

// SetHandledRemoteReport records that the report on a remote session's card is
// dealt with. It does nothing once the project is no longer linked.
func (s *Store) SetHandledRemoteReport(ctx context.Context, project domain.ProjectID, card domain.SessionCard, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "set handled remote report", func(q *gen.Queries) error {
		if _, err := q.GetProjectLink(ctx, project); errors.Is(err, sql.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		return q.SetRemoteSessionReport(ctx, remoteReportParams(project, card, at))
	})
}

func remoteReportParams(project domain.ProjectID, card domain.SessionCard, at time.Time) gen.SetRemoteSessionReportParams {
	return gen.SetRemoteSessionReportParams{
		ProjectID: project, Place: card.Place, SessionID: card.ID,
		ReportID: card.LastReport.ID, State: card.LastReport.State, Text: card.LastReport.Text, HandledAt: at,
	}
}

// TakeProjectMessage claims a message from another place for delivery. When it
// was taken before, taken is false and the result says how that went.
func (s *Store) TakeProjectMessage(ctx context.Context, id string, at time.Time) (taken bool, result domain.ProjectMessageResult, reason string, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.TakeProjectMessage(ctx, gen.TakeProjectMessageParams{ID: id, ReceivedAt: at})
	if err != nil {
		return false, "", "", errors.Errorf("take project message: %w", err)
	}
	if rows == 1 {
		return true, "", "", nil
	}
	row, err := s.qw.GetProjectMessage(ctx, id)
	if err != nil {
		return false, "", "", errors.Errorf("read project message: %w", err)
	}
	return false, row.Result, row.Reason, nil
}

// SettleProjectMessage records how a taken message ended.
func (s *Store) SettleProjectMessage(ctx context.Context, id string, result domain.ProjectMessageResult, reason string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.SettleProjectMessage(ctx, gen.SettleProjectMessageParams{Result: result, Reason: reason, ID: id})
}

// ReleaseProjectMessage gives back a taken message that reached nobody.
func (s *Store) ReleaseProjectMessage(ctx context.Context, id string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.DeleteProjectMessage(ctx, id)
}

// PruneProjectMessages forgets messages AO Cloud can no longer send again.
func (s *Store) PruneProjectMessages(ctx context.Context, before time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.DeleteProjectMessagesBefore(ctx, before)
}

// LatestWorkerReport returns the newest report a session's agent made itself.
func (s *Store) LatestWorkerReport(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error) {
	row, err := s.qr.GetLatestWorkerReport(ctx, string(id))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.ReportRecord{}, false, nil
	}
	if err != nil {
		return domain.ReportRecord{}, false, errors.Errorf("latest worker report of %s: %w", id, err)
	}
	return reportFromGen(row), true, nil
}

func projectLinkFromGen(row gen.ProjectLink) (domain.ProjectLink, error) {
	link := domain.ProjectLink{
		ProjectID: row.ProjectID, OrgID: row.OrgID, CloudProjectID: row.CloudProjectID,
		SentRevision: row.SentRevision, SentHash: row.SentHash, Version: row.Version,
		SyncAfter: time.Duration(row.SyncAfterSeconds) * time.Second, LinkedAt: row.LinkedAt, SyncedAt: row.SyncedAt,
	}
	if err := json.Unmarshal([]byte(row.Computers), &link.Computers); err != nil {
		return domain.ProjectLink{}, errors.Errorf("read linked computers of %s: %w", row.ProjectID, err)
	}
	return link, nil
}
