// Package cloudmove relays `ao session move` and `ao project move` to and from
// Orchestrator Cloud to the desktop app, which is signed in to Cloud and runs
// the move. Nothing here is persisted: the app keeps what an interrupted move
// needs, and running the move again finishes it.
package cloudmove

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// Kinds of a move's subject.
const (
	KindSession = "session"
	KindProject = "project"
)

// States of a move.
const (
	StateWaiting = "waiting"
	StateMoving  = "moving"
	StateDone    = "done"
	StateFailed  = "failed"
)

// Subject is what moves: a session, or a project with its orchestrator and workers.
type Subject struct {
	Kind string `json:"kind" enum:"session,project"`
	ID   string `json:"id"`
}

// Request is one move for the app to run.
type Request struct {
	ID      string  `json:"id"`
	Subject Subject `json:"subject"`
	// CloudOrgID is the Cloud organization the subject is in, when it moves here. Empty moves it to Cloud.
	CloudOrgID string `json:"cloudOrgId,omitempty" description:"The Cloud organization the subject is in, when it moves to this computer. Absent moves it to Orchestrator Cloud."`
	// ProjectID picks this computer's project for a move here.
	ProjectID string `json:"projectId,omitempty" description:"This computer's project, for a move here."`
	// WaitForSessionID is the session whose turn ends before it moves.
	WaitForSessionID string `json:"waitForSessionId,omitempty" description:"The session whose turn ends before it moves."`
}

// Status is where a move stands.
type Status struct {
	State     string   `json:"state" enum:"waiting,moving,done,failed"`
	Moved     int      `json:"moved"`
	Total     int      `json:"total"`
	Current   string   `json:"current,omitempty" description:"Title of the session moving now."`
	Intake    string   `json:"intake,omitempty" enum:"moved,failed" description:"What became of the project's issue intake."`
	ProjectID string   `json:"projectId,omitempty" description:"The project it moved to."`
	SessionID string   `json:"sessionId,omitempty" description:"The first session that moved, as it is named there."`
	Warnings  []string `json:"warnings,omitempty"`
	Error     string   `json:"error,omitempty"`
	Code      string   `json:"code,omitempty"`
}

func (s Status) active() bool { return s.State == StateWaiting || s.State == StateMoving }

// App is what the app says each time it asks for work.
type App struct {
	SignedIn bool `json:"signedIn" description:"Signed in to Orchestrator Cloud."`
	// Running is the move the app runs now.
	Running string `json:"running,omitempty" description:"ID of the move the app runs now."`
}

// Work is what the app does next.
type Work struct {
	Move *Request `json:"move,omitempty" description:"A move to start."`
	// Cancel is the ID of the running move to cancel.
	Cancel string `json:"cancel,omitempty" description:"ID of the running move to cancel."`
}

// appGone is how long the app may take between two asks before it counts as closed.
const appGone = 5 * time.Second

type move struct {
	req                  Request
	status               Status
	taken, cancel, asked bool
}

// Broker holds the running move and the last one of each subject.
type Broker struct {
	mu       sync.Mutex
	wake     chan struct{}
	parked   int
	seen     time.Time
	signedIn bool
	current  *move
	last     map[Subject]*move
}

// NewBroker returns an empty broker.
func NewBroker() *Broker {
	return &Broker{wake: make(chan struct{}), last: map[Subject]*move{}}
}

func (b *Broker) changedLocked() {
	close(b.wake)
	b.wake = make(chan struct{})
}

func (b *Broker) appOpenLocked() bool {
	return b.parked > 0 || time.Since(b.seen) < appGone
}

// settleLocked ends a running move whose app is gone.
func (b *Broker) settleLocked() {
	if b.current != nil && b.current.status.active() && !b.appOpenLocked() {
		b.interruptLocked()
	}
}

func (b *Broker) interruptLocked() {
	st := &b.current.status
	st.State, st.Code, st.Current = StateFailed, "MOVE_INTERRUPTED", ""
	st.Error = "Orchestrator closed before the move finished. Open it and run the move again to finish it."
}

// Start hands a move to the app, and refuses at once when the app cannot run it.
func (b *Broker) Start(req Request) (Status, error) {
	if req.ID = ""; req.Subject.ID == "" || (req.Subject.Kind != KindSession && req.Subject.Kind != KindProject) {
		return Status{}, apierr.Invalid("INVALID_MOVE", "kind and id are required", nil)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.settleLocked()
	if !b.appOpenLocked() {
		return Status{}, apierr.Conflict("DESKTOP_APP_CLOSED", "The Orchestrator app runs moves to and from Orchestrator Cloud. Open it, then run this again.", nil)
	}
	if !b.signedIn {
		return Status{}, apierr.Conflict("CLOUD_SIGNED_OUT", "The Orchestrator app is not signed in to Orchestrator Cloud. Sign in there, then run this again.", nil)
	}
	if b.current != nil && b.current.status.active() {
		if b.current.req.Subject == req.Subject {
			return b.current.status, nil
		}
		return Status{}, apierr.Conflict("CLOUD_MOVE_RUNNING", "Another move to or from Orchestrator Cloud is running. Run this again when it ends.", nil)
	}
	req.ID = uuid.NewString()
	b.current = &move{req: req, status: Status{State: StateMoving}}
	b.last[req.Subject] = b.current
	b.changedLocked()
	return b.current.status, nil
}

// Status reports the last move of a subject.
func (b *Broker) Status(subject Subject) (Status, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.settleLocked()
	m, ok := b.last[subject]
	if !ok {
		return Status{}, false
	}
	return m.status, true
}

// Cancel asks the app to end a running move and put the session back.
func (b *Broker) Cancel(subject Subject) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.settleLocked()
	m, ok := b.last[subject]
	if !ok || !m.status.active() {
		return apierr.NotFound("NO_MOVE", "No move to or from Orchestrator Cloud is running for it.")
	}
	m.cancel = true
	b.changedLocked()
	return nil
}

// Next waits for work until ctx ends. The app counts as open while it asks.
func (b *Broker) Next(ctx context.Context, app App) Work {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.signedIn = app.SignedIn
	if b.current != nil && b.current.taken && b.current.status.active() && b.current.req.ID != app.Running {
		b.interruptLocked()
	}
	b.parked++
	defer func() {
		b.parked--
		b.seen = time.Now()
	}()
	for {
		if m := b.current; m != nil && m.status.active() {
			switch {
			case !m.taken && ctx.Err() == nil:
				m.taken = true
				req := m.req
				return Work{Move: &req}
			case m.cancel && !m.asked && ctx.Err() == nil:
				m.asked = true
				return Work{Cancel: m.req.ID}
			}
		}
		wake := b.wake
		b.mu.Unlock()
		select {
		case <-ctx.Done():
			b.mu.Lock()
			return Work{}
		case <-wake:
			b.mu.Lock()
		}
	}
}

// Report records where the app's move stands. An ended move keeps its outcome.
func (b *Broker) Report(id string, status Status) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.current == nil || b.current.req.ID != id {
		return apierr.NotFound("NO_MOVE", "No such move is running.")
	}
	if b.current.status.active() {
		b.current.status = status
	}
	return nil
}
