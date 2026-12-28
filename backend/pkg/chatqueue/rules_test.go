package chatqueue

import (
	"testing"
	"time"
)

func TestRules(t *testing.T) {
	now := time.Unix(100, 0)
	past, future := now.Add(-time.Second), now.Add(time.Second)
	cases := []struct {
		name      string
		got, want bool
	}{
		{"completed releases queue", ReleaseQueueAfterTurn("completed", false, false), true},
		{"first failure holds queue", ReleaseQueueAfterTurn("failed", false, false), false},
		{"explicit stop holds queue", ReleaseQueueAfterTurn("interrupted", false, false), false},
		{"internal stop releases queue", ReleaseQueueAfterTurn("interrupted", true, false), true},
		{"internal failure still holds queue", ReleaseQueueAfterTurn("failed", true, false), false},
		{"silent prompt releases queue", ReleaseQueueAfterTurn("failed", false, true), true},
		{"resume opted out", UsageResumeDue(false, &past, false, now), false},
		{"reset unknown", UsageResumeDue(true, nil, false, now), false},
		{"current account unverified", UsageResumeDue(true, &past, true, now), false},
		{"reset future", UsageResumeDue(true, &future, false, now), false},
		{"reset due", UsageResumeDue(true, &now, false, now), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.got != tc.want {
				t.Fatalf("got %v, want %v", tc.got, tc.want)
			}
		})
	}
}
