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

func TestWakeOutcomeConfigDefaultsAndLimits(t *testing.T) {
	var c ProjectConfig
	if c.Digest.MaxItemsOrDefault() != 8 || c.Digest.MaxAgeOrDefault() != 4*time.Hour || c.Digest.DoneMaxAgeOrDefault() != time.Hour ||
		c.Tell.MaxPerHourOrDefault() != 3 || c.Retention.ReportsDaysOrDefault() != 60 {
		t.Fatalf("defaults = %+v", c)
	}
	for _, bad := range []ProjectConfig{
		{Digest: DigestConfig{MaxAge: "soon"}},
		{Digest: DigestConfig{DoneMaxAge: "30s"}},
		{Tell: TellConfig{MaxPerHour: -1}},
		{Retention: RetentionConfig{ReportsDays: 10}},
		{Retention: RetentionConfig{ReportsDays: 120}},
	} {
		if bad.validateWakeOutcomes() == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
	if err := (ProjectConfig{Digest: DigestConfig{MaxItems: 5, MaxAge: "2h", DoneMaxAge: "30m"}, Retention: RetentionConfig{ReportsDays: 30}}).validateWakeOutcomes(); err != nil {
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
