package lifecycle

import (
	"context"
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

// fakeBaseReader is a base branch's checks, earlier commits' checks, and
// each run's failing tests.
type fakeBaseReader struct {
	set     ports.SCMBranchCheckSet
	commits map[string]ports.SCMBranchCheckSet
	runs    map[string][]string
}

func (f *fakeBaseReader) CommitChecks(_ context.Context, _ ports.SCMObservation, sha string) (ports.SCMBranchCheckSet, error) {
	return f.commits[sha], nil
}

func (f *fakeBaseReader) BranchChecks(context.Context, ports.SCMObservation, string) (ports.SCMBranchCheckSet, error) {
	return f.set, nil
}

func (f *fakeBaseReader) CheckRunFailures(_ context.Context, _ ports.SCMObservation, runID string) ([]string, error) {
	return f.runs[runID], nil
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
		set:     ports.SCMBranchCheckSet{HeadSHA: "base-1", Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: "run-base", Failed: true}}},
		runs:    map[string][]string{"run-pr": {labsTest}, "run-base": {labsTest}},
		commits: map[string]ports.SCMBranchCheckSet{},
	}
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
	reader.set.Checks[0] = ports.SCMBranchCheck{Name: "Backend Tests (others)", RunID: "run-base-2", Passed: true}
	observe("https://ci/run/3")
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the CI nudge once the base passes", f.msg.msgs)
	}
}

// When the base passes the check again, the agent is told once to rebase onto
// it, and its CI follow-ups start over, waiting from that notice.
func TestSweepPRFollowUpsTellsTheAgentToRebaseWhenTheBaseIsFixed(t *testing.T) {
	f, reader, _ := inheritedFixture(t)
	for range domain.PRFollowUpLimit {
		f.sweep(t)
	}
	if f.m.inheritedCheck("pr1") != "Backend Tests (others)" {
		t.Fatalf("setup: inherited record = %q", f.m.inheritedCheck("pr1"))
	}
	reader.set = ports.SCMBranchCheckSet{HeadSHA: "base-2", Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: "run-base-2", Passed: true}}}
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
	reader.commits["base-1"] = reader.set
	reader.set = ports.SCMBranchCheckSet{HeadSHA: "base-2", Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: "run-base-2", Passed: true}}}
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
	reader.commits["base-1"] = reader.set
	reader.set = ports.SCMBranchCheckSet{HeadSHA: "base-2", Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: "run-base-2", Passed: true}}}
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
	reader.commits["base-1"] = reader.set
	reader.set = ports.SCMBranchCheckSet{HeadSHA: "base-2", Checks: []ports.SCMBranchCheck{{Name: "Backend Tests (others)", RunID: "run-base-2"}}}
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
	reader.set.Checks[0].Passed = true
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "Rebase onto master to pick up the fix") {
		t.Fatalf("msgs = %v, want one rebase notice once master passes", f.msg.msgs)
	}
}
