package domain

import "testing"

func TestNudgeLogFollowUpsExhausted(t *testing.T) {
	log := ParseNudgeLog(`{"followUps":{"comment:pr1:c1":{"head":"h1","count":3},"ci:pr2":{"head":"h1","count":3},"ci:pr1":{"head":"h1","count":2}}}`)
	for _, tc := range []struct {
		pr, head string
		want     bool
	}{
		{"pr1", "h1", true},
		{"pr1", "h2", false}, // a new head starts the count again
		{"pr3", "h1", false},
		{"pr1", "", false},
	} {
		if got := log.FollowUpsExhausted(tc.pr, tc.head); got != tc.want {
			t.Errorf("FollowUpsExhausted(%s, %s) = %v, want %v", tc.pr, tc.head, got, tc.want)
		}
	}
}

// GitHub drops the line of a thread the code moved past; a bot's thread on a
// file is still the agent's to answer.
func TestIsActionableReviewCommentKeepsAnOutdatedBotThread(t *testing.T) {
	if !IsActionableReviewComment(false, true, "a.ts") {
		t.Fatal("bot comment on a file without a line was dropped")
	}
	if IsActionableReviewComment(false, true, " ") || IsActionableReviewComment(true, false, "a.ts") {
		t.Fatal("a bot's PR-level comment or a resolved one counted")
	}
}
