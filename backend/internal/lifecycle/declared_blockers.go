package lifecycle

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A session declares the PRs and sessions it waits on (ao session
// set-blockers) instead of saying so in a report's prose. The daemon keeps
// them in memory only: a restart forgets them, and a PR's or session's state
// is read again each time rather than trusted from a stored row. A blocker
// clears itself once its PR merges or closes, or its session ends.

// declaredBlockers holds, per session, the PRs (by URL and number, with the
// session that owns each) and the sessions (by id alone) it waits on.
type declaredBlockers struct {
	sync.Mutex
	bySession map[domain.SessionID][]domain.PRBlockLink
}

// SetBlockers replaces what session id waits on with prs, each a PR URL or
// "#N" (a PR in the repository of id's own PR), and sessions. Empty lists
// clear them. Only an open PR AO tracks, or a live session, can block: one
// that merged, closed or ended has nothing left to wait on. It returns the
// blockers as stored.
func (m *Manager) SetBlockers(ctx context.Context, id domain.SessionID, prs, sessions []string) ([]domain.PRBlockLink, error) {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return nil, err
	}
	if !ok || rec.IsTerminated {
		return nil, domain.InvalidBlockerError{Reason: "session " + string(id) + " is not a live session"}
	}
	own, err := m.store.ListPRsBySession(ctx, id)
	if err != nil {
		return nil, err
	}
	var out []domain.PRBlockLink
	add := func(link domain.PRBlockLink) {
		if !slices.ContainsFunc(out, func(l domain.PRBlockLink) bool {
			return link.URL != "" && l.URL == link.URL || link.URL == "" && l.URL == "" && l.Session == link.Session
		}) {
			out = append(out, link)
		}
	}
	for _, ref := range prs {
		link, err := m.resolvePRBlocker(ctx, id, own, strings.TrimSpace(ref))
		if err != nil {
			return nil, err
		}
		add(link)
	}
	for _, s := range sessions {
		other := domain.SessionID(strings.TrimSpace(s))
		if other == id {
			return nil, domain.InvalidBlockerError{Reason: "a session cannot block itself"}
		}
		blocker, ok, err := m.store.GetSession(ctx, other)
		if err != nil {
			return nil, err
		}
		if !ok || blocker.IsTerminated {
			return nil, domain.InvalidBlockerError{Reason: "session " + string(other) + " is not a live session"}
		}
		add(domain.PRBlockLink{Session: other})
	}
	m.declared.Lock()
	defer m.declared.Unlock()
	if len(out) == 0 {
		delete(m.declared.bySession, id)
		return nil, nil
	}
	if m.declared.bySession == nil {
		m.declared.bySession = map[domain.SessionID][]domain.PRBlockLink{}
	}
	m.declared.bySession[id] = out
	return slices.Clone(out), nil
}

// resolvePRBlocker reads ref, a PR URL or "#N", as an open PR AO tracks.
func (m *Manager) resolvePRBlocker(ctx context.Context, id domain.SessionID, own []domain.PullRequest, ref string) (domain.PRBlockLink, error) {
	url := ref
	if n, err := strconv.Atoi(strings.TrimPrefix(ref, "#")); err == nil {
		if len(own) == 0 {
			return domain.PRBlockLink{}, domain.InvalidBlockerError{Reason: "give " + ref + " as a URL: session " + string(id) + " has no PR to read the repository from"}
		}
		url = domain.SiblingPRURL(own[0].URL, n)
	}
	pr, ok, err := m.store.GetPR(ctx, url)
	if err != nil {
		return domain.PRBlockLink{}, err
	}
	switch {
	case url == "" || !ok:
		return domain.PRBlockLink{}, domain.InvalidBlockerError{Reason: "AO does not track PR " + ref + "; name a PR a session opened, or the session itself"}
	case pr.Merged:
		return domain.PRBlockLink{}, domain.InvalidBlockerError{Reason: "PR " + ref + " already merged"}
	case pr.Closed:
		return domain.PRBlockLink{}, domain.InvalidBlockerError{Reason: "PR " + ref + " is closed"}
	case pr.SessionID == id:
		return domain.PRBlockLink{}, domain.InvalidBlockerError{Reason: "PR " + ref + " is this session's own"}
	}
	return domain.PRBlockLink{Number: pr.Number, URL: pr.URL, Session: pr.SessionID}, nil
}

// DeclaredBlockers are the PRs and sessions session id declared it waits on.
func (m *Manager) DeclaredBlockers(id domain.SessionID) []domain.PRBlockLink {
	m.declared.Lock()
	defer m.declared.Unlock()
	return slices.Clone(m.declared.bySession[id])
}

// DeclaredBlocking are the sessions that declared they wait on session id, or
// on one of its PRs (prURLs), in the order they declared it.
func (m *Manager) DeclaredBlocking(id domain.SessionID, prURLs []string) []domain.PRBlockLink {
	m.declared.Lock()
	defer m.declared.Unlock()
	var out []domain.PRBlockLink
	for blocked, links := range m.declared.bySession {
		if blocked == id {
			continue
		}
		for _, link := range links {
			if link.URL == "" && link.Session == id || link.URL != "" && slices.Contains(prURLs, link.URL) {
				out = append(out, domain.PRBlockLink{Session: blocked})
				break
			}
		}
	}
	slices.SortFunc(out, func(a, b domain.PRBlockLink) int { return strings.Compare(string(a.Session), string(b.Session)) })
	return out
}

// pruneDeclared clears each blocker whose PR merged or closed, or whose
// session ended, and the blockers of a session that ended; it updates the
// session that owns each PR, which a claim can move. live is every session
// the sweep read that has not ended.
func (m *Manager) pruneDeclared(ctx context.Context, live map[domain.SessionID]bool) {
	m.declared.Lock()
	read := make(map[domain.SessionID][]domain.PRBlockLink, len(m.declared.bySession))
	for id, links := range m.declared.bySession {
		read[id] = slices.Clone(links)
	}
	m.declared.Unlock()
	pruned := make(map[domain.SessionID][]domain.PRBlockLink, len(read))
	for id, links := range read {
		var kept []domain.PRBlockLink
		for _, link := range links {
			if !live[id] {
				break
			}
			if link.URL == "" {
				if live[link.Session] {
					kept = append(kept, link)
				}
				continue
			}
			pr, ok, err := m.store.GetPR(ctx, link.URL)
			switch {
			case err != nil:
				// A failed read keeps it: the next pass reads again.
				kept = append(kept, link)
			case ok && !pr.Merged && !pr.Closed:
				link.Session = pr.SessionID
				kept = append(kept, link)
			}
		}
		pruned[id] = kept
	}
	m.declared.Lock()
	defer m.declared.Unlock()
	for id, kept := range pruned {
		// A set-blockers call since the read wins.
		if !slices.Equal(m.declared.bySession[id], read[id]) {
			continue
		}
		if len(kept) == 0 {
			delete(m.declared.bySession, id)
		} else {
			m.declared.bySession[id] = kept
		}
	}
}
