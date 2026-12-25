// Package cloudworker hands an agent's ask for a worker in Orchestrator Cloud
// to the desktop app, which is signed in there and starts it (Start), and the
// app's answer back to the agent (Pending, Answer). Nothing here is persisted
// or logged: a request holds the worker's prompt.
package cloudworker

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	// AnswerWait is how long an agent waits for the app's answer.
	AnswerWait = 2 * time.Minute
	// AppFreshFor is how long after its last read the app counts as running.
	AppFreshFor = time.Minute
	// KeptFor is how long an answer is kept for an agent that asks again, and
	// how long the app may still answer a request whose agent has gone.
	KeptFor = 10 * time.Minute
	// MaxWaiting bounds the requests without an answer.
	MaxWaiting = 20
	// MaxPollWait bounds the app's long poll.
	MaxPollWait = 25 * time.Second
)

var (
	// ErrNoApp means that no app reads requests, so nothing started.
	ErrNoApp = errors.New("the Orchestrator app is not running or not signed in to Orchestrator Cloud")
	// ErrUnconfirmed means that the app took the request and did not answer in time.
	ErrUnconfirmed = errors.New("the Orchestrator app has not confirmed the worker in Orchestrator Cloud yet")
	// ErrTooMany means that MaxWaiting requests wait already.
	ErrTooMany = errors.New("too many workers wait for their start in Orchestrator Cloud")
	// ErrUnknownRequest means that no request has that id.
	ErrUnknownRequest = errors.New("no such request")
)

// Worker is the worker an agent asks for.
type Worker struct {
	ProjectID string
	// ClientRequestID is the same when the agent asks for the same worker again.
	ClientRequestID string
	Prompt          string
	DisplayName     string
	Harness         string
	// HarnessAsked says that the agent named the harness, so no other may take its place.
	HarnessAsked    bool
	Model           string
	ReasoningEffort string
	ApprovalMode    string
	RequestedOutput string
	// Asked says that the user, or their setting, wants the worker in Cloud.
	Asked bool
}

// Request is a worker the app has to start.
type Request struct {
	ID          string
	SessionID   string
	RequestedAt time.Time
	Worker
}

// Result is the app's answer: the session in Cloud, or why there is none.
type Result struct {
	SessionID string
	Code      string
	Message   string
	// Full says that the plan has no room for one more worker.
	Full bool
}

type entry struct {
	Request
	read     bool
	waiting  int
	leftAt   time.Time
	result   *Result
	answered chan struct{}
}

// Broker holds the requests and their answers.
type Broker struct {
	mu       sync.Mutex
	now      func() time.Time
	requests []*entry
	readAt   time.Time
	// added is closed, and replaced, when a request comes in.
	added chan struct{}
	// answerWait and appFreshFor are the constants, except in a test.
	answerWait, appFreshFor time.Duration
}

// NewBroker returns an empty broker.
func NewBroker() *Broker {
	return &Broker{now: time.Now, added: make(chan struct{}), answerWait: AnswerWait, appFreshFor: AppFreshFor}
}

func (b *Broker) pruneLocked() {
	now := b.now()
	b.requests = slices.DeleteFunc(b.requests, func(e *entry) bool {
		return e.waiting == 0 && now.Sub(e.leftAt) > KeptFor
	})
}

// Listening says that the app reads requests now. It does while it is signed in
// to Orchestrator Cloud, and Cloud offers workers of this computer's projects.
func (b *Broker) Listening() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.listeningLocked()
}

func (b *Broker) listeningLocked() bool {
	return !b.readAt.IsZero() && b.now().Sub(b.readAt) <= b.appFreshFor
}

// Start hands the worker to the app and waits for its answer. The same session
// and ClientRequestID always mean the same worker: a second call joins the
// first, or returns its answer.
func (b *Broker) Start(ctx context.Context, sessionID string, worker Worker) (Result, error) {
	e, err := b.join(sessionID, worker)
	if err != nil {
		return Result{}, err
	}
	unread := time.NewTimer(b.appFreshFor)
	defer unread.Stop()
	deadline := time.NewTimer(b.answerWait)
	defer deadline.Stop()
	for {
		select {
		case <-e.answered:
		case <-unread.C:
			if b.wasRead(e) {
				continue
			}
		case <-deadline.C:
		case <-ctx.Done():
		}
		return b.leave(ctx, e)
	}
}

func (b *Broker) join(sessionID string, worker Worker) (*entry, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked()
	open := 0
	for _, e := range b.requests {
		if e.SessionID == sessionID && e.ClientRequestID == worker.ClientRequestID {
			e.waiting++
			return e, nil
		}
		if e.result == nil {
			open++
		}
	}
	if !b.listeningLocked() {
		return nil, ErrNoApp
	}
	if open >= MaxWaiting {
		return nil, ErrTooMany
	}
	e := &entry{
		Request: Request{ID: uuid.NewString(), SessionID: sessionID, RequestedAt: b.now(), Worker: worker},
		waiting: 1, answered: make(chan struct{}),
	}
	b.requests = append(b.requests, e)
	close(b.added)
	b.added = make(chan struct{})
	return e, nil
}

func (b *Broker) wasRead(e *entry) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return e.read
}

// leave ends one agent's wait. A request that the app never saw goes with its
// last agent, so nothing can start any more.
func (b *Broker) leave(ctx context.Context, e *entry) (Result, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e.waiting--
	e.leftAt = b.now()
	switch {
	case e.result != nil:
		return *e.result, nil
	case e.read:
		return Result{}, cmp.Or(ctx.Err(), ErrUnconfirmed)
	case e.waiting == 0:
		b.requests = slices.DeleteFunc(b.requests, func(other *entry) bool { return other == e })
	}
	return Result{}, cmp.Or(ctx.Err(), ErrNoApp)
}

// Pending lists the requests without an answer, oldest first. With none, it
// waits up to wait for one.
func (b *Broker) Pending(ctx context.Context, wait time.Duration) []Request {
	timer := time.NewTimer(min(wait, MaxPollWait))
	defer timer.Stop()
	for last := false; ; {
		b.mu.Lock()
		b.pruneLocked()
		pending := []Request{}
		// An app that is gone reads nothing.
		if ctx.Err() == nil {
			b.readAt = b.now()
			for _, e := range b.requests {
				if e.result == nil {
					e.read = true
					pending = append(pending, e.Request)
				}
			}
		}
		added := b.added
		b.mu.Unlock()
		if len(pending) > 0 || last || wait <= 0 {
			return pending
		}
		select {
		case <-added:
		case <-timer.C:
			last = true
		case <-ctx.Done():
			return pending
		}
	}
}

// Answer records what became of a request, and returns the request's project.
// Its first answer stays.
func (b *Broker) Answer(id string, result Result) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked()
	i := slices.IndexFunc(b.requests, func(e *entry) bool { return e.ID == id })
	if i < 0 {
		return "", ErrUnknownRequest
	}
	b.readAt = b.now()
	e := b.requests[i]
	if e.result != nil {
		return e.ProjectID, nil
	}
	result.Message = strings.TrimSpace(result.Message)
	e.result, e.leftAt = &result, b.now()
	// The prompt has done its work.
	e.Worker = Worker{ProjectID: e.ProjectID, ClientRequestID: e.ClientRequestID}
	close(e.answered)
	return e.ProjectID, nil
}
