package lifecycle

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	childURL  = "https://github.com/immense/immybot/pull/11873"
	parentURL = "https://github.com/immense/immybot/pull/11484"
)

// stackedFixture is immybot-462's #11873, stacked on immybot-347's #11484. The
// parent got a new head today and its CI is running; the child conflicts with
// the parent's branch and was already told, and reminded three times, so its
// card read "Merge conflicts · Reminded 3 times, needs you".
func stackedFixture(t *testing.T) *sweepFixture {
	t.Helper()
	m, st, msg := newManager()
	f := &sweepFixture{m: m, st: st, msg: msg, now: time.Date(2026, 12, 9, 21, 40, 0, 0, time.UTC)}
	m.clock = func() time.Time { return f.now }
	st.sessions["immybot-462"] = withActivity(working("immybot-462"), domain.ActivityIdle)
	st.sessions["immybot-347"] = withActivity(working("immybot-347"), domain.ActivityIdle)
	st.prs["immybot-347"] = []domain.PullRequest{{URL: parentURL, SessionID: "immybot-347", Number: 11484, HeadSHA: "06f418df",
		SourceBranch: "feature/retrieval", TargetBranch: "master", Mergeability: domain.MergeMergeable, CI: domain.CIPending}}
	st.prs["immybot-462"] = []domain.PullRequest{{URL: childURL, SessionID: "immybot-462", Number: 11873, HeadSHA: "child-1",
		SourceBranch: "feature/retrieval-ui", TargetBranch: "feature/retrieval", Mergeability: domain.MergeConflicting, CI: domain.CIPassing}}
	key := domain.MergeConflictNudgeKey(childURL)
	told := f.now.Add(-2 * time.Hour)
	raw, err := json.Marshal(domain.NudgeLog{
		Seen:      map[string]string{key: domain.MergeConflictNudgeSignature(domain.MergeConflicting, "child-1")},
		Attempts:  map[string]int{key: 1},
		SentAt:    map[string]time.Time{key: told},
		SentHead:  map[string]string{key: "child-1"},
		FollowUps: map[string]domain.FollowUp{key: {Head: "child-1", Count: domain.PRFollowUpLimit, At: f.now.Add(-30 * time.Minute)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	st.signatures[childURL] = string(raw)
	return f
}

func (f *sweepFixture) parentCI(state domain.CIState) {
	parent := f.st.prs["immybot-347"][0]
	parent.CI = state
	f.st.prs["immybot-347"] = []domain.PullRequest{parent}
}

func TestSweepPRFollowUpsWaitsForAStackedPRsParentToSettle(t *testing.T) {
	f := stackedFixture(t)
	f.sweep(t)
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no rebase follow-up while the parent's CI runs", f.msg.msgs)
	}
	plan, _ := f.m.FollowUpPlan(childURL)
	if plan.ParentSettling != (domain.ParentSettling{Number: 11484, URL: parentURL, SessionID: "immybot-347", Reason: "CI running"}) {
		t.Fatalf("plan = %+v, want it waiting on #11484 to settle", plan)
	}
	log := domain.ParseNudgeLog(f.st.signatures[childURL])
	if log.FollowUpsExhausted(childURL, "child-1") || !log.MergeConflictNudgedAt(childURL, "child-1").IsZero() {
		t.Fatalf("nudge log = %+v, want the reminders spent while the parent moved given back", log)
	}

	// The parent's CI on its head finishes: one rebase notice, a fresh budget.
	f.parentCI(domain.CIPassing)
	f.now = f.now.Add(time.Minute)
	f.sweep(t)
	if len(f.msg.msgs) != 1 || !strings.Contains(f.msg.msgs[0], "feature/retrieval") {
		t.Fatalf("msgs = %v, want one notice to rebase onto the parent's branch", f.msg.msgs)
	}
	if plan, _ := f.m.FollowUpPlan(childURL); plan.ParentSettling.Number != 0 {
		t.Fatalf("plan = %+v, want nothing to wait on once the parent settled", plan)
	}
	if log := domain.ParseNudgeLog(f.st.signatures[childURL]); log.FollowUps[domain.MergeConflictNudgeKey(childURL)].Count != 0 {
		t.Fatalf("follow-ups = %+v, want a fresh budget", log.FollowUps)
	}
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want the notice once", f.msg.msgs)
	}
}

// A parent with no CI result yet on a head it just got is still moving for
// parentSettle.
func TestSweepPRFollowUpsWaitsForAParentThatJustPushed(t *testing.T) {
	f := stackedFixture(t)
	f.parentCI(domain.CIUnknown)
	f.sweep(t)
	if plan, _ := f.m.FollowUpPlan(childURL); plan.ParentSettling.Reason != "just pushed" || len(f.msg.msgs) != 0 {
		t.Fatalf("plan = %+v, msgs = %v; want it waiting on a parent that just pushed", plan, f.msg.msgs)
	}
	f.now = f.now.Add(parentSettle)
	f.sweep(t)
	if len(f.msg.msgs) != 1 {
		t.Fatalf("msgs = %v, want one rebase notice once the parent sat %v on its head", f.msg.msgs, parentSettle)
	}
}

// The PR observer's own conflict nudge waits for the parent too.
func TestConflictReactionWaitsForAStackedPRsParentToSettle(t *testing.T) {
	f := stackedFixture(t)
	f.st.signatures[childURL] = ""
	f.sweep(t) // records the stack
	f.msg.msgs = nil
	if err := f.m.ApplyPRObservation(ctx, "immybot-462", ports.PRObservation{Fetched: true, URL: childURL, Number: 11873,
		SourceBranch: "feature/retrieval-ui", TargetBranch: "feature/retrieval", Mergeability: domain.MergeConflicting, CI: domain.CIPassing}); err != nil {
		t.Fatal(err)
	}
	if len(f.msg.msgs) != 0 {
		t.Fatalf("msgs = %v, want no conflict nudge while the parent's CI runs", f.msg.msgs)
	}
}

// A fork PR's head and a default-branch head are not private branches of the
// base repository: a PR targeting a branch of that name is not stacked on
// them, so their CI does not hold its conflict.
func TestSweepPRFollowUpsDoesNotWaitOnAForkOrDefaultBranchHead(t *testing.T) {
	for name, mutate := range map[string]func(*domain.PullRequest){
		"fork head":           func(p *domain.PullRequest) { p.HeadFromFork = true },
		"default-branch head": func(p *domain.PullRequest) { p.HeadIsDefaultBranch = true },
	} {
		t.Run(name, func(t *testing.T) {
			f := stackedFixture(t)
			f.st.signatures[childURL] = ""
			parent := f.st.prs["immybot-347"][0]
			mutate(&parent)
			f.st.prs["immybot-347"] = []domain.PullRequest{parent}
			f.sweep(t)
			if len(f.msg.msgs) != 1 {
				t.Fatalf("msgs = %v, want the conflict raised: the PR is not stacked on %s", f.msg.msgs, name)
			}
			if plan, _ := f.m.FollowUpPlan(childURL); plan.ParentSettling.Number != 0 {
				t.Fatalf("plan = %+v, want nothing to wait on", plan)
			}
		})
	}
}
