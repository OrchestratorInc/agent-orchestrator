package domain

import (
	"strings"
	"testing"
	"time"
)

func TestSplitTellKeepsTwoSentencesUpTo300Characters(t *testing.T) {
	for _, tc := range []struct{ in, tell, rest string }{
		{"B needs you.", "B needs you.", ""},
		{"B is blocked. I recommend Postgres. The schema needs JSON.", "B is blocked. I recommend Postgres.", "The schema needs JSON."},
		{"Version 1.2 shipped. Next is docs.", "Version 1.2 shipped. Next is docs.", ""},
		{"First line\nsecond line", "First line", "second line"},
		{"## Summary\n\nB needs a region. Use eu-west? It is closest.", "B needs a region. Use eu-west?", "## Summary\n\nIt is closest."},
		{"- A is done\n- B is done\n\nMerge both?", "Merge both?", "- A is done\n- B is done"},
		{"1. Merge A\n2. Merge B", "Merge A", "2. Merge B"},
		{"## B needs you", "B needs you", ""},
	} {
		tell, rest := SplitTell(tc.in)
		if tell != tc.tell || rest != tc.rest {
			t.Errorf("SplitTell(%q) = %q, %q; want %q, %q", tc.in, tell, rest, tc.tell, tc.rest)
		}
	}
	long := strings.Repeat("word ", 100)
	tell, rest := SplitTell(long)
	if len([]rune(tell)) > MaxTellCharacters+1 || rest == "" || !strings.HasSuffix(tell, "…") {
		t.Fatalf("long tell = %q (%d), rest %d", tell, len(tell), len(rest))
	}
}

func TestSplitTellNeverCutsALink(t *testing.T) {
	artifact := "[before and after](ao://sessions/orchestrators-issue-triage/orchestrators-issue-triage-13/artifacts/pr-12322-before-after.png)"
	pr := "[#12322](https://github.com/OrchestratorInc/agent-orchestrator/pull/12322)"
	// Longer than a tell as written, shorter as shown: the links stay in it.
	short := "The repo picker changes are ready on " + pr + ", with checks passing and nothing merged: " + artifact + "."
	if tell, rest := SplitTell(short + "\n\nThe V2 pickers changed."); tell != short || rest != "The V2 pickers changed." {
		t.Fatalf("tell = %q, rest = %q", tell, rest)
	}
	// Too long even as shown: the cut falls before the link, not inside it.
	long := strings.Repeat("word ", 46) + "see the " + artifact + " for it."
	tell, rest := SplitTell(long)
	if !strings.HasSuffix(tell, "…") || strings.Contains(tell, "[") || !strings.HasPrefix(rest, artifact) {
		t.Fatalf("tell = %q, rest = %q", tell, rest)
	}
	// A line break or a sentence end inside a link's text does not end the tell.
	wrapped := "Done: [before and\nafter v1. final](ao://sessions/p/s/artifacts/a.png) is up."
	if tell, rest := SplitTell(wrapped); tell != wrapped || rest != "" {
		t.Fatalf("tell = %q, rest = %q", tell, rest)
	}
	// A link too long to fit that opens the message is the tell, not an empty one.
	opening := "[" + strings.Repeat("word ", 50) + "ready](ao://sessions/p/s/artifacts/a.png)"
	if tell, rest := SplitTell(opening + ". More."); tell != opening+"…" || rest != ". More." {
		t.Fatalf("tell = %q, rest = %q", tell, rest)
	}
}

func TestWakeOutcomeConfigDefaultsAndLimits(t *testing.T) {
	var c ProjectConfig
	if c.Digest.Enabled || c.Retention.ReportsDaysOrDefault() != 60 {
		t.Fatalf("defaults = %+v", c)
	}
	for _, bad := range []ProjectConfig{
		{Retention: RetentionConfig{ReportsDays: 10}},
		{Retention: RetentionConfig{ReportsDays: 120}},
	} {
		if bad.validateWakeOutcomes() == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
	if err := (ProjectConfig{Digest: DigestConfig{Enabled: true}, Retention: RetentionConfig{ReportsDays: 30}}).validateWakeOutcomes(); err != nil {
		t.Fatal(err)
	}
}

func TestUserFollowUpValidation(t *testing.T) {
	now := time.Now()
	base := OrchestratorFollowUp{ID: "fu_1", ProjectID: "p", Instruction: "x", CreatedAt: now, TargetKind: FollowUpTargetUser, MaxAttempts: 1}
	ok := []OrchestratorFollowUp{}
	nudge := base
	nudge.Kind, nudge.FireMode, nudge.DueAt, nudge.MatchEvent = FollowUpTimer, FollowUpUnlessEventBy, now.Add(time.Hour), FollowUpQuestionAnswered
	watch := base
	watch.Kind, watch.FireMode, watch.MatchEvent = FollowUpEventWatch, FollowUpOnEvent, FollowUpUserReturned
	ok = append(ok, nudge, watch)
	for _, f := range ok {
		if err := f.Validate(); err != nil {
			t.Errorf("rejected %+v: %v", f, err)
		}
	}
	withWorker := nudge
	withWorker.TargetSessionID = "w-1"
	noEvent := nudge
	noEvent.MatchEvent = ""
	tooMany := nudge
	tooMany.MaxAttempts = MaxFollowUpAttempts + 1
	for _, f := range []OrchestratorFollowUp{withWorker, noEvent, tooMany} {
		if f.Validate() == nil {
			t.Errorf("accepted %+v", f)
		}
	}
}
