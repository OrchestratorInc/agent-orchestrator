package linkedproject

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// sentReports are the latest reports of a project's sessions here that AO Cloud
// has, by session.
type sentReports map[string]sentReport

type sentReport struct {
	id string
	// before holds when each computer had last synced as AO Cloud got the report.
	before map[string]time.Time
}

func (s *Service) nowSent(project domain.ProjectID, cards []domain.SessionCard, computers []domain.ProjectComputer) sentReports {
	before := map[string]time.Time{}
	for _, computer := range computers {
		if computer.LastSyncedAt != nil {
			before[computer.HostID] = *computer.LastSyncedAt
		}
	}
	var known sentReports
	if all := s.sent.Load(); all != nil {
		known = (*all)[project]
	}
	out := sentReports{}
	for _, card := range cards {
		if card.LastReport == nil {
			continue
		}
		if last, ok := known[card.ID]; ok && last.id == card.LastReport.ID {
			out[card.ID] = last
		} else {
			out[card.ID] = sentReport{id: card.LastReport.ID, before: before}
		}
	}
	return out
}

// ReportFetched says that place has the latest report of a session here: a card
// holds one, so a new one takes the place of a report nobody fetched. Only the
// times AO Cloud gives are compared.
func (s *Service) ReportFetched(ctx context.Context, session domain.SessionRecord, report, place string) (bool, error) {
	all := s.sent.Load()
	if all == nil {
		return false, nil
	}
	sent, ok := (*all)[session.ProjectID][string(session.ID)]
	if has := ok && strings.TrimSuffix(sent.id, unheardSuffix) == report; !has || place == domain.PlaceCloud {
		return has, nil
	}
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return false, err
	}
	for _, link := range links {
		if link.ProjectID != session.ProjectID {
			continue
		}
		for _, computer := range link.Computers {
			if computer.HostID == place && computer.LastSyncedAt != nil {
				return computer.LastSyncedAt.After(sent.before[place]), nil
			}
		}
	}
	return false, nil
}
