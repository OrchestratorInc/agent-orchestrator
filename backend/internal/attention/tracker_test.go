package attention

import (
	"fmt"
	"testing"
	"time"
)

func newTestTracker() (*Tracker, *time.Time) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	tr := NewTracker()
	tr.Now = func() time.Time { return now }
	return tr, &now
}

func TestEmptyTrackerIsNotAttended(t *testing.T) {
	tr, _ := newTestTracker()
	if tr.Attended() {
		t.Fatal("empty tracker reports attended")
	}
}

func TestLeaseLastsItsTTL(t *testing.T) {
	tr, now := newTestTracker()
	tr.Report("desk", true, 30*time.Second)
	*now = now.Add(29 * time.Second)
	if !tr.Attended() {
		t.Fatal("lease ended before its TTL")
	}
	*now = now.Add(time.Second)
	if tr.Attended() {
		t.Fatal("lease outlived its TTL")
	}
}

func TestRenewalExtendsTheLease(t *testing.T) {
	tr, now := newTestTracker()
	tr.Report("desk", true, 30*time.Second)
	*now = now.Add(20 * time.Second)
	tr.Report("desk", true, 30*time.Second)
	*now = now.Add(20 * time.Second)
	if !tr.Attended() {
		t.Fatal("renewed lease expired at the first TTL")
	}
}

func TestNotAttendedEndsTheLeaseAtOnce(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("desk", true, time.Minute)
	tr.Report("desk", false, 0)
	if tr.Attended() {
		t.Fatal("not-attended report left the lease running")
	}
}

func TestForgetEndsOnlyThatClient(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("laptop", true, time.Minute)
	tr.Report("desk", true, time.Minute)
	tr.Forget("laptop")
	if !tr.Attended() {
		t.Fatal("forgetting one desktop ended another's lease")
	}
	tr.Forget("desk")
	if tr.Attended() {
		t.Fatal("no desktop holds a lease, want not attended")
	}
}

func TestTTLDefaultsAndCaps(t *testing.T) {
	tr, now := newTestTracker()
	tr.Report("default", true, 0)
	*now = now.Add(DefaultTTL - time.Second)
	if !tr.Attended() {
		t.Fatal("zero TTL did not default to DefaultTTL")
	}
	*now = now.Add(time.Second)
	if tr.Attended() {
		t.Fatal("default lease outlived DefaultTTL")
	}

	tr.Report("greedy", true, time.Hour)
	*now = now.Add(MaxTTL)
	if tr.Attended() {
		t.Fatal("requested TTL was not capped at MaxTTL")
	}
}

func TestEmptyClientIDIsIgnored(t *testing.T) {
	tr, _ := newTestTracker()
	tr.Report("", true, time.Minute)
	if tr.Attended() {
		t.Fatal("empty client id created a lease")
	}
}

func TestClientCountIsBounded(t *testing.T) {
	tr, _ := newTestTracker()
	for i := range maxClients + 10 {
		tr.Report(fmt.Sprintf("c%d", i), true, time.Minute)
	}
	tr.mu.Lock()
	n := len(tr.clients)
	tr.mu.Unlock()
	if n > maxClients {
		t.Fatalf("tracker holds %d clients, want at most %d", n, maxClients)
	}
	if !tr.Attended() {
		t.Fatal("newest leases were evicted")
	}
}
