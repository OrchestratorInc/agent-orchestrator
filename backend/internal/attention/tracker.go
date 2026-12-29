// Package attention tracks whether the person is at a computer whose desktop app
// is connected to this daemon, so their phone is not buzzed for a notification
// the desktop is already showing them.
//
// Each desktop holds a lease it renews while the computer has had recent input,
// saying whether the person is using the desktop app itself. Leases are in memory and
// expire on their own, so a desktop that crashes, sleeps or loses its network
// stops holding back phone pushes within one TTL. This is the opposite signal to
// package presence, which tracks which phones have the app open.
package attention

import (
	"slices"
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

// Shows is which of this daemon's notifications a desktop shows the person,
// following its notification settings. The zero value shows every one, as a
// desktop that does not say does.
type Shows struct {
	// None is set when the desktop shows none of them: its notifications are
	// off, or it has muted this daemon's machine.
	None bool
	// MutedKinds are the kinds (domain.NotificationType.Kind) it does not show.
	MutedKinds []string
}

// Kind reports whether a notification of this kind shows.
func (s Shows) Kind(kind string) bool {
	return !s.None && !slices.Contains(s.MutedKinds, kind)
}

type lease struct {
	expires  time.Time
	attended bool
	shows    Shows
}

// Tracker records which desktop clients currently hold a lease, and what each
// shows. It runs no goroutines: expiry is computed when read.
type Tracker struct {
	mu      sync.Mutex
	clients map[string]lease // client id -> lease

	// Now is the clock, injectable so tests control expiry without sleeping.
	Now func() time.Time
}

// NewTracker returns an empty tracker using the wall clock.
func NewTracker() *Tracker {
	return &Tracker{clients: map[string]lease{}, Now: time.Now}
}

func (t *Tracker) now() time.Time {
	if t.Now != nil {
		return t.Now()
	}
	return time.Now()
}

// Report records what clientID says about the person: attended is using the
// desktop app, atComputer is using the computer in any app. Either starts or
// renews its lease for ttl (DefaultTTL when zero or negative, capped at MaxTTL),
// replacing what it shows; neither ends it at once, so walking away is never
// held back by an old lease.
func (t *Tracker) Report(clientID string, attended, atComputer bool, ttl time.Duration, shows Shows) {
	if clientID == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !attended && !atComputer {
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
	shows.MutedKinds = slices.Clone(shows.MutedKinds)
	t.clients[clientID] = lease{expires: now.Add(ttl), attended: attended, shows: shows}
}

// Forget ends clientID's lease, as when the desktop quits.
func (t *Tracker) Forget(clientID string) {
	t.Report(clientID, false, false, 0, Shows{})
}

// Showing reports whether a desktop the person is at shows a notification of
// this kind, so the phone need not.
func (t *Tracker) Showing(kind string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pruneLocked(t.now())
	for _, l := range t.clients {
		if l.shows.Kind(kind) {
			return true
		}
	}
	return false
}

// Attended reports whether the person is using any desktop app connected to this daemon.
func (t *Tracker) Attended() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pruneLocked(t.now())
	for _, l := range t.clients {
		if l.attended {
			return true
		}
	}
	return false
}

func (t *Tracker) pruneLocked(now time.Time) {
	for id, l := range t.clients {
		if !now.Before(l.expires) {
			delete(t.clients, id)
		}
	}
}

// evictSoonestLocked drops the lease closest to expiry to make room.
func (t *Tracker) evictSoonestLocked() {
	var soonestID string
	var soonest time.Time
	for id, l := range t.clients {
		if soonestID == "" || l.expires.Before(soonest) {
			soonestID, soonest = id, l.expires
		}
	}
	delete(t.clients, soonestID)
}
