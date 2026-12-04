package lifecycle

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func (f *fakeStore) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	out := make([]domain.SessionRecord, 0, len(f.sessions))
	for _, rec := range f.sessions {
		out = append(out, rec)
	}
	return out, nil
}

func conflictingPR(head string) domain.PullRequest {
	return domain.PullRequest{URL: "pr1", SessionID: "mer-1", Number: 7, Title: "fix it", HeadSHA: head, Mergeability: domain.MergeConflicting}
}

func withActivity(rec domain.SessionRecord, state domain.ActivityState) domain.SessionRecord {
	rec.Activity.State = state
	return rec
}

// A conflict first seen while the agent was stopped got no nudge, and the
// observer never reacts again to an unchanged PR. The sweep starts the agent,
// and once it is back, tells it about the conflict, once.
func TestSweepMergeConflictsResumesAStoppedAgentThenNudgesIt(t *testing.T) {
	m, st, msg := newManager()
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityExited)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	var resumed []domain.SessionID
	resume := func(_ context.Context, id domain.SessionID) error {
		resumed = append(resumed, id)
		st.sessions[id] = withActivity(st.sessions[id], domain.ActivityIdle)
		return nil
	}

	if err := m.SweepMergeConflicts(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if len(resumed) != 1 || len(msg.msgs) != 0 {
		t.Fatalf("first pass should only start the agent: resumed=%v msgs=%v", resumed, msg.msgs)
	}
	if err := m.SweepMergeConflicts(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 1 || !strings.Contains(msg.msgs[0], "merge conflicts on PR #7") {
		t.Fatalf("second pass should nudge the resumed agent once, got %v", msg.msgs)
	}
	// The record says when, for the board.
	got := domain.ParseNudgeLog(st.signatures["pr1"]).MergeConflictNudgedAt("pr1", "head-1")
	if !got.Equal(now) {
		t.Fatalf("conflict nudged at %v, want %v", got, now)
	}

	if err := m.SweepMergeConflicts(ctx, resume); err != nil {
		t.Fatal(err)
	}
	if len(resumed) != 1 || len(msg.msgs) != 1 {
		t.Fatalf("a later pass repeated itself: resumed=%v msgs=%v", resumed, msg.msgs)
	}
}

// Once the agent was told about the conflict on this head, the sweep leaves
// it alone, even if the agent stopped again: that is a person's call now.
func TestSweepMergeConflictsLeavesAConflictTheAgentWasToldAbout(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = working("mer-1")
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}); err != nil {
		t.Fatal(err)
	}
	st.sessions["mer-1"] = withActivity(st.sessions["mer-1"], domain.ActivityExited)
	resumes := 0
	if err := m.SweepMergeConflicts(ctx, func(context.Context, domain.SessionID) error { resumes++; return nil }); err != nil {
		t.Fatal(err)
	}
	if resumes != 0 || len(msg.msgs) != 1 {
		t.Fatalf("resumes=%d msgs=%v, want the reaction's one nudge and no resume", resumes, msg.msgs)
	}
}

// The sweep follows the reaction's rules: nothing with the CI auto-fix switch
// off, and a stopped agent that will not stay up is started a few times only.
func TestSweepMergeConflictsHonoursTheSwitchAndBoundsResumes(t *testing.T) {
	m, st, msg := newManager()
	st.sessions["mer-1"] = withActivity(working("mer-1"), domain.ActivityExited)
	st.prs["mer-1"] = []domain.PullRequest{conflictingPR("head-1")}
	resumes := 0
	resume := func(context.Context, domain.SessionID) error { resumes++; return nil }

	st.prPolicies["pr1"] = false
	if err := m.SweepMergeConflicts(ctx, resume); err != nil || resumes != 0 || len(msg.msgs) != 0 {
		t.Fatalf("switch off: err=%v resumes=%d msgs=%v", err, resumes, msg.msgs)
	}
	st.prPolicies["pr1"] = true
	for range 5 {
		if err := m.SweepMergeConflicts(ctx, resume); err != nil {
			t.Fatal(err)
		}
	}
	if resumes != conflictResumeAttempts {
		t.Fatalf("resumes = %d, want %d for an agent that never comes back", resumes, conflictResumeAttempts)
	}
}
