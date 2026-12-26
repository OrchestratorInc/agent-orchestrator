package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
)

// baseFailureNotices are the base failures each project's orchestrator was
// told hold its PRs, by project, repository, branch, check and base head. In
// memory only: after a restart a failure still holding PRs is told again.
type baseFailureNotices struct {
	sync.Mutex
	sent map[string]bool
}

// noticeBaseFailures tells a project's orchestrator, once per failing check
// on a base branch's head, that it holds the project's PRs and no open PR
// fixes it, so someone fixes the base instead of every PR's agent waiting.
// A send that does not go through is tried again on the next pass.
func (m *Manager) noticeBaseFailures(ctx context.Context, recs []domain.SessionRecord, all []domain.PullRequest, plans map[string]domain.FollowUpPlan) {
	bySession := make(map[domain.SessionID]domain.SessionRecord, len(recs))
	for _, rec := range recs {
		bySession[rec.ID] = rec
	}
	type hold struct {
		project domain.ProjectID
		repo    string
		failure domain.BaseFailure
		prs     []domain.PullRequest
	}
	holds := map[string]*hold{}
	for _, pr := range all {
		f := plans[pr.URL].BaseFailure
		if f.Check == "" || f.Pending || f.FixPR > 0 {
			continue
		}
		project := bySession[pr.SessionID].ProjectID
		key := strings.Join([]string{string(project), pr.Host, pr.Repo, f.Branch, f.Check, f.BaseHead}, "|")
		if holds[key] == nil {
			holds[key] = &hold{project: project, repo: pr.Host + "/" + pr.Repo, failure: f}
		}
		holds[key].prs = append(holds[key].prs, pr)
	}
	m.baseNotices.Lock()
	defer m.baseNotices.Unlock()
	for key := range m.baseNotices.sent {
		// A failure fixed, or no longer holding anything, may be told again
		// if it comes back.
		if holds[key] == nil {
			delete(m.baseNotices.sent, key)
		}
	}
	keys := make([]string, 0, len(holds))
	for key := range holds {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	for _, key := range keys {
		h := holds[key]
		if m.baseNotices.sent[key] {
			continue
		}
		var project []domain.SessionRecord
		for _, rec := range recs {
			if rec.ProjectID == h.project {
				project = append(project, rec)
			}
		}
		orchestrator, ok := newestOrchestrator(project)
		if !ok {
			continue
		}
		outcome, err := m.guard.NudgeCoordination(ctx, orchestrator.ID, baseFailureMessage(h.repo, h.failure, h.prs), nil)
		if err != nil || outcome != sessionguard.Sent {
			continue
		}
		if m.baseNotices.sent == nil {
			m.baseNotices.sent = map[string]bool{}
		}
		m.baseNotices.sent[key] = true
		slog.Default().Info("lifecycle: told the orchestrator a base failure holds PRs",
			"orchestrator", orchestrator.ID, "repo", h.repo, "base", h.failure.Branch, "baseHead", h.failure.BaseHead, "check", h.failure.Check, "prs", len(h.prs))
	}
}

// newestOrchestrator is the project's newest orchestrator whose agent runs.
func newestOrchestrator(recs []domain.SessionRecord) (domain.SessionRecord, bool) {
	var selected domain.SessionRecord
	for _, rec := range recs {
		if rec.Kind != domain.KindOrchestrator || rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
			continue
		}
		if selected.ID == "" || rec.CreatedAt.After(selected.CreatedAt) {
			selected = rec
		}
	}
	return selected, selected.ID != ""
}

func baseFailureMessage(repo string, f domain.BaseFailure, prs []domain.PullRequest) string {
	slices.SortFunc(prs, func(a, b domain.PullRequest) int { return a.Number - b.Number })
	held := make([]string, len(prs))
	for i, pr := range prs {
		held[i] = fmt.Sprintf("#%d (%s)", pr.Number, pr.SessionID)
	}
	what := f.Check
	if f.Test != "" {
		what += ", test " + f.Test
	}
	run := ""
	if f.URL != "" {
		run = "\nFailing run: " + f.URL
	}
	head := f.BaseHead
	if len(head) > 10 {
		head = head[:10]
	}
	return fmt.Sprintf("Base CI is failing: %s fails on %s's head %s in %s, and holds %d PR(s): %s. "+
		"No open PR fixes it yet, so their agents are not asked to fix it.%s\n\n"+
		"Find out why it fails on %s, and have a worker fix it there (start one if nobody owns it). "+
		"Once a PR that fixes it is open, the held PRs show it; once it merges, their agents are told to rebase.",
		what, f.Branch, head, repo, len(prs), strings.Join(held, ", "), run, f.Branch)
}
