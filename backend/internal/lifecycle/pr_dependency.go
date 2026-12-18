package lifecycle

import (
	"context"
	"fmt"
	"slices"
	"sort"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// prDeps are the PRs one open PR waits on: those still open, and those that
// merged since.
type prDeps struct {
	number  int
	session domain.SessionID
	open    []domain.PRDependency
	merged  []domain.PullRequest
}

// prDetailsReader is the store capability that reads a PR's body.
type prDetailsReader interface {
	GetPRDetails(ctx context.Context, prURL string) (domain.PullRequestDetails, bool, error)
}

// waitingOnDependency is what a dependency's notice key records while the
// dependency is open, so its merge is news only for a PR AO saw wait on it.
const waitingOnDependency = "waiting"

func dependencyKey(prURL, depURL string) string { return "dependency:" + prURL + ":" + depURL }

// prDependencies reads, per open PR, the PRs and sessions it waits on: the
// PRs its body names ("Depends on #N") in the same repository, and the PRs and
// live sessions its session declared (SetBlockers). Only PRs AO tracks count: an
// untracked number has no state to wait on. A PR it is stacked on is not one:
// the stack already says it waits on it, and its conflict with the parent's
// branch is its own to fix. A dependency waiting on another open PR says so;
// otherwise it says what it waits on itself.
func (m *Manager) prDependencies(ctx context.Context, all []domain.PullRequest, live map[domain.SessionID]bool) (map[string]prDeps, error) {
	details, _ := m.store.(prDetailsReader)
	var errs []error
	out := map[string]prDeps{}
	branches := map[string]domain.PullRequest{}
	for _, pr := range all {
		if !pr.Merged && !pr.Closed && pr.StackableHead() {
			branches[pr.Host+"/"+pr.Repo+":"+pr.SourceBranch] = pr
		}
	}
	for _, pr := range all {
		if pr.Merged || pr.Closed {
			continue
		}
		stack := stackedOn(pr, branches)
		body := ""
		if details != nil {
			d, found, err := details.GetPRDetails(ctx, pr.URL)
			if err != nil {
				errs = append(errs, err)
			} else if found {
				body = d.Description
			}
		}
		var urls []string
		for _, n := range domain.PRDependencies(body, pr.Number) {
			if url := domain.SiblingPRURL(pr.URL, n); url != "" {
				urls = append(urls, url)
			}
		}
		declared := m.DeclaredBlockers(pr.SessionID)
		for _, link := range declared {
			if link.URL != "" && link.URL != pr.URL && !slices.Contains(urls, link.URL) {
				urls = append(urls, link.URL)
			}
		}
		deps := prDeps{number: pr.Number, session: pr.SessionID}
		for _, url := range urls {
			dep, found, err := m.store.GetPR(ctx, url)
			switch {
			case err != nil:
				errs = append(errs, err)
			case !found || dep.Closed && !dep.Merged || stack[dep.URL]:
			case dep.Merged:
				deps.merged = append(deps.merged, dep)
			default:
				deps.open = append(deps.open, domain.PRDependency{Number: dep.Number, URL: dep.URL, SessionID: dep.SessionID, Blocker: dependencyBlocker(dep)})
			}
		}
		for _, link := range declared {
			if link.URL == "" && live[link.Session] {
				deps.open = append(deps.open, domain.PRDependency{SessionID: link.Session})
			}
		}
		if len(deps.open)+len(deps.merged) > 0 {
			out[pr.URL] = deps
		}
	}
	for url, deps := range out {
		for i, dep := range deps.open {
			if theirs := out[dep.URL].open; dep.URL != "" && len(theirs) > 0 {
				deps.open[i].Blocker = "waits on " + dependencyName(theirs[0])
			}
		}
		out[url] = deps
	}
	if len(errs) > 0 {
		return out, errors.Errorf("sweep pr follow-ups: read pr dependencies: %w", errors.Join(errs...))
	}
	return out, nil
}

// dependencyName is "#N" for a PR, and the session's id for a session.
func dependencyName(dep domain.PRDependency) string {
	if dep.Number == 0 {
		return string(dep.SessionID)
	}
	return fmt.Sprintf("#%d", dep.Number)
}

// stackedOn are the URLs of the open PRs pr is stacked on: the one whose
// branch it targets, that one's parent, and so on.
func stackedOn(pr domain.PullRequest, branches map[string]domain.PullRequest) map[string]bool {
	out := map[string]bool{}
	for pr.TargetBranch != "" {
		parent, ok := branches[pr.Host+"/"+pr.Repo+":"+pr.TargetBranch]
		if !ok || out[parent.URL] || parent.URL == pr.URL {
			break
		}
		out[parent.URL] = true
		pr = parent
	}
	return out
}

// dependencyBlocker says what an open PR another waits on waits on itself,
// to follow "which": "needs your approval" when nothing else holds it.
func dependencyBlocker(dep domain.PullRequest) string {
	switch {
	case dep.Draft:
		return "is still a draft"
	case dep.Mergeability == domain.MergeConflicting:
		return "has merge conflicts"
	case dep.CI == domain.CIFailing:
		return "fails CI"
	case dep.CI == domain.CIPending:
		return "is waiting on CI"
	case dep.Review == domain.ReviewChangesRequest:
		return "has changes requested"
	case dep.Review == domain.ReviewApproved:
		return "is approved, waiting to be merged"
	default:
		return "needs your approval"
	}
}

// dependencyNews records the open PRs pr waits on, and returns the one-time
// notice for each it was seen waiting on that has merged since: rebase onto
// the base branch, which now carries it.
func (m *Manager) dependencyNews(ctx context.Context, pr domain.PullRequest, deps prDeps) ([]conflictToRaise, error) {
	if err := m.recordWaiting(ctx, pr.URL, deps.open); err != nil {
		return nil, err
	}
	var news []conflictToRaise
	for _, dep := range deps.merged {
		key := dependencyKey(pr.URL, dep.URL)
		if m.seenSig(key) != waitingOnDependency {
			continue
		}
		ident := prIdentity(ports.PRObservation{URL: pr.URL, Number: pr.Number, Title: pr.Title, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch})
		branch := domain.SanitizeControlChars(dep.TargetBranch)
		msg := fmt.Sprintf("#%d, which %s waits on, merged into %s. Rebase onto %s (dropping any local merge of #%d), then push.",
			dep.Number, ident, branch, branch, dep.Number)
		if dep.TargetBranch != pr.TargetBranch {
			// Merged elsewhere: this PR's base does not carry it, so rebasing
			// onto that branch, or dropping a local merge of it, is not the fix.
			msg = fmt.Sprintf("#%d, which %s waits on, merged into %s, which is not this PR's base (%s): %s does not carry it yet. Check what this PR still needs from it before changing anything.",
				dep.Number, ident, branch, domain.SanitizeControlChars(pr.TargetBranch), domain.SanitizeControlChars(pr.TargetBranch))
		}
		if pr.URL != "" {
			msg += "\nPR: " + domain.SanitizeControlChars(pr.URL)
		}
		news = append(news, conflictToRaise{prURL: pr.URL, head: pr.HeadSHA, key: key, sig: "merged", msg: msg})
	}
	return news, nil
}

// recordWaiting marks each open dependency as one pr is seen waiting on,
// written once.
func (m *Manager) recordWaiting(ctx context.Context, prURL string, open []domain.PRDependency) error {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	changed := false
	for _, dep := range open {
		key := dependencyKey(prURL, dep.URL)
		if m.react.seen[key] != waitingOnDependency {
			m.react.seen[key] = waitingOnDependency
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return m.persistPRSignaturesLocked(ctx, prURL)
}

// planDependencies puts on each PR's plan the open PRs it waits on, and on
// each of those the PRs waiting on it.
func planDependencies(plans map[string]domain.FollowUpPlan, deps map[string]prDeps) {
	for url, d := range deps {
		if len(d.open) == 0 {
			continue
		}
		plan := plans[url]
		plan.WaitingOn = d.open
		plans[url] = plan
		for _, dep := range d.open {
			// A session it waits on has no PR plan; the board reads that
			// relation from the declared blockers.
			if dep.URL == "" {
				continue
			}
			blocked := plans[dep.URL]
			blocked.Blocks = append(blocked.Blocks, domain.PRRef{Number: d.number, URL: url, Session: d.session})
			sort.Slice(blocked.Blocks, func(i, j int) bool { return blocked.Blocks[i].Number < blocked.Blocks[j].Number })
			plans[dep.URL] = blocked
		}
	}
}
