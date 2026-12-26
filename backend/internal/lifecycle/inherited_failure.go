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

// A PR whose CI fails only on checks its base branch fails too did not break
// them, and rebasing cannot fix them: AO does not nudge or follow up its agent
// about them, and the board says the base fails too. Once the base passes the
// checks again, the agent is told once to rebase onto it, with a fresh
// follow-up budget (see SweepPRFollowUps).
//
// "The base" is the newest commit on the base branch that has finished the
// check, walking first parents back from its head: a busy base's head is
// usually still running CI, and judging by the head alone missed the moment a
// fix's run passed before the next merge landed on top of it.

// baseCheckReader reads a branch's first-parent history, a commit's checks
// and the tests a failed run names.
type baseCheckReader interface {
	BranchHistory(ctx context.Context, obs ports.SCMObservation, branch string, depth int) ([]string, error)
	CommitChecks(ctx context.Context, obs ports.SCMObservation, sha string) (ports.SCMBranchCheckSet, error)
	CheckRunFailures(ctx context.Context, obs ports.SCMObservation, runID string) ([]string, error)
}

// baseChecksTTL is how long a base branch's history, and a commit's checks
// that have not all finished, are reused. A var so tests can change it.
var baseChecksTTL = 5 * time.Minute

// baseHistoryDepth is how many first-parent commits back from a base branch's
// head AO looks for the newest finished run of a check.
const baseHistoryDepth = 10

type baseChecks struct {
	mu       sync.Mutex
	reader   baseCheckReader
	branches map[string]branchHistoryRead
	commits  map[string]commitChecksRead
	// runs caches each finished run's failing tests, which never change.
	runs map[string][]string
	// verdicts is each PR's last logged verdict, so a change is logged once.
	verdicts map[string]string
}

type branchHistoryRead struct {
	chain []string
	at    time.Time
}

type commitChecksRead struct {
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

// baseVerdict is how a PR's failing CI stands against its base branch.
type baseVerdict string

const (
	// baseOwn is the PR's to fix, or AO cannot tell.
	baseOwn baseVerdict = "own"
	// baseInherited fails the same way on the base's newest finished run.
	baseInherited baseVerdict = "inherited"
	// baseWaiting is baseInherited while newer base commits, a fix among
	// them perhaps, are still running the check.
	baseWaiting baseVerdict = "waiting on base CI"
	// baseFixedNow passes on the base's newest finished run, and failed the same
	// way on the base commit the PR was pushed against: rebasing fixes it.
	baseFixedNow baseVerdict = "fixed on base"
)

// baseRun is the newest finished run of a check on a base branch, the commit
// it ran on, and the newer commits above it whose runs have not finished.
type baseRun struct {
	ports.SCMBranchCheck
	commit string
	head   string
	above  []string
}

// judgeAgainstBase tells whether pr's failing CI is its own, its base
// branch's (or waiting on the base's CI to say), or fixed on the base since
// the PR was pushed. A read that fails leaves it the PR's own.
func (m *Manager) judgeAgainstBase(ctx context.Context, pr domain.PullRequest, all []domain.PullRequest) (baseVerdict, domain.BaseFailure) {
	reader, failing, ok := m.failingOnHead(ctx, pr)
	if !ok {
		return baseOwn, domain.BaseFailure{}
	}
	failure := domain.BaseFailure{Branch: pr.TargetBranch}
	var failed, passed int
	var newestFailing baseRun
	for _, check := range failing {
		run, ok := m.newestFinishedRun(ctx, reader, pr, check.Name)
		if !ok {
			return baseOwn, domain.BaseFailure{}
		}
		failure.BaseHead = run.head
		prTests, read := m.runFailures(ctx, reader, pr, check.Details)
		if !read {
			return baseOwn, domain.BaseFailure{}
		}
		var baseTests []string
		if run.Failed {
			baseTests, read = m.runFailures(ctx, reader, pr, run.RunID)
			if !read {
				return baseOwn, domain.BaseFailure{}
			}
			if len(prTests) > 0 && len(baseTests) > 0 && !subsetOf(prTests, baseTests) {
				return baseOwn, domain.BaseFailure{}
			}
			if failed == 0 {
				newestFailing = run
			}
			failed++
		} else {
			passed++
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
	switch {
	case failed == len(failing):
		failure.URL = newestFailing.URL
		if len(newestFailing.above) > 0 {
			failure.Pending = true
			failure.FixPR = mergedFixPR(all, pr, newestFailing.above)
			return baseWaiting, failure
		}
		return baseInherited, failure
	case passed == len(failing):
		if pr.BaseSHA == "" {
			return baseOwn, domain.BaseFailure{}
		}
		pushedOn, ok := m.commitChecks(ctx, reader, pr, pr.BaseSHA, failing[0].Name)
		if !ok {
			return baseOwn, domain.BaseFailure{}
		}
		if _, same := m.sameFailures(ctx, reader, pr, failing, pushedOn); !same {
			return baseOwn, domain.BaseFailure{}
		}
		return baseFixedNow, failure
	default:
		return baseOwn, domain.BaseFailure{}
	}
}

// newestFinishedRun walks pr's base branch from its head along first parents
// to the newest commit whose run of check has finished.
func (m *Manager) newestFinishedRun(ctx context.Context, reader baseCheckReader, pr domain.PullRequest, check string) (baseRun, bool) {
	chain, ok := m.branchHistory(ctx, reader, pr)
	if !ok || len(chain) == 0 {
		return baseRun{}, false
	}
	for i, sha := range chain {
		set, ok := m.commitChecks(ctx, reader, pr, sha, check)
		if !ok {
			return baseRun{}, false
		}
		if run, found := findBranchCheck(set, check); found && (run.Failed || run.Passed) {
			return baseRun{SCMBranchCheck: run, commit: sha, head: chain[0], above: chain[:i]}, true
		}
	}
	return baseRun{}, false
}

// branchHistory reads pr's base branch's first-parent history, reusing a
// read younger than baseChecksTTL.
func (m *Manager) branchHistory(ctx context.Context, reader baseCheckReader, pr domain.PullRequest) ([]string, bool) {
	key := strings.Join([]string{pr.Provider, pr.Host, pr.Repo, pr.TargetBranch}, "\x00")
	now := m.clock()
	m.base.mu.Lock()
	cached, ok := m.base.branches[key]
	m.base.mu.Unlock()
	if ok && now.Sub(cached.at) < baseChecksTTL {
		return cached.chain, true
	}
	chain, err := reader.BranchHistory(ctx, prObservation(pr), pr.TargetBranch, baseHistoryDepth)
	if err != nil {
		slog.Default().Debug("lifecycle: read base branch history", "pr", pr.URL, "branch", pr.TargetBranch, "err", err)
		return nil, false
	}
	m.base.mu.Lock()
	if m.base.branches == nil {
		m.base.branches = map[string]branchHistoryRead{}
	}
	m.base.branches[key] = branchHistoryRead{chain: chain, at: now}
	m.base.mu.Unlock()
	return chain, true
}

// commitChecks reads one commit's checks. A read is reused while younger
// than baseChecksTTL, and for good once need has finished on it.
func (m *Manager) commitChecks(ctx context.Context, reader baseCheckReader, pr domain.PullRequest, sha, need string) (ports.SCMBranchCheckSet, bool) {
	key := strings.Join([]string{pr.Provider, pr.Host, pr.Repo, sha}, "\x00")
	now := m.clock()
	m.base.mu.Lock()
	cached, ok := m.base.commits[key]
	m.base.mu.Unlock()
	if ok {
		run, found := findBranchCheck(cached.set, need)
		if now.Sub(cached.at) < baseChecksTTL || found && (run.Failed || run.Passed) {
			return cached.set, true
		}
	}
	set, err := reader.CommitChecks(ctx, prObservation(pr), sha)
	if err != nil {
		slog.Default().Debug("lifecycle: read a base commit's checks", "pr", pr.URL, "sha", sha, "err", err)
		return ports.SCMBranchCheckSet{}, false
	}
	m.base.mu.Lock()
	if m.base.commits == nil {
		m.base.commits = map[string]commitChecksRead{}
	}
	m.base.commits[key] = commitChecksRead{set: set, at: now}
	m.base.mu.Unlock()
	return set, true
}

// mergedFixPR is the merged PR whose merge commit is among above, the base
// commits newer than the failing one: the oldest such, the likeliest fix.
// Zero when none is.
func mergedFixPR(all []domain.PullRequest, pr domain.PullRequest, above []string) int {
	for i := len(above) - 1; i >= 0; i-- {
		for _, other := range all {
			if other.Merged && other.MergeCommitSHA != "" && other.MergeCommitSHA == above[i] && other.Repo == pr.Repo && other.Host == pr.Host {
				return other.Number
			}
		}
	}
	return 0
}

// logBaseVerdict logs pr's verdict when it changes, so whether AO treated a
// failure as the base's can be checked afterwards.
func (m *Manager) logBaseVerdict(pr domain.PullRequest, verdict baseVerdict, failure domain.BaseFailure) {
	line := fmt.Sprintf("%s|%s|%s|%d", verdict, failure.Check, failure.BaseHead, failure.FixPR)
	m.base.mu.Lock()
	if m.base.verdicts == nil {
		m.base.verdicts = map[string]string{}
	}
	changed := m.base.verdicts[pr.URL] != line
	m.base.verdicts[pr.URL] = line
	m.base.mu.Unlock()
	if changed {
		slog.Default().Info("lifecycle: PR CI judged against its base branch",
			"pr", pr.URL, "head", pr.HeadSHA, "pushedOn", pr.BaseSHA, "verdict", string(verdict),
			"base", failure.Branch, "baseHead", failure.BaseHead, "check", failure.Check, "test", failure.Test, "fixPR", failure.FixPR)
	}
}

// failingOnHead returns the base-check reader and the checks failing on pr's
// head; false when there is no reader, no stored checks, or nothing failing.
func (m *Manager) failingOnHead(ctx context.Context, pr domain.PullRequest) (baseCheckReader, []domain.PullRequestCheck, bool) {
	m.base.mu.Lock()
	reader := m.base.reader
	m.base.mu.Unlock()
	lister, ok := m.store.(checksLister)
	if reader == nil || !ok || pr.CI != domain.CIFailing || pr.TargetBranch == "" || pr.HeadSHA == "" {
		return nil, nil, false
	}
	checks, err := lister.ListChecks(ctx, pr.URL)
	if err != nil {
		return nil, nil, false
	}
	var failing []domain.PullRequestCheck
	for _, check := range checks {
		if check.CommitHash == pr.HeadSHA && check.Status == domain.PRCheckFailed {
			failing = append(failing, check)
		}
	}
	return reader, failing, len(failing) > 0
}

// sameFailures reports whether every failing check fails in set too, with the
// same failing tests where both runs name theirs, and names the first.
func (m *Manager) sameFailures(ctx context.Context, reader baseCheckReader, pr domain.PullRequest, failing []domain.PullRequestCheck, set ports.SCMBranchCheckSet) (domain.BaseFailure, bool) {
	var failure domain.BaseFailure
	for _, check := range failing {
		other, found := findBranchCheck(set, check.Name)
		if !found || !other.Failed {
			return domain.BaseFailure{}, false
		}
		prTests, read := m.runFailures(ctx, reader, pr, check.Details)
		otherTests, readOther := m.runFailures(ctx, reader, pr, other.RunID)
		if !read || !readOther {
			return domain.BaseFailure{}, false
		}
		if len(prTests) > 0 && len(otherTests) > 0 && !subsetOf(prTests, otherTests) {
			return domain.BaseFailure{}, false
		}
		if failure.Check == "" {
			failure.Check = check.Name
			if len(prTests) > 0 {
				failure.Test = prTests[0]
			} else if len(otherTests) > 0 {
				failure.Test = otherTests[0]
			}
		}
	}
	return failure, failure.Check != ""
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

// runFailures reads the tests a finished run names as failing, once per run.
// False when they could not be read: the run may name a failure the other
// does not, so nothing is judged inherited from it.
func (m *Manager) runFailures(ctx context.Context, reader baseCheckReader, pr domain.PullRequest, runID string) ([]string, bool) {
	if strings.TrimSpace(runID) == "" {
		return nil, true
	}
	key := pr.Host + "\x00" + pr.Repo + "\x00" + runID
	m.base.mu.Lock()
	tests, ok := m.base.runs[key]
	m.base.mu.Unlock()
	if ok {
		return tests, true
	}
	tests, err := reader.CheckRunFailures(ctx, prObservation(pr), runID)
	if err != nil {
		return nil, false
	}
	m.base.mu.Lock()
	if m.base.runs == nil {
		m.base.runs = map[string][]string{}
	}
	m.base.runs[key] = tests
	m.base.mu.Unlock()
	return tests, true
}

// baseFixedKey is the one-time notice that a base passes a check again.
func baseFixedKey(prURL string) string { return "base-fixed:" + prURL }

// baseFixedRaise is the one-time notice for a PR its base fixed: rebase onto
// the base to pick up the fix. Once per PR head.
func baseFixedRaise(pr domain.PullRequest, failure domain.BaseFailure) *conflictToRaise {
	ident := prIdentity(ports.PRObservation{URL: pr.URL, Number: pr.Number, Title: pr.Title, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch})
	branch := domain.SanitizeControlChars(pr.TargetBranch)
	msg := fmt.Sprintf("%s fails %q only because %s did, and %s passes it again now. Rebase onto %s to pick up the fix, then push.",
		ident, domain.SanitizeControlChars(failure.Check), branch, branch, branch)
	if pr.URL != "" {
		msg += "\nPR: " + domain.SanitizeControlChars(pr.URL)
	}
	return &conflictToRaise{prURL: pr.URL, head: pr.HeadSHA, key: baseFixedKey(pr.URL), sig: pr.HeadSHA + ":" + failure.Check, msg: msg}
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
