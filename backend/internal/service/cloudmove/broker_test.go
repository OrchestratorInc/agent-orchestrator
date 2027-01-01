package cloudmove

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func code(err error) string {
	var refused *apierr.Error
	if errors.As(err, &refused) {
		return refused.Code
	}
	return ""
}

func TestBrokerHandsAMoveToTheOpenApp(t *testing.T) {
	b := NewBroker()
	subject := Subject{Kind: KindProject, ID: "web"}
	if _, err := b.Start(Request{Subject: subject}); code(err) != "DESKTOP_APP_CLOSED" {
		t.Fatalf("app closed: %v", err)
	}

	ask := func(app App) Work {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return b.Next(ctx, app)
	}
	work := make(chan Work)
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	b.Next(expired, App{})
	if _, err := b.Start(Request{Subject: subject}); code(err) != "CLOUD_SIGNED_OUT" {
		t.Fatalf("signed out: %v", err)
	}
	b.Next(expired, App{SignedIn: true})
	go func() { work <- ask(App{SignedIn: true}) }()
	if st, err := b.Start(Request{Subject: subject}); err != nil || st.State != StateMoving {
		t.Fatalf("start = %+v, %v", st, err)
	}
	got := <-work
	if got.Move == nil || got.Move.Subject != subject {
		t.Fatalf("work = %+v", got)
	}
	if _, err := b.Start(Request{Subject: Subject{Kind: KindSession, ID: "other"}}); code(err) != "CLOUD_MOVE_RUNNING" {
		t.Fatalf("second move: %v", err)
	}

	go func() { work <- ask(App{SignedIn: true, Running: got.Move.ID}) }()
	if err := b.Cancel(subject); err != nil {
		t.Fatal(err)
	}
	if w := <-work; w.Cancel != got.Move.ID {
		t.Fatalf("cancel = %+v", w)
	}

	b.Next(expired, App{SignedIn: true})
	if st, _ := b.Status(subject); st.State != StateFailed || st.Code != "MOVE_INTERRUPTED" {
		t.Fatalf("an app that restarted left the move %+v", st)
	}
}

func TestBrokerEndsAMoveWhoseAppClosed(t *testing.T) {
	b := NewBroker()
	b.signedIn, b.seen = true, time.Now()
	subject := Subject{Kind: KindSession, ID: "s1"}
	if _, err := b.Start(Request{Subject: subject}); err != nil {
		t.Fatal(err)
	}
	brief, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if w := b.Next(brief, App{SignedIn: true, Running: "from-before-a-restart"}); w.Move != nil {
		t.Fatal("an app still running a move got a second one")
	}
	b.seen = time.Now().Add(-appGone)
	if st, _ := b.Status(subject); st.Code != "MOVE_INTERRUPTED" {
		t.Fatalf("status = %+v", st)
	}
}
