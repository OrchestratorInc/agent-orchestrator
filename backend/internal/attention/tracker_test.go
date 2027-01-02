package attention

import (
	"fmt"
	"testing"
	"time"
)

// attended reports whether a desktop in use shows a needs-input notification,
// which a desktop that says nothing about its settings does.
func attended(tr *Tracker) bool { return tr.Showing("needs_input") }

func newTestTracker() (*Tracker, *time.Time) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	tr := NewTracker()
	tr.Now = func() time.Time { return now }
	return tr, &now
}

func TestEmptyTrackerIsNotAttended(t *testing.T) {
	tr, _ := newTestTracker()
	if attended(tr) {
		t.Fatal("empty tracker reports attended")
	}
}

func TestLeaseLastsItsTTL(t *testing.T) {
	tr, now := newTestTracker()
	tr.Report("desk", true, true, 30*time.Second, Shows{})
	*now = now.Add(29 * time.Second)
	if !attended(tr) {
		t.Fatal("lease ended before its TTL")
	}
	*now = now.Add(time.Second)
	if attended(tr) {
		t.Fatal("lease outlived its TTL")
	}
}

func TestRenewalExtendsTheLease(t *testing.T) {
	tr, now := newTestTracker()
	tr.Report("desk", true, true, 30*time.Second, Shows{})
	*now = now.Add(20 * time.Second)
	tr.Report("desk", true, true, 30*time.Second, Shows{})
	*now = now.Add(20 * time.Second)
	if !attended(tr) {
		t.Fatal("renewed lease expired at the first TTL")
	}
}

func TestNotAttendedEndsTheLeaseAtOnce(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("desk", true, true, time.Minute, Shows{})
	tr.Report("desk", false, false, 0, Shows{})
	if attended(tr) {
		t.Fatal("not-attended report left the lease running")
	}
}

func TestForgetEndsOnlyThatClient(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("laptop", true, true, time.Minute, Shows{})
	tr.Report("desk", true, true, time.Minute, Shows{})
	tr.Forget("laptop")
	if !attended(tr) {
		t.Fatal("forgetting one desktop ended another's lease")
	}
	tr.Forget("desk")
	if attended(tr) {
		t.Fatal("no desktop holds a lease, want not attended")
	}
}

func TestTTLDefaultsAndCaps(t *testing.T) {
	tr, now := newTestTracker()
	tr.Report("default", true, true, 0, Shows{})
	*now = now.Add(DefaultTTL - time.Second)
	if !attended(tr) {
		t.Fatal("zero TTL did not default to DefaultTTL")
	}
	*now = now.Add(time.Second)
	if attended(tr) {
		t.Fatal("default lease outlived DefaultTTL")
	}

	tr.Report("greedy", true, true, time.Hour, Shows{})
	*now = now.Add(MaxTTL)
	if attended(tr) {
		t.Fatal("requested TTL was not capped at MaxTTL")
	}
}

func TestEmptyClientIDIsIgnored(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("", true, true, time.Minute, Shows{})
	if attended(tr) {
		t.Fatal("empty client id created a lease")
	}
}

func TestClientCountIsBounded(t *testing.T) {
	tr, _ := newTestTracker()
	for i := range maxClients + 10 {
		tr.Report(fmt.Sprintf("c%d", i), true, true, time.Minute, Shows{})
	}
	tr.mu.Lock()
	n := len(tr.clients)
	tr.mu.Unlock()
	if n > maxClients {
		t.Fatalf("tracker holds %d clients, want at most %d", n, maxClients)
	}
	if !attended(tr) {
		t.Fatal("newest leases were evicted")
	}
}

func TestShowingFollowsWhatTheDesktopShows(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("desk", true, true, time.Minute, Shows{MutedKinds: []string{"pr_merged"}})
	if !tr.Showing("needs_input") {
		t.Fatal("a kind the desktop shows was not held back")
	}
	if tr.Showing("pr_merged") {
		t.Fatal("a kind muted on the desktop was held back from the phone")
	}
	// Notifications off on the desktop, or this machine muted there.
	tr.Report("desk", true, true, time.Minute, Shows{None: true})
	if tr.Showing("needs_input") {
		t.Fatal("a desktop showing nothing held back the phone")
	}
	// Any desktop that shows it is enough.
	tr.Report("laptop", true, true, time.Minute, Shows{})
	if !tr.Showing("needs_input") {
		t.Fatal("a second desktop showing everything did not hold back the phone")
	}
}

func TestAnotherAppHoldsThePhoneWithoutCountingAsAttended(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("desk", false, true, time.Minute, Shows{})
	if !tr.Showing("needs_input") {
		t.Fatal("the phone was not held back while the person is at the computer")
	}
	if tr.Attended() {
		t.Fatal("using another app counted as using the desktop app")
	}
}

func TestReportKeepsItsOwnCopyOfMutedKinds(t *testing.T) {
	tr, _ := newTestTracker()
	muted := []string{"pr_merged"}
	tr.Report("desk", true, true, time.Minute, Shows{MutedKinds: muted})
	muted[0] = "needs_input"
	if tr.Showing("pr_merged") || !tr.Showing("needs_input") {
		t.Fatal("the tracker shares the caller's slice")
	}
}
