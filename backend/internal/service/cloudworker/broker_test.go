package cloudworker

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

type answer struct {
	Result
	err error
}

type rig struct {
	*Broker
	t  *testing.T
	mu sync.Mutex
	at time.Time
}

func newRig(t *testing.T) *rig {
	r := &rig{Broker: NewBroker(), t: t, at: time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)}
	r.now = func() time.Time {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.at
	}
	return r
}

func (r *rig) later(d time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.at = r.at.Add(d)
}

func (r *rig) app() []Request { return r.Pending(context.Background(), 0) }

// ask starts a worker in the background and returns once it waits.
func (r *rig) ask(ctx context.Context, session, key string) <-chan answer {
	r.t.Helper()
	waiting := func() int {
		r.Broker.mu.Lock()
		defer r.Broker.mu.Unlock()
		n := 0
		for _, e := range r.requests {
			n += e.waiting
		}
		return n
	}
	before, out := waiting(), make(chan answer, 1)
	go func() {
		result, err := r.Start(ctx, session, Worker{ProjectID: "web", ClientRequestID: key, Prompt: "Fix " + key, Asked: true})
		out <- answer{result, err}
	}()
	for end := time.Now().Add(5 * time.Second); waiting() == before; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			r.t.Fatal("the request does not wait")
		}
	}
	return out
}

func (r *rig) got(from <-chan answer) answer {
	r.t.Helper()
	select {
	case a := <-from:
		return a
	case <-time.After(5 * time.Second):
		r.t.Fatal("no answer")
		return answer{}
	}
}

func TestTheAppStartsAWorkerOnce(t *testing.T) {
	r := newRig(t)
	r.app()
	first := r.ask(context.Background(), "web-1", "k1")
	joined := r.ask(context.Background(), "web-1", "k1")
	listed := r.app()
	if len(listed) != 1 || listed[0].SessionID != "web-1" || listed[0].Prompt != "Fix k1" || !listed[0].Asked || !listed[0].RequestedAt.Equal(r.at) {
		t.Fatalf("the app reads %+v", listed)
	}
	if again := r.app(); len(again) != 1 || again[0].ID != listed[0].ID {
		t.Errorf("an app that restarts reads %+v", again)
	}
	for _, id := range []string{"c-1", "c-2"} {
		if project, err := r.Answer(listed[0].ID, Result{SessionID: id}); err != nil || project != "web" {
			t.Fatal(project, err)
		}
	}
	for _, from := range []<-chan answer{first, joined} {
		if a := r.got(from); a.err != nil || a.SessionID != "c-1" {
			t.Errorf("answer = %+v", a)
		}
	}
	if left := r.app(); len(left) != 0 {
		t.Errorf("the app still reads %+v", left)
	}

	r.later(KeptFor)
	if a, err := r.Start(context.Background(), "web-1", Worker{ClientRequestID: "k1"}); err != nil || a.SessionID != "c-1" {
		t.Errorf("asked again = %+v, %v", a, err)
	}
	r.app()
	r.ask(context.Background(), "web-2", "k1")
	if listed = r.app(); len(listed) != 1 || listed[0].SessionID != "web-2" {
		t.Errorf("another session with the same key: %+v", listed)
	}
}

func TestAnAnswerIsKeptForAWhile(t *testing.T) {
	r := newRig(t)
	r.app()
	from := r.ask(context.Background(), "web-1", "k1")
	id := r.app()[0].ID
	if _, err := r.Answer(id, Result{Code: "WORKER_SLOTS_FULL", Message: " No room. ", Full: true}); err != nil {
		t.Fatal(err)
	}
	if a := r.got(from); a.err != nil || a.Result != (Result{Code: "WORKER_SLOTS_FULL", Message: "No room.", Full: true}) {
		t.Errorf("answer = %+v", a)
	}
	r.later(KeptFor + time.Second)
	if _, err := r.Answer(id, Result{SessionID: "c-1"}); !errors.Is(err, ErrUnknownRequest) {
		t.Errorf("an answer to an old request: %v", err)
	}
	if _, err := r.Start(context.Background(), "web-1", Worker{ClientRequestID: "k1"}); !errors.Is(err, ErrNoApp) {
		t.Errorf("err = %v", err)
	}
}

func TestWithoutTheAppNothingWaits(t *testing.T) {
	r := newRig(t)
	start := func() error {
		_, err := r.Start(context.Background(), "web-1", Worker{ClientRequestID: "k1"})
		return err
	}
	listening := func(when string, want bool) {
		t.Helper()
		if got := r.Listening(); got != want {
			t.Errorf("%s: listening = %v, want %v", when, got, want)
		}
	}
	if err := start(); !errors.Is(err, ErrNoApp) {
		t.Errorf("an app that never ran: %v", err)
	}
	listening("before the app ran", false)
	r.app()
	listening("once the app reads", true)
	r.later(AppFreshFor + time.Second)
	listening("after the app closed", false)
	if err := start(); !errors.Is(err, ErrNoApp) {
		t.Errorf("an app that was closed: %v", err)
	}
	if left := r.app(); len(left) != 0 {
		t.Errorf("the app reads %+v", left)
	}
	r.appFreshFor = 20 * time.Millisecond
	if err := start(); !errors.Is(err, ErrNoApp) {
		t.Errorf("an app that closed a moment ago: %v", err)
	}
	if left := r.app(); len(left) != 0 {
		t.Errorf("the app would start %+v later", left)
	}
}

func TestAnUnconfirmedWorkerIsJoined(t *testing.T) {
	r := newRig(t)
	r.answerWait = 100 * time.Millisecond
	r.app()
	from := r.ask(context.Background(), "web-1", "k1")
	id := r.app()[0].ID
	if a := r.got(from); !errors.Is(a.err, ErrUnconfirmed) {
		t.Fatalf("answer = %+v", a)
	}
	r.later(AppFreshFor + time.Second)
	r.answerWait = AnswerWait
	from = r.ask(context.Background(), "web-1", "k1")
	if _, err := r.Answer(id, Result{SessionID: "c-1"}); err != nil {
		t.Fatal(err)
	}
	if a := r.got(from); a.err != nil || a.SessionID != "c-1" {
		t.Errorf("answer = %+v", a)
	}
}

func TestARequestWhoseAgentWentAway(t *testing.T) {
	r := newRig(t)
	r.app()
	ctx, cancel := context.WithCancel(context.Background())
	from := r.ask(ctx, "web-1", "k1")
	cancel()
	if a := r.got(from); !errors.Is(a.err, context.Canceled) {
		t.Errorf("answer = %+v", a)
	}
	if left := r.app(); len(left) != 0 {
		t.Errorf("the app reads %+v", left)
	}

	ctx, cancel = context.WithCancel(context.Background())
	from = r.ask(ctx, "web-1", "k2")
	r.app()
	cancel()
	r.got(from)
	if left := r.app(); len(left) != 1 {
		t.Errorf("a request the app has read is gone: %+v", left)
	}
	r.later(KeptFor + time.Second)
	if left := r.app(); len(left) != 0 {
		t.Errorf("the app would start a forgotten worker: %+v", left)
	}
}

func TestOnlySoManyWait(t *testing.T) {
	r := newRig(t)
	r.app()
	oldest := r.ask(context.Background(), "web-1", "k0")
	for i := range MaxWaiting - 1 {
		r.ask(context.Background(), "web-1", fmt.Sprint("k", i+1))
	}
	if _, err := r.Start(context.Background(), "web-1", Worker{ClientRequestID: "more"}); !errors.Is(err, ErrTooMany) {
		t.Errorf("err = %v", err)
	}
	r.ask(context.Background(), "web-1", "k3")
	if _, err := r.Answer(r.app()[0].ID, Result{SessionID: "c-1"}); err != nil {
		t.Fatal(err)
	}
	r.got(oldest)
	r.ask(context.Background(), "web-1", "more")
	if n := len(r.app()); n != MaxWaiting {
		t.Errorf("the app reads %d requests", n)
	}
}

func TestTheAppWaitsForARequest(t *testing.T) {
	r := newRig(t)
	if got := r.Pending(context.Background(), 20*time.Millisecond); got == nil || len(got) != 0 {
		t.Errorf("read %+v", got)
	}
	reads := make(chan []Request, 1)
	go func() { reads <- r.Pending(context.Background(), time.Minute) }()
	r.ask(context.Background(), "web-1", "k1")
	select {
	case got := <-reads:
		if len(got) != 1 || got[0].ClientRequestID != "k1" {
			t.Errorf("read %+v", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the app was not told")
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if got := r.Pending(gone, time.Minute); len(got) != 0 {
		t.Errorf("an app that is gone read %+v", got)
	}
}
