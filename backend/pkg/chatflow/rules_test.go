package chatflow

import (
	"reflect"
	"testing"
	"time"
)

func TestRules(t *testing.T) {
	now := time.Unix(100, 0)
	past, future := now.Add(-time.Second), now.Add(time.Second)
	cases := []struct {
		name      string
		got, want any
	}{
		{"identity", PayloadHash(nil), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"},
		{"same identity", DuplicateMatches("a", "a", false), true},
		{"changed identity cannot use legacy match", DuplicateMatches("a", "b", true), false},
		{"legacy matching receipt", DuplicateMatches("", "a", true), true},
		{"legacy conflicting receipt", DuplicateMatches("", "a", false), false},
		{"typed priority", QueuePriority(true, true), 0},
		{"resumed priority", QueuePriority(false, true), 1},
		{"background priority", QueuePriority(false, false), 2},
		{"free controller claims", ClaimQueuedAllowed(false, false, false), true},
		{"held queue waits", ClaimQueuedAllowed(true, false, false), false},
		{"busy controller waits", ClaimQueuedAllowed(false, true, false), false},
		{"paused dispatch waits", ClaimQueuedAllowed(false, false, true), false},
		{"empty queue", BatchSize(nil, false), 0},
		{"first boundary still runs", BatchSize([]BatchEntry{{Boundary: true}, {}, {Boundary: true}}, false), 2},
		{"typed prefix", BatchSize([]BatchEntry{{UserSent: true}, {UserSent: true}, {}}, true), 2},
		{"background prefix", BatchSize([]BatchEntry{{}, {UserSent: true}, {}}, true), 3},
		{"resumed request alone", BatchSize([]BatchEntry{{Resumed: true}, {}}, true), 1},
		{"ordinary resume marker does not split batch", BatchSize([]BatchEntry{{Resumed: true}, {}}, false), 2},
		{"completed releases queue", ReleaseQueueAfterTurn("completed", false, false), true},
		{"first failure holds queue", ReleaseQueueAfterTurn("failed", false, false), false},
		{"explicit stop holds queue", ReleaseQueueAfterTurn("interrupted", false, false), false},
		{"internal stop releases queue", ReleaseQueueAfterTurn("interrupted", true, false), true},
		{"internal failure still holds queue", ReleaseQueueAfterTurn("failed", true, false), false},
		{"silent prompt releases queue", ReleaseQueueAfterTurn("failed", false, true), true},
		{"failed source", RetrySourceEligible("failed", false), true},
		{"rollback is not retryable", RetrySourceEligible("failed", true), false},
		{"stopped source", RetrySourceEligible("interrupted", false), false},
		{"human retry", RetryPromptDecision(true, "human", true), RetryAllowed},
		{"automation retry", RetryPromptDecision(true, "automation", true), RetryAllowed},
		{"stale branch before uncertain delivery", RetryPromptDecision(false, "human", false), RetryStaleBranch},
		{"unowned prompt before uncertain delivery", RetryPromptDecision(true, "daemon", false), RetryNotAuthored},
		{"uncertain delivery cannot retry", RetryPromptDecision(true, "human", false), RetryUncertain},
		{"resume opted out", UsageResumeDue(false, &past, false, now), false},
		{"reset unknown", UsageResumeDue(true, nil, false, now), false},
		{"current account unverified", UsageResumeDue(true, &past, true, now), false},
		{"reset future", UsageResumeDue(true, &future, false, now), false},
		{"reset due", UsageResumeDue(true, &now, false, now), true},
		{"accepted steer", SteerResult(true, false), SteerDelivered},
		{"refused steer returns to queue", SteerResult(false, true), SteerReleased},
		{"unknown steer held without resend", SteerResult(false, false), SteerHeld},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if !reflect.DeepEqual(tc.got, tc.want) {
				t.Fatalf("got %v, want %v", tc.got, tc.want)
			}
		})
	}
}
