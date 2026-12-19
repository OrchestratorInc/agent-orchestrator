package lifecycle

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// checksStore serves each PR's stored checks.
type checksStore struct {
	*fakeStore
	checks map[string][]domain.PullRequestCheck
}

func (c checksStore) ListChecks(_ context.Context, prURL string) ([]domain.PullRequestCheck, error) {
	return c.checks[prURL], nil
}

// fakeBaseReader is a base branch's first-parent history (head first), each
// commit's checks, and each run's failing tests.
type fakeBaseReader struct {
	history []string
	commits map[string]ports.SCMBranchCheckSet
	runs    map[string][]string
	// unreadable lists runs whose failures cannot be read.
	unreadable map[string]bool
}

func (f *fakeBaseReader) BranchHistory(context.Context, ports.SCMObservation, string, int) ([]string, error) {
	return f.history, nil
}

func (f *fakeBaseReader) CommitChecks(_ context.Context, _ ports.SCMObservation, sha string) (ports.SCMBranchCheckSet, error) {
	return f.commits[sha], nil
}

func (f *fakeBaseReader) CheckRunFailures(_ context.Context, _ ports.SCMObservation, runID string) ([]string, error) {
	if f.unreadable[runID] {
		return nil, errors.New("annotations unreadable")
	}
	return f.runs[runID], nil
}

// land puts sha on top of the base branch with run's state of the check:
// failed, passed, or neither (still running).
func (f *fakeBaseReader) land(sha, run string, failed, passed bool) {
	f.history = append([]string{sha}, f.history...)
	f.commits[sha] = ports.SCMBranchCheckSet{HeadSHA: sha, Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: run, Failed: failed, Passed: passed}}}
}

const labsTest = "Immybot.Backend.Web.Common.UnitTests.Labs.LabsServiceTests.EverySwitchDeclaresItsLabsScopesOnItsFeatureOptionsMember"

// inheritedFixture is immybot's master regression: pr1 fails "Backend Tests
// (others)" on LabsServiceTests, master's head fails the same test, and pr2
// (#11962), pushed against that head, passes the check.
func inheritedFixture(t *testing.T) (*sweepFixture, *fakeBaseReader, checksStore) {
	t.Helper()
	m, st, msg := newManager()
	f := &sweepFixture{m: m, st: st, msg: msg, now: time.Date(2026, 12, 8, 15, 0, 0, 0, time.UTC)}
	m.clock = func() time.Time { return f.now }
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityIdle)
	st.sessions["mer-2"] = withActivity(working("mer-2"), domain.ActivityIdle)
	pr := openPR("head-1")
	pr.Host, pr.Repo, pr.TargetBranch, pr.BaseSHA = "github.com", "immense/immybot", "master", "base-1"
	pr.CI, pr.CIObservedAt = domain.CIFailing, f.now.Add(-time.Hour)
	fix := pr
	fix.URL, fix.SessionID, fix.Number, fix.HeadSHA, fix.CI = "pr2", "mer-2", 11962, "fix-head", domain.CIPassing
	st.prs["mer-1"] = []domain.PullRequest{pr}
	st.prs["mer-2"] = []domain.PullRequest{fix}
	// The agent was told about the failing CI long ago; without the base
	// check it would be reminded now.
	st.signatures["pr1"] = `{"seen":{"ci:pr1":"failing:head-1"},"sentHead":{"ci:pr1":"head-1"}}`
	store := checksStore{fakeStore: st, checks: map[string][]domain.PullRequestCheck{
		"pr1": {{Name: "Backend Tests (others)", CommitHash: "head-1", Status: domain.PRCheckFailed, Details: "run-pr"}},
		"pr2": {{Name: "Backend Tests (others)", CommitHash: "fix-head", Status: domain.PRCheckPassed, Details: "run-fix"}},
	}}
	m.store = store
	reader := &fakeBaseReader{
		runs:    map[string][]string{"run-pr": {labsTest}, "run-base": {labsTest}},
		commits: map[string]ports.SCMBranchCheckSet{},
	}
	reader.land("base-1", "run-base", true, false)
	m.SetBaseCheckReader(reader)
	baseChecksTTL = 0
	t.Cleanup(func() { baseChecksTTL = 5 * time.Minute })
	return f, reader, store
}

// A check its base branch fails too, on the same test, is not the PR's to fix:
// the sweep does not remind or start the agent about it, and the board is told
// the base fails it and which PR fixes it.
func TestSweepPRFollowUpsLeavesAFailureTheBaseBranchHasToo(t *testing.T) {
	f, _, _ := inheritedFixture(t)
	for range domain.PRFollowUpLimit + 1 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no CI reminder for a failure master has too", f.msg.msgs)
	}
	plan, ok := f.m.FollowUpPlan("pr1")
	if !ok || plan.BaseFailure.Branch != "master" || plan.BaseFailure.Test != labsTest || plan.BaseFailure.FixPR != 11962 {
		t.Fatalf("plan = %+v, want master's failure with #11962 as the fix", plan)
	}
	stopped := f.st.sessions["mer-1"]
	f.st.sessions["mer-1"] = withActivity(stopped, domain.ActivityExited)
	f.sweep(t)
	if len(f.calls) != 0 {
		t.Fatalf("resumes = %v, want the agent left stopped", f.calls)
	}
}

// The same check failing on a different test is the PR's own failure.
func TestSweepPRFollowUpsStillFollowsUpAFailureTheBaseDoesNotHave(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	reader.runs["run-pr"] = []string{"Immybot.Backend.Other.Tests.ItsOwnBreak"}
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "CI is failing.") {
		t.Fatalf("msgs = %v, want the CI reminder", f.msg.msgs)
	}
}

// Every rerun or rebase onto a still-broken base used to nudge the agent again
// (54 times on #11211). A failure the base has too sends nothing.
// A run whose failing tests cannot be read (say a later annotation page
// failed) may fail a test the base does not: the failure stays the PR's, and
// its agent is reminded as usual.
func TestSweepPRFollowUpsKeepsAFailureWhoseTestsCannotBeRead(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	reader.unreadable = map[string]bool{"run-pr": true}
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "CI is failing") {
		t.Fatalf("msgs = %v, want the CI reminder for a failure not shown to be the base's", f.msg.msgs)
	}
}

func TestCIReactionLeavesAFailureTheBaseBranchHasToo(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	observe := func(run string) {
		t.Helper()
		if err := f.m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{
			{Name: "Backend Tests (others)", CommitHash: "head-1", Status: domain.PRCheckFailed, URL: run},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	observe("https://ci/run/1")
	observe("https://ci/run/2")
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no nudge for master's failure", f.msg.msgs)
	}
	// The base passes it: the failure is the PR's, and the agent is told.
	reader.land("base-2", "run-base-2", false, true)
	observe("https://ci/run/3")
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the CI nudge once the base passes", f.msg.msgs)
	}
}

// The rebase notice was delivered but its record failed to save. Its fresh CI
// budget still holds: the next pass, which finds the notice sent and saves the
// record, does not keep the budget the notice should have reset.
func TestSweepPRFollowUpsResetsTheCIBudgetWhenTheBaseFixedNoticeFailsToSave(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	key := "ci:pr1"
	f.st.signatures["pr1"] = fmt.Sprintf(`{"seen":{%q:"failing:head-1"},"sentHead":{%q:"head-1"},"followUps":{%q:{"head":"head-1","count":%d,"at":"2026-12-08T14:00:00Z"}}}`,
		key, key, key, domain.PRFollowUpLimit)
	reader.land("base-2", "run-base-2", false, true)
	f.st.signatureWriteErr = errors.New("disk full")
	resume := func(context.Context, domain.SessionID) error { return nil }
	_ = f.m.SweepPRFollowUps(ctx, resume)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Rebase onto master") {
		t.Fatalf("msgs = %v, want the rebase notice", f.msg.msgs)
	}
	f.st.signatureWriteErr = nil
	f.sweep(t)
	if fu := domain.ParseNudgeLog(f.st.signatures["pr1"]).FollowUps[key]; fu.Count != 0 {
		t.Fatalf("ci follow-up = %+v, want the budget the notice reset", fu)
	}
}

// When the base passes the check again, the agent is told once to rebase onto
// it, and its CI follow-ups start over, waiting from that notice.
func TestSweepPRFollowUpsTellsTheAgentToRebaseWhenTheBaseIsFixed(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	for range domain.PRFollowUpLimit {
		f.sweep(t)
	}
	if len(f.msg.msgs) != 0 {
		t.Fatalf("setup: msgs = %v, want none while master fails too", f.msg.msgs)
	}
	reader.land("base-2", "run-base-2", false, true)
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Rebase onto master to pick up the fix") {
		t.Fatalf("msgs = %v, want one rebase notice", f.msg.msgs)
	}
	log := domain.ParseNudgeLog(f.st.signatures["pr1"])
	if fu := log.FollowUps["ci:pr1"]; fu.Count != 0 || fu.Head != "head-1" || !fu.At.Equal(f.now) {
		t.Fatalf("ci follow-up = %+v, want a fresh budget waiting from now", fu)
	}
	if _, ok := log.Inherited["ci:pr1"]; ok {
		t.Fatalf("inherited record kept: %s", f.st.signatures["pr1"])
	}
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the notice once and no reminder before followUpAfter", f.msg.msgs)
	}
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if len(f.msg.msgs) != 2 || !strings.Contains(f.msg.msgs[1], "(reminder 1 of 3)") {
		t.Fatalf("msgs = %v, want the first reminder of a fresh budget", f.msg.msgs)
	}
}

// #11962 merged before AO ever read master failing, so nothing was recorded.
// The base commit the PR was pushed against failed the same test and master's
// head passes it now: the agent is still told, once, and a stopped agent is
// not started again for a notice it already had.
func TestSweepPRFollowUpsTellsTheAgentToRebaseOnAFixItNeverSawTheBaseNeed(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	reader.land("base-2", "run-base-2", false, true)
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Rebase onto master to pick up the fix") {
		t.Fatalf("msgs = %v, want one rebase notice", f.msg.msgs)
	}
	f.st.sessions["mer-1"] = withActivity(f.st.sessions["mer-1"], domain.ActivityExited)
	f.sweep(t)
	if len(f.calls) != 0 || len(f.msg.msgs) != 1 {
		t.Fatalf("resumes = %v, msgs = %v, want the notice once and no restart for it", f.calls, f.msg.msgs)
	}
}

// heldChecksStore serves checks and report claims.
type heldChecksStore struct {
	checksStore
	claims map[domain.SessionID]domain.ReportClaims
}

func (h heldChecksStore) ListReportClaims(_ context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.ReportClaims, error) {
	out := map[domain.SessionID]domain.ReportClaims{}
	for _, id := range ids {
		if claims, ok := h.claims[id]; ok {
			out[id] = claims
		}
	}
	return out, nil
}

// immybot-430 reported it was stuck until #11962 merged. The notice that
// master passes again is what it waits on, so it reaches the held agent.
func TestSweepPRFollowUpsTellsAHeldAgentItsBaseIsFixed(t *testing.T) {
	f, reader, store := inheritedFixture(t)
	stuck := domain.ReportRecord{State: domain.ReportStuck, Note: "Cannot reach green until #11962 merges", CreatedAt: f.now.Add(-time.Hour)}
	f.m.store = heldChecksStore{checksStore: store, claims: map[domain.SessionID]domain.ReportClaims{"mer-1": {Latest: stuck, Hold: stuck}}}
	reader.land("base-2", "run-base-2", false, true)
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Rebase onto master") {
		t.Fatalf("msgs = %v, want the held agent told its base is fixed", f.msg.msgs)
	}
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want nothing more while it is held", f.msg.msgs)
	}
}

// #11962 merged and master is running the check on its merge commit. The PR
// failed the same test on the master it was pushed against, so nothing is
// asked of anyone until that run finishes: no reminders, no CI nudge, and the
// plan says the base's CI is running with #11962 merged. When it passes, the
// agent is told once to rebase.
func TestSweepPRFollowUpsWaitsOnTheBasesCIAfterAFixMerges(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	fix := f.st.prs["mer-2"][0]
	fix.Merged, fix.MergeCommitSHA = true, "base-2"
	f.st.prs["mer-2"] = []domain.PullRequest{fix}
	reader.land("base-2", "run-base-2", false, false)
	for range domain.PRFollowUpLimit + 1 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if err := f.m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", CI: domain.CIFailing, Checks: []ports.PRCheckObservation{
		{Name: "Backend Tests (others)", CommitHash: "head-1", Status: domain.PRCheckFailed, URL: "https://ci/run/9"},
	}}); err != nil {
		t.Fatal(err)
	}
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want nothing while master's CI runs", f.msg.msgs)
	}
	plan, ok := f.m.FollowUpPlan("pr1")
	if !ok || !plan.BaseFailure.Pending || plan.BaseFailure.FixPR != 11962 {
		t.Fatalf("plan = %+v, want master's CI pending with #11962 merged", plan)
	}
	reader.commits["base-2"] = ports.SCMBranchCheckSet{HeadSHA: "base-2", Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: "run-base-2", Passed: true}}}
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Rebase onto master to pick up the fix") {
		t.Fatalf("msgs = %v, want one rebase notice once master passes", f.msg.msgs)
	}
}

// The live miss: four PRs pushed against a master that failed LabsServiceTests
// got no notice. The daemon started with master's head still running the
// check; the fix's run then passed, and the next merge landed on top before a
// sweep read master, so its head was running again. The newest finished run
// is what counts: the agent is told once to rebase.
func TestSweepPRFollowUpsTellsTheAgentToRebaseWhenTheBasePassesAfterTheDaemonStarted(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	reader.land("base-2", "run-base-2", false, false)
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want nothing while master's head runs the check", f.msg.msgs)
	}
	reader.commits["base-2"] = ports.SCMBranchCheckSet{HeadSHA: "base-2", Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: "run-base-2", Passed: true}}}
	reader.land("base-3", "run-base-3", false, false)
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Rebase onto master to pick up the fix") {
		t.Fatalf("msgs = %v, want one rebase notice though master's head is running again", f.msg.msgs)
	}
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the notice once", f.msg.msgs)
	}
}

// A base failure no open PR fixes holds the project's PRs until someone fixes
// the base: the project's orchestrator is told once per failing check on the
// base's head, with the held PRs and the failing run, and again for a new head.
func TestSweepPRFollowUpsTellsTheOrchestratorOnceABaseFailureHoldsPRs(t *testing.T) {
	f, reader, store := inheritedFixture(t)
	delete(store.checks, "pr2")
	set := reader.commits["base-1"]
	set.Checks[0].URL = "https://github.com/immense/immybot/actions/runs/9"
	reader.commits["base-1"] = set
	orch := withActivity(working("mer-orch"), domain.ActivityIdle)
	orch.Kind = domain.KindOrchestrator
	f.st.sessions["mer-orch"] = orch
	for range 3 {
		f.sweep(t)
		f.now = f.now.Add(followUpAfter)
	}
	if len(f.msg.msgs) != 1 || f.msg.ids[0] != "mer-orch" {
		t.Fatalf("msgs = %q to %v, want one notice to the orchestrator", f.msg.msgs, f.msg.ids)
	}
	for _, want := range []string{"Backend Tests (others)", "master's head base-1", "#7 (mer-1)", "actions/runs/9", "No open PR fixes it"} {
		if !strings.Contains(f.msg.msgs[0], want) {
			t.Fatalf("notice lacks %q:\n%s", want, f.msg.msgs[0])
		}
	}

	// A new base head still failing is news.
	reader.land("base-2", "run-base", true, false)
	pr := f.st.prs["mer-1"][0]
	pr.BaseSHA = "base-2"
	f.st.prs["mer-1"] = []domain.PullRequest{pr}
	f.sweep(t)
	if len(f.msg.msgs) != 2 || !strings.Contains(f.msg.msgs[1], "base-2") {
		t.Fatalf("msgs = %q, want a second notice for base-2", f.msg.msgs)
	}
}
