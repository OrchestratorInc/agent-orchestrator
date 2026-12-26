package lifecycle

import (
	"bytes"
	"context"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// depStore serves PR bodies and report claims on top of fakeStore.
type depStore struct {
	*fakeStore
	bodies map[string]string
	claims map[domain.SessionID]domain.ReportClaims
}

func (d depStore) GetPRDetails(_ context.Context, prURL string) (domain.PullRequestDetails, bool, error) {
	body, ok := d.bodies[prURL]
	return domain.PullRequestDetails{Description: body}, ok, nil
}

func (d depStore) ListReportClaims(context.Context, []domain.SessionID) (map[domain.SessionID]domain.ReportClaims, error) {
	return d.claims, nil
}

const (
	draftURL = "https://github.com/immense/immybot/pull/11960"
	depURL   = "https://github.com/immense/immybot/pull/11855"
)

// depFixture is immybot-467's draft #11960, which carries a local merge of
// immybot-459's #11855 and waits on it to merge into master. #11960 has a
// merge conflict on a head its agent was never told about: without the
// dependency the sweep would raise it at once.
func depFixture(t *testing.T) (*sweepFixture, depStore) {
	t.Helper()
	m, st, msg := newManager()
	f := &sweepFixture{m: m, st: st, msg: msg, now: time.Date(2026, 12, 9, 15, 0, 0, 0, time.UTC)}
	m.clock = func() time.Time { return f.now }
	st.sessions["immybot-467"] = withActivity(working("immybot-467"), domain.ActivityIdle)
	st.sessions["immybot-459"] = withActivity(working("immybot-459"), domain.ActivityIdle)
	st.prs["immybot-467"] = []domain.PullRequest{{URL: draftURL, SessionID: "immybot-467", Number: 11960, Draft: true, HeadSHA: "draft-1",
		TargetBranch: "master", Mergeability: domain.MergeConflicting}}
	st.prs["immybot-459"] = []domain.PullRequest{{URL: depURL, SessionID: "immybot-459", Number: 11855, HeadSHA: "dep-1",
		TargetBranch: "master", Mergeability: domain.MergeMergeable, CI: domain.CIPassing}}
	store := depStore{fakeStore: st, bodies: map[string]string{}, claims: map[domain.SessionID]domain.ReportClaims{}}
	m.store = store
	return f, store
}

func (f *sweepFixture) mergeDependency() {
	dep := f.st.prs["immybot-459"][0]
	dep.Merged, dep.MergeCommitSHA = true, "merge-1"
	f.st.prs["immybot-459"] = []domain.PullRequest{dep}
}

// failingCI turns the draft's conflict into failing CI: work that may well
// be #11855's to fix, so it waits for #11855 to merge.
func (f *sweepFixture) failingCI() {
	draft := f.st.prs["immybot-467"][0]
	draft.Mergeability, draft.CI = domain.MergeMergeable, domain.CIFailing
	f.st.prs["immybot-467"] = []domain.PullRequest{draft}
}

func TestSweepPRFollowUpsLeavesAPRWaitingOnAnotherAlone(t *testing.T) {
	f, store := depFixture(t)
	f.failingCI()
	store.bodies[draftURL] = "## Depends on #11855\n\nRetrieval reuses #11855's endpoint."
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no follow-ups while #11855 is open", f.msg.msgs)
	}
	plan, _ := f.m.FollowUpPlan(draftURL)
	want := []domain.PRDependency{{Number: 11855, URL: depURL, SessionID: "immybot-459", Blocker: "needs your approval"}}
	if !reflect.DeepEqual(plan.WaitingOn, want) || !plan.DueAt.IsZero() {
		t.Fatalf("plan = %+v, want waiting on #11855 and nothing due", plan)
	}
	blocking, _ := f.m.FollowUpPlan(depURL)
	if !reflect.DeepEqual(blocking.Blocks, []domain.PRRef{{Number: 11960, URL: draftURL, Session: "immybot-467"}}) {
		t.Fatalf("#11855's plan = %+v, want it to block #11960", blocking)
	}

	// The same PR with no dependency is reminded of its CI.
	f, _ = depFixture(t)
	f.failingCI()
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the CI failure raised without a dependency", f.msg.msgs)
	}
}

// A waiting PR's conflict with its own base is raised, and its stopped agent
// started, only when another PR waits on it: stacked on it, or declaring it
// depends on it. #10011 waits on #9550 and #10012 is stacked on it, so it sat
// conflicting for a day with its agent stopped. One nobody waits on
// (immybot-467's #11960) rebases once, when its dependency merges. Its
// failing CI waits for the dependency either way.
func TestSweepPRFollowUpsRaisesAWaitingPRsConflictOnlyWhenAnotherWaitsOnIt(t *testing.T) {
	const otherURL = "https://github.com/immense/immybot/pull/11970"
	for name, tc := range map[string]struct {
		other  *domain.PullRequest
		body   string
		raised bool
	}{
		"blocks nobody":            {raised: false},
		"another depends on it":    {other: &domain.PullRequest{URL: otherURL, SessionID: "immybot-470", Number: 11970, HeadSHA: "other-1", TargetBranch: "master", Mergeability: domain.MergeMergeable, CI: domain.CIPassing}, body: "Depends on #11960.", raised: true},
		"another is stacked on it": {other: &domain.PullRequest{URL: otherURL, SessionID: "immybot-470", Number: 11970, HeadSHA: "other-1", TargetBranch: "feat/retrieval", Mergeability: domain.MergeMergeable, CI: domain.CIPassing}, raised: true},
	} {
		t.Run(name, func(t *testing.T) {
			var logs bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(previous) })

			f, store := depFixture(t)
			store.bodies[draftURL] = "Depends on #11855."
			draft := f.st.prs["immybot-467"][0]
			draft.CI, draft.SourceBranch = domain.CIFailing, "feat/retrieval"
			f.st.prs["immybot-467"] = []domain.PullRequest{draft}
			f.st.sessions["immybot-467"] = withActivity(f.st.sessions["immybot-467"], domain.ActivityExited)
			if tc.other != nil {
				f.st.sessions["immybot-470"] = withActivity(working("immybot-470"), domain.ActivityIdle)
				f.st.prs["immybot-470"] = []domain.PullRequest{*tc.other}
				if tc.body != "" {
					store.bodies[otherURL] = tc.body
				}
			}
			f.sweep(t)
			f.sweep(t)
			if plan, _ := f.m.FollowUpPlan(draftURL); len(plan.WaitingOn) != 1 {
				t.Fatalf("plan = %+v, want it still waiting on #11855", plan)
			}
			if !tc.raised {
				if len(f.calls) != 0 || len(f.msg.msgs) != 0 {
					t.Fatalf("resumes = %v, msgs = %q; want the conflict left to the rebase after #11855 merges", f.calls, f.msg.msgs)
				}
				if got := strings.Count(logs.String(), "skips a conflicting PR"); got != 1 || !strings.Contains(logs.String(), "no other PR waits on it") {
					t.Fatalf("%d skip lines, want one saying nothing waits on it:\n%s", got, logs.String())
				}
				return
			}
			if !reflect.DeepEqual(f.calls, []domain.SessionID{"immybot-467"}) {
				t.Fatalf("resumes = %v, want the stopped agent started for its conflict", f.calls)
			}
			if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "merge conflicts on PR #11960") || strings.Contains(f.msg.msgs[0], "CI is failing") {
				t.Fatalf("msgs = %q, want the conflict alone", f.msg.msgs)
			}
		})
	}
}

func TestSweepPRFollowUpsTellsTheAgentOnceItsDependencyMerged(t *testing.T) {
	f, store := depFixture(t)
	draft := f.st.prs["immybot-467"][0]
	draft.Mergeability = domain.MergeMergeable
	f.st.prs["immybot-467"] = []domain.PullRequest{draft}
	// Report prose is not read for waits.
	store.claims["immybot-467"] = domain.ReportClaims{Latest: domain.ReportRecord{State: domain.ReportCheckpoint,
		Note: "#11960 at 4eb6da88. Two threads stay open on purpose, waiting on #11855's merge."}}
	f.sweep(t)
	if plan, _ := f.m.FollowUpPlan(draftURL); len(plan.WaitingOn) != 0 {
		t.Fatalf("plan = %+v, want a report's prose to declare no wait", plan)
	}
	if _, err := f.m.SetBlockers(ctx, "immybot-467", []string{"#11855"}, nil); err != nil {
		t.Fatal(err)
	}
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want nothing while #11855 is open", f.msg.msgs)
	}
	f.mergeDependency()
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want one notice that #11855 merged", f.msg.msgs)
	}
	for _, want := range []string{"#11855", "merged into master", "Rebase onto master", "PR: " + draftURL} {
		if !strings.Contains(f.msg.msgs[0], want) {
			t.Fatalf("notice lacks %q:\n%s", want, f.msg.msgs[0])
		}
	}
	if plan, _ := f.m.FollowUpPlan(draftURL); len(plan.WaitingOn) != 0 {
		t.Fatalf("plan = %+v, want nothing to wait on once #11855 merged", plan)
	}
	if got := f.m.DeclaredBlockers("immybot-467"); len(got) != 0 {
		t.Fatalf("declared = %+v, want the merged blocker cleared", got)
	}
	f.now = f.now.Add(followUpAfter)
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the notice once", f.msg.msgs)
	}
}

// A dependency that merged before AO saw the PR wait on it is old news: the
// PR may well be rebased already.
func TestSweepPRFollowUpsSaysNothingOfADependencyMergedBeforeItWasSeen(t *testing.T) {
	f, store := depFixture(t)
	draft := f.st.prs["immybot-467"][0]
	draft.Mergeability = domain.MergeMergeable
	f.st.prs["immybot-467"] = []domain.PullRequest{draft}
	store.bodies[draftURL] = "Depends on #11855"
	f.mergeDependency()
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no notice for a dependency that merged before it was seen", f.msg.msgs)
	}
}

// When the PR waited on waits on another itself, that is what holds both.
func TestSweepPRFollowUpsNamesADependencysOwnDependency(t *testing.T) {
	f, store := depFixture(t)
	store.bodies[draftURL] = "Depends on #11855"
	store.bodies[depURL] = "Depends on #11800"
	f.st.sessions["immybot-400"] = withActivity(working("immybot-400"), domain.ActivityIdle)
	f.st.prs["immybot-400"] = []domain.PullRequest{{URL: "https://github.com/immense/immybot/pull/11800", SessionID: "immybot-400", Number: 11800, HeadSHA: "x", Mergeability: domain.MergeMergeable}}
	f.sweep(t)
	plan, _ := f.m.FollowUpPlan(draftURL)
	if len(plan.WaitingOn) != 1 || plan.WaitingOn[0].Blocker != "waits on #11800" {
		t.Fatalf("plan = %+v, want #11855 shown waiting on #11800", plan)
	}
}

// immybot #11875 targets #11966's branch and its body says "Depends on #11966
// …, which depends on #11964". That is a stack: a conflict with the parent's
// branch is the child's to fix, so it is followed up as before.
func TestSweepPRFollowUpsTreatsAStackParentAsAStack(t *testing.T) {
	f, store := depFixture(t)
	dep := f.st.prs["immybot-459"][0]
	dep.SourceBranch, dep.TargetBranch = "dispatch-ownership", "date-filters"
	f.st.prs["immybot-459"] = []domain.PullRequest{dep}
	f.st.sessions["immybot-400"] = withActivity(working("immybot-400"), domain.ActivityIdle)
	f.st.prs["immybot-400"] = []domain.PullRequest{{URL: "https://github.com/immense/immybot/pull/11800", SessionID: "immybot-400", Number: 11800,
		HeadSHA: "x", SourceBranch: "date-filters", TargetBranch: "master", Mergeability: domain.MergeMergeable}}
	draft := f.st.prs["immybot-467"][0]
	draft.TargetBranch = "dispatch-ownership"
	f.st.prs["immybot-467"] = []domain.PullRequest{draft}
	store.bodies[draftURL] = "Depends on #11855, which depends on #11800."
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the stacked PR's conflict raised", f.msg.msgs)
	}
	if plan, _ := f.m.FollowUpPlan(draftURL); len(plan.WaitingOn) != 0 {
		t.Fatalf("plan = %+v, want no dependency on a PR it is stacked on", plan)
	}
}

func TestDependencyBlockerSaysWhatHoldsIt(t *testing.T) {
	for want, pr := range map[string]domain.PullRequest{
		"is still a draft":                  {Draft: true, CI: domain.CIFailing},
		"has merge conflicts":               {Mergeability: domain.MergeConflicting, CI: domain.CIFailing},
		"fails CI":                          {CI: domain.CIFailing},
		"is waiting on CI":                  {CI: domain.CIPending},
		"has changes requested":             {CI: domain.CIPassing, Review: domain.ReviewChangesRequest},
		"is approved, waiting to be merged": {CI: domain.CIPassing, Review: domain.ReviewApproved},
		"needs your approval":               {CI: domain.CIPassing, Review: domain.ReviewRequired},
	} {
		if got := dependencyBlocker(pr); got != want {
			t.Fatalf("dependencyBlocker(%+v) = %q, want %q", pr, got, want)
		}
	}
}

// A fork PR's head branch lives in the fork: a PR targeting the base
// repository's branch of the same name is not stacked on it, so an explicit
// dependency on the fork PR still holds its follow-ups.
func TestSweepPRFollowUpsKeepsADependencyOnAForkPRWithTheSameBranchName(t *testing.T) {
	f, store := depFixture(t)
	dep := f.st.prs["immybot-459"][0]
	dep.SourceBranch, dep.HeadFromFork = "topic", true
	f.st.prs["immybot-459"] = []domain.PullRequest{dep}
	draft := f.st.prs["immybot-467"][0]
	draft.TargetBranch = "topic"
	f.st.prs["immybot-467"] = []domain.PullRequest{draft}
	f.failingCI()
	store.bodies[draftURL] = "Depends on #11855"
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no CI follow-ups while #11855 is open", f.msg.msgs)
	}
	if plan, _ := f.m.FollowUpPlan(draftURL); len(plan.WaitingOn) != 1 {
		t.Fatalf("plan = %+v, want it waiting on the fork PR", plan)
	}
}

// A dependency that merged into another branch than this PR's base does not
// reach this PR's base: the agent is told where it merged, not to rebase onto
// that branch or drop its local merge.
func TestSweepPRFollowUpsDoesNotMoveAPRToTheBranchItsDependencyMergedInto(t *testing.T) {
	f, store := depFixture(t)
	dep := f.st.prs["immybot-459"][0]
	dep.TargetBranch = "release"
	f.st.prs["immybot-459"] = []domain.PullRequest{dep}
	draft := f.st.prs["immybot-467"][0]
	draft.Mergeability = domain.MergeMergeable
	f.st.prs["immybot-467"] = []domain.PullRequest{draft}
	store.bodies[draftURL] = "Depends on #11855"
	f.sweep(t)
	f.mergeDependency()
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want one notice that #11855 merged", f.msg.msgs)
	}
	got := f.msg.msgs[0]
	if strings.Contains(got, "Rebase onto") || !strings.Contains(got, "merged into release, which is not this PR's base (master)") {
		t.Fatalf("notice = %q, want where it merged and no rebase onto release", got)
	}
}

// A stopped agent started to hear that its dependency merged, which exits
// again before it is told, is not started on every pass: the start stays
// counted while the notice waits, and the budget ends the starts.
func TestSweepPRFollowUpsStopsRestartingAnAgentThatNeverHearsItsDependencyMerged(t *testing.T) {
	f, store := depFixture(t)
	draft := f.st.prs["immybot-467"][0]
	draft.Mergeability = domain.MergeMergeable
	f.st.prs["immybot-467"] = []domain.PullRequest{draft}
	store.bodies[draftURL] = "Depends on #11855"
	f.sweep(t)
	f.mergeDependency()
	f.st.sessions["immybot-467"] = withActivity(working("immybot-467"), domain.ActivityExited)
	starts := 0
	resume := func(context.Context, domain.SessionID) error { starts++; return nil } // it exits again at once
	for range domain.PRFollowUpLimit + 3 {
		if err := f.m.SweepPRFollowUps(ctx, resume); err != nil {
			t.Fatal(err)
		}
		f.now = f.now.Add(followUpAfter)
	}
	if starts != domain.PRFollowUpLimit {
		t.Fatalf("starts = %d, want the budget of %d", starts, domain.PRFollowUpLimit)
	}
}

// A session says what it waits on with SetBlockers. Only an open PR AO
// tracks, or a live session other than itself, can block it; a session wait
// holds its PR's follow-ups like a PR wait, and clears once that session ends.
func TestSetBlockersDeclaresWaitsThatClearThemselves(t *testing.T) {
	f, _ := depFixture(t)
	f.failingCI()
	f.st.sessions["immybot-400"] = terminated(working("immybot-400"))
	for ref, wantErr := range map[string]string{
		"#11960": "this session's own",
	} {
		if _, err := f.m.SetBlockers(ctx, "immybot-467", []string{ref}, nil); err == nil || !strings.Contains(err.Error(), wantErr) {
			t.Errorf("SetBlockers(%s) = %v, want %q", ref, err, wantErr)
		}
	}
	for session, wantErr := range map[domain.SessionID]string{"immybot-467": "cannot block itself", "immybot-400": "not a live session"} {
		if _, err := f.m.SetBlockers(ctx, "immybot-467", nil, []string{string(session)}); err == nil || !strings.Contains(err.Error(), wantErr) {
			t.Errorf("SetBlockers(session %s) = %v, want %q", session, err, wantErr)
		}
	}

	got, err := f.m.SetBlockers(ctx, "immybot-467", []string{depURL, "11855"}, []string{"immybot-459", "immybot-459"})
	want := []domain.PRBlockLink{{Number: 11855, URL: depURL, Session: "immybot-459"}, {Session: "immybot-459"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("SetBlockers = %+v, %v; want %+v", got, err, want)
	}
	if got, err := f.m.SetBlockers(ctx, "immybot-467", nil, []string{"immybot-459"}); err != nil || len(got) != 1 {
		t.Fatalf("SetBlockers = %+v, %v; want the set replaced by the session alone", got, err)
	}
	if got := f.m.DeclaredBlocking("immybot-459", nil); !reflect.DeepEqual(got, []domain.PRBlockLink{{Session: "immybot-467"}}) {
		t.Fatalf("DeclaredBlocking = %+v, want immybot-467", got)
	}

	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no CI follow-up while it waits on immybot-459", f.msg.msgs)
	}
	if plan, _ := f.m.FollowUpPlan(draftURL); !reflect.DeepEqual(plan.WaitingOn, []domain.PRDependency{{SessionID: "immybot-459"}}) {
		t.Fatalf("plan = %+v, want it waiting on immybot-459", plan)
	}

	f.st.sessions["immybot-459"] = terminated(f.st.sessions["immybot-459"])
	f.sweep(t)
	if got := f.m.DeclaredBlockers("immybot-467"); len(got) != 0 {
		t.Fatalf("declared = %+v, want the wait cleared once immybot-459 ended", got)
	}
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the CI failure raised once nothing holds it", f.msg.msgs)
	}

	if got, err := f.m.SetBlockers(ctx, "immybot-467", nil, nil); err != nil || got != nil {
		t.Fatalf("clearing = %+v, %v", got, err)
	}
}

func terminated(rec domain.SessionRecord) domain.SessionRecord {
	rec.IsTerminated = true
	return rec
}
