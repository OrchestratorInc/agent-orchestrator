package lifecycle

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A PR whose CI fails only on checks its base branch's current head fails too
// did not break them, and rebasing onto that base cannot fix them: AO does not
// nudge or follow up its agent about them, and the board says the base fails
// too. Once the base passes the check again, the agent is told once to rebase
// onto it, with a fresh follow-up budget (see SweepPRFollowUps).

// baseCheckReader reads a branch's checks and the tests a failed run names.
type baseCheckReader interface {
	BranchChecks(ctx context.Context, obs ports.SCMObservation, branch string) (ports.SCMBranchCheckSet, error)
	CheckRunFailures(ctx context.Context, obs ports.SCMObservation, runID string) ([]string, error)
}

// baseChecksTTL is how long a branch's checks are reused: the base's CI may
// still be running the first time they are read. A var so tests can change it.
var baseChecksTTL = 5 * time.Minute

type baseChecks struct {
	mu       sync.Mutex
	reader   baseCheckReader
	branches map[string]branchChecksRead
	// runs caches each finished run's failing tests, which never change.
	runs map[string][]string
}

type branchChecksRead struct {
	set ports.SCMBranchCheckSet
	at  time.Time
}

// checksLister is the store capability a PR's checks are read through.
type checksLister interface {
	ListChecks(ctx context.Context, prURL string) ([]domain.PullRequestCheck, error)
}

func prObservation(pr domain.PullRequest) ports.SCMObservation {
	return ports.SCMObservation{Provider: pr.Provider, Host: pr.Host, Repo: pr.Repo, PR: ports.SCMPRObservation{URL: pr.URL, Number: pr.Number}}
}

// inheritedFailure reports pr's CI failure as its base branch's: every check
// failing on pr's head fails on the base branch's current head too, with the
// same failing tests where both runs name theirs. It also returns the base's
// checks it read. A read that fails leaves the failure the PR's.
func (m *Manager) inheritedFailure(ctx context.Context, pr domain.PullRequest) (domain.BaseFailure, ports.SCMBranchCheckSet, bool) {
	m.base.mu.Lock()
	reader := m.base.reader
	m.base.mu.Unlock()
	lister, ok := m.store.(checksLister)
	if reader == nil || !ok || pr.CI != domain.CIFailing || pr.TargetBranch == "" || pr.HeadSHA == "" {
		return domain.BaseFailure{}, ports.SCMBranchCheckSet{}, false
	}
	checks, err := lister.ListChecks(ctx, pr.URL)
	if err != nil {
		return domain.BaseFailure{}, ports.SCMBranchCheckSet{}, false
	}
	var failing []domain.PullRequestCheck
	for _, check := range checks {
		if check.CommitHash == pr.HeadSHA && check.Status == domain.PRCheckFailed {
			failing = append(failing, check)
		}
	}
	base, ok := m.branchChecks(ctx, reader, pr)
	if !ok || len(failing) == 0 {
		return domain.BaseFailure{}, base, false
	}
	failure := domain.BaseFailure{Branch: pr.TargetBranch, BaseHead: base.HeadSHA}
	for _, check := range failing {
		baseCheck, found := findBranchCheck(base, check.Name)
		if !found || !baseCheck.Failed {
			return domain.BaseFailure{}, base, false
		}
		prTests := m.runFailures(ctx, reader, pr, check.Details)
		baseTests := m.runFailures(ctx, reader, pr, baseCheck.RunID)
		if len(prTests) > 0 && len(baseTests) > 0 && !subsetOf(prTests, baseTests) {
			return domain.BaseFailure{}, base, false
		}
		if failure.Check == "" {
			failure.Check = check.Name
			if len(prTests) > 0 {
				failure.Test = prTests[0]
			} else if len(baseTests) > 0 {
				failure.Test = baseTests[0]
			}
		}
	}
	return failure, base, true
}

func findBranchCheck(set ports.SCMBranchCheckSet, name string) (ports.SCMBranchCheck, bool) {
	for _, check := range set.Checks {
		if check.Name == name {
			return check, true
		}
	}
	return ports.SCMBranchCheck{}, false
}

func subsetOf(items, of []string) bool {
	in := make(map[string]bool, len(of))
	for _, item := range of {
		in[item] = true
	}
	for _, item := range items {
		if !in[item] {
			return false
		}
	}
	return true
}

// branchChecks reads pr's base branch's checks, reusing a read younger than
// baseChecksTTL.
func (m *Manager) branchChecks(ctx context.Context, reader baseCheckReader, pr domain.PullRequest) (ports.SCMBranchCheckSet, bool) {
	key := strings.Join([]string{pr.Provider, pr.Host, pr.Repo, pr.TargetBranch}, "\x00")
	now := m.clock()
	m.base.mu.Lock()
	cached, ok := m.base.branches[key]
	m.base.mu.Unlock()
	if ok && now.Sub(cached.at) < baseChecksTTL {
		return cached.set, true
	}
	set, err := reader.BranchChecks(ctx, prObservation(pr), pr.TargetBranch)
	if err != nil {
		slog.Default().Debug("lifecycle: read base branch checks", "pr", pr.URL, "branch", pr.TargetBranch, "err", err)
		return ports.SCMBranchCheckSet{}, false
	}
	m.base.mu.Lock()
	if m.base.branches == nil {
		m.base.branches = map[string]branchChecksRead{}
	}
	m.base.branches[key] = branchChecksRead{set: set, at: now}
	m.base.mu.Unlock()
	return set, true
}

// runFailures reads the tests a finished run names as failing, once per run.
func (m *Manager) runFailures(ctx context.Context, reader baseCheckReader, pr domain.PullRequest, runID string) []string {
	if strings.TrimSpace(runID) == "" {
		return nil
	}
	key := pr.Host + "\x00" + pr.Repo + "\x00" + runID
	m.base.mu.Lock()
	tests, ok := m.base.runs[key]
	m.base.mu.Unlock()
	if ok {
		return tests
	}
	tests, err := reader.CheckRunFailures(ctx, prObservation(pr), runID)
	if err != nil {
		return nil
	}
	m.base.mu.Lock()
	if m.base.runs == nil {
		m.base.runs = map[string][]string{}
	}
	m.base.runs[key] = tests
	m.base.mu.Unlock()
	return tests
}

// recordInherited remembers that pr's CI key failed only because its base
// does, so the agent is told when the base passes the check again.
func (m *Manager) recordInherited(ctx context.Context, prURL, check string) error {
	key := "ci:" + prURL
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	if m.react.inherited[key] == check {
		return nil
	}
	m.react.inherited[key] = check
	return m.persistPRSignaturesLocked(ctx, prURL)
}

// inheritedCheck is the check pr's CI key was recorded failing because of its
// base, or "".
func (m *Manager) inheritedCheck(prURL string) string {
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	return m.react.inherited["ci:"+prURL]
}

// baseFixedKey is the one-time notice that a base passes a check again.
func baseFixedKey(prURL string) string { return "base-fixed:" + prURL }

// baseFixedRaise is the notice for a PR whose recorded inherited check now
// passes on its base: rebase onto it. Nil when the base still fails it.
func baseFixedRaise(pr domain.PullRequest, check string, base ports.SCMBranchCheckSet) *conflictToRaise {
	baseCheck, ok := findBranchCheck(base, check)
	if check == "" || !ok || !baseCheck.Passed {
		return nil
	}
	ident := prIdentity(ports.PRObservation{URL: pr.URL, Number: pr.Number, Title: pr.Title, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch})
	branch := domain.SanitizeControlChars(pr.TargetBranch)
	msg := fmt.Sprintf("%s fails %q only because %s did, and %s passes it again now. Rebase onto %s to pick up the fix, then push.",
		ident, domain.SanitizeControlChars(check), branch, branch, branch)
	if pr.URL != "" {
		msg += "\nPR: " + domain.SanitizeControlChars(pr.URL)
	}
	return &conflictToRaise{prURL: pr.URL, head: pr.HeadSHA, key: baseFixedKey(pr.URL), sig: pr.HeadSHA + ":" + base.HeadSHA, msg: msg}
}

// freshCIBudget starts pr's CI follow-ups and resume budget over on head,
// waiting followUpAfter from now, and drops its inherited record, once its
// agent was told the base passes again.
func (m *Manager) freshCIBudget(ctx context.Context, prURL, head string) error {
	key := "ci:" + prURL
	now := m.clock().UTC()
	m.react.mu.Lock()
	defer m.react.mu.Unlock()
	m.react.followUps[key] = domain.FollowUp{Head: head, At: now}
	delete(m.react.resumes, key)
	delete(m.react.inherited, key)
	return m.persistPRSignaturesLocked(ctx, prURL)
}

// fixingPR is the open PR that fixes failure on pr's base: the one other PR
// into the same branch whose last push was against the base's current head
// and whose same check passes, so it ran on the broken base and fixed it.
// Zero when there is none, or more than one.
func (m *Manager) fixingPR(ctx context.Context, all []domain.PullRequest, pr domain.PullRequest, failure domain.BaseFailure) int {
	lister, ok := m.store.(checksLister)
	if !ok || failure.BaseHead == "" {
		return 0
	}
	fix := 0
	for _, other := range all {
		if other.URL == pr.URL || other.Merged || other.Closed || other.Repo != pr.Repo || other.Host != pr.Host ||
			other.TargetBranch != failure.Branch || other.BaseSHA != failure.BaseHead {
			continue
		}
		checks, err := lister.ListChecks(ctx, other.URL)
		if err != nil {
			continue
		}
		for _, check := range checks {
			if check.CommitHash == other.HeadSHA && check.Name == failure.Check && check.Status == domain.PRCheckPassed {
				if fix != 0 && fix != other.Number {
					return 0
				}
				fix = other.Number
			}
		}
	}
	return fix
}
