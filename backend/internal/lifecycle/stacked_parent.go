package lifecycle

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// parentSettle is how long after a stacked PR's parent moved to a new head AO
// waits before asking the child to rebase onto it when the parent's CI has not
// reported yet. A parent whose CI runs on its head is waited on until it ends.
const parentSettle = 10 * time.Minute

type parentHead struct {
	head string
	seen time.Time
}

// stackParents maps each open PR to the open PR whose branch it targets, among
// the PRs of live sessions: the parent it is stacked on.
func stackParents(all []domain.PullRequest) map[string]domain.PullRequest {
	branches := map[string]domain.PullRequest{}
	for _, pr := range all {
		if !pr.Merged && !pr.Closed && pr.SourceBranch != "" {
			branches[pr.Host+"/"+pr.Repo+":"+pr.SourceBranch] = pr
		}
	}
	out := map[string]domain.PullRequest{}
	for _, pr := range all {
		if pr.Merged || pr.Closed || pr.TargetBranch == "" {
			continue
		}
		if parent, ok := branches[pr.Host+"/"+pr.Repo+":"+pr.TargetBranch]; ok && parent.URL != pr.URL {
			out[pr.URL] = parent
		}
	}
	return out
}

// parentMoving says why a stacked PR's parent is still moving ("CI running",
// "just pushed"), or "" once it settled on its head: a child rebased onto a
// moving parent has to rebase again.
func (m *Manager) parentMoving(parent domain.PullRequest, now time.Time) string {
	m.stacks.Lock()
	if m.stacks.heads == nil {
		m.stacks.heads = map[string]parentHead{}
	}
	seen, ok := m.stacks.heads[parent.URL]
	if !ok || seen.head != parent.HeadSHA {
		seen = parentHead{head: parent.HeadSHA, seen: now}
		m.stacks.heads[parent.URL] = seen
	}
	m.stacks.Unlock()
	switch {
	case parent.CI == domain.CIPending:
		return "CI running"
	case parent.CI == domain.CIUnknown && now.Sub(seen.seen) < parentSettle:
		return "just pushed"
	}
	return ""
}

// recordStackParents keeps the sweep's child-to-parent map for the PR
// observer, which reacts to a conflict between passes.
func (m *Manager) recordStackParents(parents map[string]domain.PullRequest) {
	urls := make(map[string]string, len(parents))
	for child, parent := range parents {
		urls[child] = parent.URL
	}
	m.stacks.Lock()
	m.stacks.parentOf = urls
	m.stacks.Unlock()
}

// stackParentMoving reports that the PR at childURL is stacked on a parent
// still moving, read fresh: telling it to rebase now would be noise.
func (m *Manager) stackParentMoving(ctx context.Context, childURL string) bool {
	m.stacks.Lock()
	parentURL := m.stacks.parentOf[childURL]
	m.stacks.Unlock()
	if parentURL == "" {
		return false
	}
	parent, found, err := m.store.GetPR(ctx, parentURL)
	if err != nil || !found || parent.Merged || parent.Closed {
		return false
	}
	return m.parentMoving(parent, m.clock()) != ""
}

// forgetConflictRaised drops what AO recorded about telling the agent of the
// PR's merge conflict (the notice, its reminders and restarts), so once the
// parent settles it is told once more with a fresh budget, and the reminders
// sent while the parent moved count for nothing.
func (m *Manager) forgetConflictRaised(ctx context.Context, prURL string) error {
	key := mergeConflictKey(prURL)
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	_, seen := m.react.seen[key]
	_, attempted := m.react.attempts[key]
	_, followed := m.react.followUps[key]
	_, resumed := m.react.resumes[key]
	_, sent := m.react.sentAt[key]
	if !seen && !attempted && !followed && !resumed && !sent {
		return nil
	}
	delete(m.react.seen, key)
	delete(m.react.attempts, key)
	delete(m.react.followUps, key)
	delete(m.react.resumes, key)
	delete(m.react.sentAt, key)
	delete(m.react.sentHead, key)
	return m.persistPRSignaturesLocked(ctx, prURL)
}
