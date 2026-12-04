// Package attention tracks whether the person is at a desktop app connected to
// this daemon, so their phone is not buzzed for a notification the desktop is
// already showing them.
//
// Each desktop holds a lease it renews while the person is using it (the app is
// focused and the computer has had recent input). Leases are in memory and
// expire on their own, so a desktop that crashes, sleeps or loses its network
// stops holding back phone pushes within one TTL. This is the opposite signal to
// package presence, which tracks which phones have the app open.
package attention

import (
	"sync"
	"time"
)

const (
	// DefaultTTL is how long a lease lasts when the desktop does not ask for a
	// length. The desktop renews every 30s, so one lost renewal does not end it.
	DefaultTTL = 75 * time.Second
	// MaxTTL caps a requested lease, so a desktop that vanishes cannot hold back
	// phone pushes for long.
	MaxTTL = 2 * time.Minute
	// maxClients bounds the map. Client ids come from the request path, so a
	// caller cycling ids must not grow memory without limit.
	maxClients = 64
)

// Tracker records which desktop clients currently hold an attended lease. It
// runs no goroutines: expiry is computed when read.
type Tracker struct {
	mu      sync.Mutex
	clients map[string]time.Time // client id -> lease expiry

	// Now is the clock, injectable so tests control expiry without sleeping.
	Now func() time.Time
}

// NewTracker returns an empty tracker using the wall clock.
func NewTracker() *Tracker {
	return &Tracker{clients: map[string]time.Time{}, Now: time.Now}
}

func (t *Tracker) now() time.Time {
	if t.Now != nil {
		return t.Now()
	}
	return time.Now()
}

// Report records what clientID says about the person. attended starts or renews
// its lease for ttl (DefaultTTL when zero or negative, capped at MaxTTL); not
// attended ends it at once, so walking away is never held back by an old lease.
func (t *Tracker) Report(clientID string, attended bool, ttl time.Duration) {
	if clientID == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !attended {
		delete(t.clients, clientID)
		return
	}
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	ttl = min(ttl, MaxTTL)
	now := t.now()
	t.pruneLocked(now)
	if _, renewing := t.clients[clientID]; !renewing && len(t.clients) >= maxClients {
		t.evictSoonestLocked()
	}
	t.clients[clientID] = now.Add(ttl)
}

// Forget ends clientID's lease, as when the desktop quits.
func (t *Tracker) Forget(clientID string) {
	t.Report(clientID, false, 0)
}

// Attended reports whether any desktop holds a live lease.
func (t *Tracker) Attended() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pruneLocked(t.now())
	return len(t.clients) > 0
}

func (t *Tracker) pruneLocked(now time.Time) {
	for id, expires := range t.clients {
		if !now.Before(expires) {
			delete(t.clients, id)
		}
	}
}

// evictSoonestLocked drops the lease closest to expiry to make room.
func (t *Tracker) evictSoonestLocked() {
	var soonestID string
	var soonest time.Time
	for id, expires := range t.clients {
		if soonestID == "" || expires.Before(soonest) {
			soonestID, soonest = id, expires
		}
	}
	delete(t.clients, soonestID)
}
