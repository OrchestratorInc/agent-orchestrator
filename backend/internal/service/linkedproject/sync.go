package linkedproject

import (
	"context"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	maxProjects = 20
	maxHandled  = 50
	// maxRequestBytes stays under AO Cloud's 64 KiB.
	maxRequestBytes = 60 << 10
	// maxRounds bounds one sync: the first request, then one for each thing its
	// answer asked for. What is left goes with the next sync.
	maxRounds = 6
)

// sync exchanges state with AO Cloud until neither side has more to say. With
// changesOnly it asks nothing unless this computer has something new. after is
// when to ask again if nothing happens, zero when no project is linked.
func (s *Service) sync(ctx context.Context, changesOnly bool) (asked bool, after time.Duration, err error) {
	account, ready := s.d.Cloud.Account()
	if account == "" {
		return true, 0, s.dropLinks(ctx)
	}
	if !ready {
		return true, 0, nil
	}
	missing := map[domain.ProjectID]bool{}
	for round := range maxRounds {
		links, err := s.d.Store.ProjectLinks(ctx)
		if err != nil {
			return asked, 0, err
		}
		request, hashes, err := s.request(ctx, links, missing)
		if err != nil {
			return asked, 0, err
		}
		if (round > 0 || changesOnly) && !news(request) {
			break
		}
		asked = true
		answer, err := s.d.Cloud.Sync(ctx, request)
		if err != nil {
			s.linked.Store(nil)
			if errors.Is(err, ErrUnsupported) && len(links) > 0 {
				after = unsupportedRetry
			}
			return true, after, err
		}
		s.handled = s.handled[len(request.Handled):]
		if missing, err = s.apply(ctx, links, request, hashes, answer); err != nil {
			return true, 0, err
		}
		retry := s.receive(ctx, answer)
		after = 0
		if len(*s.linked.Load()) > 0 {
			after = answer.syncAfter()
			if retry > 0 {
				after = min(after, retry)
			}
		}
	}
	return asked, after, nil
}

func news(in SyncInput) bool {
	if len(in.Handled) > 0 {
		return true
	}
	for _, p := range in.Projects {
		if p.Missing || p.Sessions != nil {
			return true
		}
	}
	return false
}

// request names every link and carries the session lists that changed, as many
// as fit. hashes holds the content of each list in it.
func (s *Service) request(ctx context.Context, links []domain.ProjectLink, missing map[domain.ProjectID]bool) (in SyncInput, hashes map[domain.ProjectID]string, err error) {
	type list struct {
		link  domain.ProjectLink
		cards []domain.SessionCard
		hash  string
	}
	var changed []list
	var unchanged []domain.ProjectLink
	for _, link := range links {
		found, err := s.hasProject(ctx, link.ProjectID)
		if err != nil {
			return in, nil, err
		}
		if !found {
			missing[link.ProjectID] = true
			continue
		}
		cards, err := s.cards(ctx, link.ProjectID)
		if err != nil {
			return in, nil, err
		}
		if hash := cardsHash(cards); hash != link.SentHash {
			changed = append(changed, list{link: link, cards: cards, hash: hash})
		} else {
			unchanged = append(unchanged, link)
		}
	}
	in = SyncInput{Projects: []ProjectInput{}, Features: []string{featureOnlyIfWalled}, Handled: s.handled[:min(len(s.handled), maxHandled)]}
	for id := range missing {
		in.Projects = append(in.Projects, ProjectInput{LocalProjectID: id, Missing: true})
	}
	first := len(in.Projects)
	for _, l := range changed {
		in.Projects = append(in.Projects, projectInput(l.link))
	}
	for _, link := range unchanged {
		in.Projects = append(in.Projects, projectInput(link))
	}
	in.Projects = in.Projects[:min(len(in.Projects), maxProjects)]

	body, err := json.Marshal(in)
	if err != nil {
		return in, nil, err
	}
	room := maxRequestBytes - len(body)
	hashes = map[domain.ProjectID]string{}
	for i, l := range changed {
		if first+i >= len(in.Projects) {
			break
		}
		cards, size := fit(l.cards, room)
		if len(cards) < len(l.cards) && len(hashes) > 0 {
			continue
		}
		revision := max(l.link.SentRevision+1, s.d.Now().UnixMilli())
		if err := s.d.Store.SetProjectLinkRevision(ctx, l.link.ProjectID, revision); err != nil {
			return in, nil, err
		}
		in.Projects[first+i].Revision, in.Projects[first+i].Sessions = revision, &cards
		hashes[l.link.ProjectID] = l.hash
		room -= size
	}
	return in, hashes, nil
}

func projectInput(link domain.ProjectLink) ProjectInput {
	return ProjectInput{LocalProjectID: link.ProjectID, Revision: link.SentRevision, Have: link.Version}
}

func (s *Service) hasProject(ctx context.Context, id domain.ProjectID) (bool, error) {
	project, found, err := s.d.Store.GetProject(ctx, string(id))
	return found && project.ArchivedAt.IsZero(), err
}

// apply stores an answer and returns the projects it links that this computer
// does not have.
func (s *Service) apply(ctx context.Context, links []domain.ProjectLink, request SyncInput, hashes map[domain.ProjectID]string, answer SyncAnswer) (map[domain.ProjectID]bool, error) {
	known := make(map[domain.ProjectID]domain.ProjectLink, len(links))
	for _, link := range links {
		known[link.ProjectID] = link
	}
	for _, p := range request.Projects {
		if link, ok := known[p.LocalProjectID]; ok && !p.Missing {
			link.SentRevision = p.Revision
			known[p.LocalProjectID] = link
		}
	}
	now := s.d.Now().UTC()
	// Two accounts that list this computer can each have linked a project here.
	// One link counts: the one already followed, else the oldest.
	follow, behind := map[domain.ProjectID]string{}, map[domain.ProjectID]bool{}
	for _, p := range answer.Projects {
		if p.Status != linkOK {
			continue
		}
		link := known[p.LocalProjectID]
		if _, chosen := follow[p.LocalProjectID]; !chosen || p.ProjectID == link.CloudProjectID {
			follow[p.LocalProjectID] = p.ProjectID
		}
		if p.Revision != link.SentRevision {
			behind[p.LocalProjectID] = true
		}
	}
	missing, linked := map[domain.ProjectID]bool{}, map[domain.ProjectID]bool{}
	for _, p := range answer.Projects {
		if p.Status != linkOK || p.ProjectID != follow[p.LocalProjectID] {
			continue
		}
		found, err := s.hasProject(ctx, p.LocalProjectID)
		if err != nil {
			return nil, err
		}
		if !found {
			missing[p.LocalProjectID] = true
			continue
		}
		link, ok := known[p.LocalProjectID]
		if !ok || link.OrgID != p.OrgID || link.CloudProjectID != p.ProjectID {
			link = domain.ProjectLink{ProjectID: p.LocalProjectID, OrgID: p.OrgID, CloudProjectID: p.ProjectID, LinkedAt: now}
		}
		if hash, sent := hashes[p.LocalProjectID]; sent {
			link.SentHash = hash
		}
		if behind[p.LocalProjectID] {
			link.SentRevision, link.SentHash = max(link.SentRevision, p.Revision), ""
		}
		link.Computers, link.SyncedAt = receivedComputers(p.Computers), now
		link.SyncAfter = answer.syncAfter()
		if p.Sessions != nil {
			link.Version = p.Version
		}
		cards := s.receivedCards(p.Sessions)
		if err := s.markOldReports(ctx, link, cards); err != nil {
			return nil, err
		}
		if err := s.d.Store.SaveProjectLink(ctx, link, cards); err != nil {
			return nil, err
		}
		linked[p.LocalProjectID] = true
		if p.Sessions != nil && s.onCards != nil {
			s.onCards()
		}
	}
	gone := map[domain.ProjectID]bool{}
	for id := range known {
		gone[id] = !linked[id]
	}
	for _, p := range answer.Projects {
		if gone[p.LocalProjectID] && p.Status != linkOK && p.Status != linkGone {
			gone[p.LocalProjectID], linked[p.LocalProjectID] = false, true
		}
	}
	for id := range gone {
		if gone[id] {
			if err := s.d.Store.DeleteProjectLink(ctx, id); err != nil {
				return nil, err
			}
		}
	}
	s.linked.Store(&linked)
	return missing, nil
}

// dropLinks forgets every link: without an account AO Cloud lists no computer
// here, so it holds none either.
func (s *Service) dropLinks(ctx context.Context) error {
	s.linked.Store(nil)
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return err
	}
	for _, link := range links {
		if err := s.d.Store.DeleteProjectLink(ctx, link.ProjectID); err != nil {
			return err
		}
	}
	return nil
}
