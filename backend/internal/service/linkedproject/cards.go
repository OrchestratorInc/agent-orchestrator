package linkedproject

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

const (
	maxCards        = 100
	maxTitle        = 200
	maxReportText   = 1000
	maxPullRequests = 10
	maxName         = 200
	endedCardAge    = 7 * 24 * time.Hour
)

// cards describes this computer's sessions of a project for the other places:
// live ones first, then those that ended lately. Hidden sessions and sessions
// that moved away have none.
func (s *Service) cards(ctx context.Context, project domain.ProjectID) ([]domain.SessionCard, error) {
	live, ended := true, false
	running, err := s.d.Sessions.List(ctx, sessionsvc.ListFilter{ProjectID: project, Active: &live})
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(running, func(a, b domain.Session) int {
		return cmp.Or(kindOrder(a.Kind)-kindOrder(b.Kind), b.CreatedAt.Compare(a.CreatedAt), cmp.Compare(a.ID, b.ID))
	})
	past, err := s.d.Sessions.List(ctx, sessionsvc.ListFilter{ProjectID: project, Active: &ended, Limit: maxCards})
	if err != nil {
		return nil, err
	}
	since := s.d.Now().Add(-endedCardAge)
	past = slices.DeleteFunc(past, func(sess domain.Session) bool { return sess.UpdatedAt.Before(since) })

	orchestrator := domain.SessionID("")
	if len(running) > 0 && running[0].Kind == domain.KindOrchestrator {
		orchestrator = running[0].ID
	}
	elsewhere, err := s.d.Store.RemoteSessionCards(ctx, project)
	if err != nil {
		return nil, err
	}
	cards := []domain.SessionCard{}
	for _, sess := range append(running, past...) {
		if len(cards) == maxCards {
			break
		}
		at, err := s.whereNow(ctx, sess.SessionRecord)
		if err != nil {
			return nil, err
		}
		if at.Place != s.d.HostID || !shown(sess.SessionRecord) {
			continue
		}
		card, err := s.card(ctx, sess, orchestrator, elsewhere)
		if err != nil {
			return nil, err
		}
		cards = append(cards, card)
	}
	return cards, nil
}

func kindOrder(kind domain.SessionKind) int {
	if kind == domain.KindOrchestrator {
		return 0
	}
	return 1
}

// card is the only place that reads a session for the wire. orchestrator is the
// project's running one here, elsewhere what the other places run.
func (s *Service) card(ctx context.Context, sess domain.Session, orchestrator domain.SessionID, elsewhere []domain.SessionCard) (domain.SessionCard, error) {
	kind := domain.KindWorker
	if sess.Kind == domain.KindOrchestrator {
		kind = domain.KindOrchestrator
	}
	card := domain.SessionCard{
		ID:        string(sess.ID),
		Kind:      kind,
		Title:     clip(cmp.Or(sess.DisplayName, string(sess.ID)), maxTitle),
		Harness:   string(sess.Harness),
		Status:    string(sess.Status),
		Ended:     sess.IsTerminated,
		Branch:    clip(sess.Metadata.Branch, maxName),
		Place:     s.d.HostID,
		CreatedAt: sess.CreatedAt.UTC(),
		UpdatedAt: sess.UpdatedAt.UTC(),
	}
	for _, pr := range sess.PRs[:min(len(sess.PRs), maxPullRequests)] {
		card.PullRequests = append(card.PullRequests, domain.SessionCardPullRequest{URL: pr.URL, Number: pr.Number, State: string(prState(pr))})
	}
	if kind == domain.KindWorker {
		parent, err := s.parent(ctx, sess.SessionRecord, orchestrator, elsewhere)
		if err != nil {
			return card, err
		}
		card.Parent = parent
	}
	latest := s.d.Store.LatestWorkerReport
	if orchestratorAt(elsewhere, card.Parent) != nil {
		// Its orchestrator hears of a silent stop only from this card.
		latest = s.d.Store.GetLatestReportBySession
	}
	report, found, err := latest(ctx, sess.ID)
	if err != nil {
		return card, err
	}
	if found {
		card.LastReport = &domain.SessionCardReport{
			ID: report.ID, State: string(report.State), At: report.CreatedAt.UTC(),
			Text: clip(cmp.Or(report.Note, report.Message), maxReportText),
		}
	}
	return card, nil
}

func prState(pr domain.PRFacts) domain.PRState {
	switch {
	case pr.Merged:
		return domain.PRStateMerged
	case pr.Closed:
		return domain.PRStateClosed
	case pr.Draft:
		return domain.PRStateDraft
	default:
		return domain.PRStateOpen
	}
}

// whereNow is the place a session of this computer runs in, following a move.
func (s *Service) whereNow(ctx context.Context, rec domain.SessionRecord) (domain.SessionRef, error) {
	if rec.MovedTo != nil && rec.MovedTo.SessionID != "" {
		return domain.SessionRef{Place: domain.PlaceCloud, SessionID: rec.MovedTo.SessionID}, nil
	}
	moved, found, err := s.d.Store.SessionMovedTo(ctx, rec.ID)
	if err != nil {
		return domain.SessionRef{}, err
	}
	if found && moved.SessionID != "" {
		return domain.SessionRef{Place: moved.HostID, SessionID: string(moved.SessionID)}, nil
	}
	return domain.SessionRef{Place: s.d.HostID, SessionID: string(rec.ID)}, nil
}

// cardsHash is a list's content without updatedAt, which moves with every
// activity and shows nothing new.
func cardsHash(cards []domain.SessionCard) string {
	bare := slices.Clone(cards)
	for i := range bare {
		bare[i].UpdatedAt = time.Time{}
	}
	body, _ := json.Marshal(bare)
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// fit returns the cards from the front that take at most room bytes.
func fit(cards []domain.SessionCard, room int) ([]domain.SessionCard, int) {
	size := len(`"sessions":[],`)
	for i, card := range cards {
		body, _ := json.Marshal(card)
		if size+len(body)+1 > room {
			return cards[:i:i], size
		}
		size += len(body) + 1
	}
	return cards, size
}

func clip(text string, limit int) string {
	if runes := []rune(text); len(runes) > limit {
		return string(runes[:limit-1]) + "…"
	}
	return text
}

// receivedCards is a list from AO Cloud as this computer keeps it. Its text
// came from other computers, so it is cut to size and holds no control
// characters. Nil stays nil: the stored list is current.
func (s *Service) receivedCards(cards []domain.SessionCard) []domain.SessionCard {
	if cards == nil {
		return nil
	}
	out := make([]domain.SessionCard, 0, len(cards))
	for _, card := range cards {
		if !validName(card.ID) || !validName(card.Place) || card.Place == s.d.HostID {
			continue
		}
		card.Kind = domain.SessionKind(received(string(card.Kind), maxName))
		if card.Parent != nil && (!validName(card.Parent.Place) || !validName(card.Parent.SessionID)) {
			card.Parent = nil
		}
		card.Title = received(card.Title, maxTitle)
		card.Harness = received(card.Harness, maxName)
		card.Status = received(card.Status, maxName)
		card.Branch = received(card.Branch, maxName)
		var prs []domain.SessionCardPullRequest
		for _, pr := range card.PullRequests {
			if webLink(pr.URL) && len(prs) < maxPullRequests {
				pr.State = received(pr.State, maxName)
				prs = append(prs, pr)
			}
		}
		card.PullRequests = prs
		if card.LastReport != nil {
			card.LastReport.ID = received(card.LastReport.ID, maxName)
			card.LastReport.State = received(card.LastReport.State, maxName)
			card.LastReport.Text = clip(domain.SanitizeControlChars(card.LastReport.Text), maxReportText)
		}
		out = append(out, card)
	}
	return out
}

// webLink reports a link that is safe to show and to open.
func webLink(link string) bool {
	parsed, err := url.Parse(link)
	return err == nil && (parsed.Scheme == "https" || parsed.Scheme == "http") && parsed.Host != "" && received(link, 2048) == link
}

func validName(id string) bool { return id != "" && received(id, maxName) == id }

func receivedComputers(computers []domain.ProjectComputer) []domain.ProjectComputer {
	out := make([]domain.ProjectComputer, 0, len(computers))
	for _, computer := range computers {
		if !validName(computer.HostID) {
			continue
		}
		computer.Label = received(computer.Label, maxName)
		computer.LocalProjectID = received(computer.LocalProjectID, maxName)
		out = append(out, computer)
	}
	return out
}

func received(text string, limit int) string {
	return domain.CapSingleLine(domain.SanitizeControlChars(text), limit)
}
