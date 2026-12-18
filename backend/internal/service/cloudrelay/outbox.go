// Package cloudrelay holds the messages agents send to sessions that moved to
// Orchestrator Cloud until the desktop app, which is signed in to AO Cloud
// where the agents are not, posts them to the Cloud session. The app claims
// them on a poll it already runs and posts each under its id as the
// idempotency key. Nothing here is persisted: a daemon restart drops them.
package cloudrelay

import (
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	// MessageTTL is how long a message waits for the app before it is dropped.
	MessageTTL = 30 * time.Minute
	// ClaimLease is how long a claimed message stays with the app before it
	// can be claimed again, in case the app quit while posting it.
	ClaimLease = time.Minute
	// AppFreshFor is how recently the app must have claimed for it to count
	// as relaying. It claims every few seconds while it runs and is signed in.
	AppFreshFor = 2 * time.Minute
	// MaxAttempts bounds how often a message that failed to post is offered again.
	MaxAttempts = 5
	// MaxTextBytes is the most a relayed message carries.
	MaxTextBytes = 16 << 10
	// maxMessages bounds the messages kept.
	maxMessages = 200
	// updateKeptFor is how long an update from AO Cloud is remembered, so a
	// change two app windows both see reaches the orchestrator once.
	updateKeptFor = 10 * time.Minute
	maxUpdates    = 500
)

// Outcomes the app records for a claimed message.
const (
	OutcomeDelivered = "delivered"
	OutcomeFailed    = "failed"
	OutcomeRefused   = "refused"
)

var (
	// ErrInvalidMessage means the message names no session or has no text.
	ErrInvalidMessage = errors.New("a relayed message needs its session, its Cloud session and its text")
	// ErrUnknownMessage means no pending message has that id.
	ErrUnknownMessage = errors.New("no such relayed message")
	// ErrInvalidOutcome means the outcome is not one the app records.
	ErrInvalidOutcome = errors.New("unknown outcome")
)

// Message is one message for the Cloud session a local session moved to.
type Message struct {
	ID string
	// SessionID is the local session the sender addressed.
	SessionID      string
	OrgID          string
	CloudSessionID string
	Text           string
	QueuedAt       time.Time
	Attempts       int
	claimedUntil   time.Time
}

// Outbox holds the messages waiting for the app.
type Outbox struct {
	mu        sync.Mutex
	now       func() time.Time
	newID     func() string
	messages  []Message
	claimedAt time.Time
	updates   map[string]time.Time
}

// NewOutbox returns an empty outbox.
func NewOutbox() *Outbox {
	return &Outbox{now: time.Now, newID: randomID, updates: map[string]time.Time{}}
}

func randomID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return strings.ReplaceAll(time.Now().UTC().Format("20060102T150405.000000000"), ".", "")
	}
	return hex.EncodeToString(b[:])
}

func (o *Outbox) pruneLocked(now time.Time) {
	o.messages = slices.DeleteFunc(o.messages, func(m Message) bool { return now.Sub(m.QueuedAt) > MessageTTL })
	if len(o.messages) > maxMessages {
		o.messages = slices.Clone(o.messages[len(o.messages)-maxMessages:])
	}
}

// AppRelaying reports whether the app claimed recently, so a message queued
// now is relayed within seconds.
func (o *Outbox) AppRelaying() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return !o.claimedAt.IsZero() && o.now().Sub(o.claimedAt) <= AppFreshFor
}

// Enqueue queues a message for the app, oldest first.
func (o *Outbox) Enqueue(msg Message) (Message, error) {
	msg.Text = strings.TrimSpace(msg.Text)
	if msg.SessionID == "" || msg.OrgID == "" || msg.CloudSessionID == "" || msg.Text == "" || len(msg.Text) > MaxTextBytes {
		return Message{}, ErrInvalidMessage
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	msg.ID, msg.QueuedAt, msg.Attempts, msg.claimedUntil = o.newID(), now, 0, time.Time{}
	o.messages = append(o.messages, msg)
	o.pruneLocked(now)
	return msg, nil
}

// Claim hands the app the messages no claim holds, oldest first, and holds
// them for ClaimLease. It also records that the app is relaying.
func (o *Outbox) Claim() []Message {
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	o.claimedAt = now
	o.pruneLocked(now)
	claimed := []Message{}
	for i := range o.messages {
		m := &o.messages[i]
		if now.Before(m.claimedUntil) {
			continue
		}
		m.claimedUntil = now.Add(ClaimLease)
		claimed = append(claimed, *m)
	}
	return claimed
}

// Resolve records what became of a claimed message. A delivered or refused
// message leaves the outbox; a failed one is offered again at the next claim,
// up to MaxAttempts times.
func (o *Outbox) Resolve(id, outcome string) (Message, error) {
	if outcome != OutcomeDelivered && outcome != OutcomeFailed && outcome != OutcomeRefused {
		return Message{}, ErrInvalidOutcome
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.pruneLocked(o.now())
	i := slices.IndexFunc(o.messages, func(m Message) bool { return m.ID == id })
	if i < 0 {
		return Message{}, ErrUnknownMessage
	}
	m := &o.messages[i]
	m.Attempts++
	resolved := *m
	if outcome == OutcomeFailed && m.Attempts < MaxAttempts {
		m.claimedUntil = time.Time{}
		return resolved, nil
	}
	o.messages = slices.Delete(o.messages, i, i+1)
	return resolved, nil
}

// FirstUpdate reports whether an update from AO Cloud is new, and remembers it.
func (o *Outbox) FirstUpdate(key string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	now := o.now()
	for k, at := range o.updates {
		if now.Sub(at) > updateKeptFor {
			delete(o.updates, k)
		}
	}
	if _, seen := o.updates[key]; seen {
		return false
	}
	if len(o.updates) < maxUpdates {
		o.updates[key] = now
	}
	return true
}
