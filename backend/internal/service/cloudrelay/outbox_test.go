package cloudrelay

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }
func ids(messages []Message) (out []string) {
	for _, m := range messages {
		out = append(out, m.ID)
	}
	return out
}

func newTestOutbox() (*Outbox, *clock) {
	c := &clock{t: time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)}
	n := 0
	o := NewOutbox()
	o.now = c.now
	o.newID = func() string { n++; return fmt.Sprintf("m%d", n) }
	return o, c
}

func message(text string) Message {
	return Message{SessionID: "app-7", OrgID: "org-1", CloudSessionID: "cloud-9", Text: text}
}

func TestEnqueueRefusesAnIncompleteMessage(t *testing.T) {
	o, _ := newTestOutbox()
	for name, m := range map[string]Message{
		"no session":       {OrgID: "org-1", CloudSessionID: "cloud-9", Text: "x"},
		"no org":           {SessionID: "app-7", CloudSessionID: "cloud-9", Text: "x"},
		"no cloud session": {SessionID: "app-7", OrgID: "org-1", Text: "x"},
		"blank text":       message("  \n"),
		"too long":         message(strings.Repeat("x", MaxTextBytes+1)),
	} {
		if _, err := o.Enqueue(m); !errors.Is(err, ErrInvalidMessage) {
			t.Errorf("%s: err = %v, want ErrInvalidMessage", name, err)
		}
	}
	if got := o.Claim(); len(got) != 0 {
		t.Fatalf("claimed %v, want nothing", got)
	}
}

// The app claims the waiting messages oldest first; a claim holds them for a
// lease, so a poll that lands while one is posting does not post it again.
func TestClaimHoldsMessagesUntilResolvedOrTheLeaseEnds(t *testing.T) {
	o, c := newTestOutbox()
	first, _ := o.Enqueue(message("one"))
	second, _ := o.Enqueue(message("two"))
	if got := ids(o.Claim()); len(got) != 2 || got[0] != first.ID || got[1] != second.ID {
		t.Fatalf("claimed %v, want both, oldest first", got)
	}
	if got := o.Claim(); len(got) != 0 {
		t.Fatalf("claimed %v again inside the lease", ids(got))
	}
	if _, err := o.Resolve(first.ID, OutcomeDelivered); err != nil {
		t.Fatal(err)
	}
	c.advance(ClaimLease + time.Second)
	if got := ids(o.Claim()); len(got) != 1 || got[0] != second.ID {
		t.Fatalf("claimed %v after the lease, want only the unresolved message", got)
	}
	if _, err := o.Resolve(first.ID, OutcomeDelivered); !errors.Is(err, ErrUnknownMessage) {
		t.Fatalf("resolving a delivered message again: err = %v, want ErrUnknownMessage", err)
	}
}

// A failed post is offered at the next claim, up to MaxAttempts; a refused
// one leaves at once.
func TestResolveRetriesFailuresAndDropsRefusals(t *testing.T) {
	o, _ := newTestOutbox()
	failing, _ := o.Enqueue(message("flaky"))
	refused, _ := o.Enqueue(message("wrong session"))
	o.Claim()
	if _, err := o.Resolve(refused.ID, OutcomeRefused); err != nil {
		t.Fatal(err)
	}
	for attempt := 1; attempt <= MaxAttempts; attempt++ {
		if _, err := o.Resolve(failing.ID, OutcomeFailed); err != nil {
			t.Fatalf("attempt %d: %v", attempt, err)
		}
		got := ids(o.Claim())
		if attempt < MaxAttempts && (len(got) != 1 || got[0] != failing.ID) {
			t.Fatalf("after %d failures claimed %v, want the failing message again", attempt, got)
		}
		if attempt == MaxAttempts && len(got) != 0 {
			t.Fatalf("after %d failures claimed %v, want it dropped", attempt, got)
		}
	}
	if _, err := o.Resolve(failing.ID, "lost"); !errors.Is(err, ErrInvalidOutcome) {
		t.Fatalf("err = %v, want ErrInvalidOutcome", err)
	}
}

// A message the app never picks up expires; the app counts as relaying only
// while it claims.
func TestMessagesExpireAndTheAppMustBeClaiming(t *testing.T) {
	o, c := newTestOutbox()
	if o.AppRelaying() {
		t.Fatal("relaying before any claim")
	}
	o.Claim()
	if !o.AppRelaying() {
		t.Fatal("not relaying right after a claim")
	}
	if _, err := o.Enqueue(message("late")); err != nil {
		t.Fatal(err)
	}
	c.advance(MessageTTL + time.Second)
	if o.AppRelaying() {
		t.Fatal("still relaying long after the last claim")
	}
	if got := o.Claim(); len(got) != 0 {
		t.Fatalf("claimed %v, want the expired message gone", ids(got))
	}
}

func TestFirstUpdateTellsEachChangeOnce(t *testing.T) {
	o, c := newTestOutbox()
	if !o.FirstUpdate("cloud-9 turn_ended t1") || o.FirstUpdate("cloud-9 turn_ended t1") {
		t.Fatal("the same update was not told exactly once")
	}
	if !o.FirstUpdate("cloud-9 turn_ended t2") {
		t.Fatal("a new update was dropped")
	}
	c.advance(updateKeptFor + time.Second)
	if !o.FirstUpdate("cloud-9 turn_ended t1") {
		t.Fatal("an update was remembered past updateKeptFor")
	}
}
